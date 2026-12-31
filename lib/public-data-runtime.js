'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const zlib = require('node:zlib');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { URL } = require('node:url');
const { publicLookup } = require('./net-guard');
const { isStagingDeployment } = require('./config');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ARCHIVE_ENTRIES = 100;
const MAX_CSV_BYTES = 512 * 1024 * 1024;
const MAX_CSV_ROWS = 250000;
const REFRESH_RETRY_MS = 15 * 60 * 1000;

const SOURCES = Object.freeze({
  'iana-rdap': {
    url: 'https://data.iana.org/rdap/dns.json',
    enabled: () => true,
    maxBytes: 1024 * 1024,
    maxAgeMs: 24 * 60 * 60 * 1000,
  },
  'iana-ipv4': {
    url: 'https://data.iana.org/rdap/ipv4.json',
    enabled: () => true,
    maxBytes: 1024 * 1024,
    maxAgeMs: 24 * 60 * 60 * 1000,
  },
  'iana-ipv6': {
    url: 'https://data.iana.org/rdap/ipv6.json',
    enabled: () => true,
    maxBytes: 1024 * 1024,
    maxAgeMs: 24 * 60 * 60 * 1000,
  },
  'acma-numbering': {
    url: 'https://www.thenumberingsystem.com.au/download/EnhancedFullDownload.zip',
    enabled: () => (isStagingDeployment() || process.env.PROBE_PUBLIC_ACMA_ENABLED === '1')
      && process.env.PROBE_PUBLIC_ACMA_ENABLED !== '0',
    maxBytes: 120 * 1024 * 1024,
    maxAgeMs: 45 * 24 * 60 * 60 * 1000,
    reason: 'ACMA allocation data is available only in staging or with explicit operator opt-in.',
    country: 'AU',
  },
  'nanpa-numbering': {
    url: 'https://reports.nanpa.com/public/CoCodeAssignment_Utilized_AllStates_Public.zip',
    enabled: () => (isStagingDeployment() || process.env.PROBE_PUBLIC_NANPA_ENABLED === '1')
      && process.env.PROBE_PUBLIC_NANPA_ENABLED !== '0',
    maxBytes: 120 * 1024 * 1024,
    maxAgeMs: 45 * 24 * 60 * 60 * 1000,
    reason: 'NANPA allocation data is available only in staging or with explicit operator opt-in.',
    country: null,
  },
});

const cache = new Map();
const pending = new Map();
const refreshErrors = new Map();

function fixedSourceUrl(source) {
  return SOURCES[source]?.url || null;
}

function fetchFixedUrl(source, { timeoutMs = 120000 } = {}) {
  const config = SOURCES[source];
  if (!config?.url) return Promise.reject(new Error(config?.reason || 'No fixed source URL.'));
  const parsed = new URL(config.url);
  const allowedHosts = ['data.iana.org', 'www.thenumberingsystem.com.au', 'reports.nanpa.com'];
  if (parsed.protocol !== 'https:' || !allowedHosts.includes(parsed.hostname)) {
    return Promise.reject(new Error('Source URL is not on the fixed HTTPS allowlist.'));
  }
  return new Promise((resolve, reject) => {
    let wallTimer;
    const clearWallTimer = () => { if (wallTimer) clearTimeout(wallTimer); };
    const request = https.get(parsed, {
      agent: false,
      lookup: publicLookup,
      headers: { 'User-Agent': 'PROBE public-data lookup (contact: maintainers)' },
    }, response => {
      if (response.statusCode !== 200 || response.headers.location) {
        clearWallTimer();
        response.resume();
        reject(new Error('Fixed source did not return a direct successful response.'));
        return;
      }
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > config.maxBytes) {
          request.destroy(new Error('Fixed source exceeded its size limit.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => { clearWallTimer(); resolve(Buffer.concat(chunks)); });
      response.on('error', error => { clearWallTimer(); reject(error); });
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('Fixed source timed out.')));
    wallTimer = setTimeout(() => request.destroy(new Error('Fixed source exceeded its total time limit.')), timeoutMs);
    request.on('error', error => { clearWallTimer(); reject(error); });
  });
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < table.length; n += 1) {
    let c = n;
    for (let bit = 0; bit < 8; bit += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function extractZipCsv(archive) {
  if (!Buffer.isBuffer(archive) || archive.length < 22) throw new Error('Allocation archive is not a valid ZIP file.');
  const lowerBound = Math.max(0, archive.length - 65557);
  let eocd = -1;
  for (let offset = archive.length - 22; offset >= lowerBound; offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error('Allocation archive has no ZIP directory.');
  const disk = archive.readUInt16LE(eocd + 4);
  const directoryDisk = archive.readUInt16LE(eocd + 6);
  const entriesOnDisk = archive.readUInt16LE(eocd + 8);
  const entries = archive.readUInt16LE(eocd + 10);
  const directorySize = archive.readUInt32LE(eocd + 12);
  const directoryOffset = archive.readUInt32LE(eocd + 16);
  const commentLength = archive.readUInt16LE(eocd + 20);
  if (disk || directoryDisk || entriesOnDisk !== entries || entries > MAX_ARCHIVE_ENTRIES || entries === 0xffff
      || directoryOffset + directorySize > eocd || eocd + 22 + commentLength > archive.length) {
    throw new Error('Allocation archive uses an unsupported or invalid ZIP directory.');
  }

  const csvFiles = [];
  let offset = directoryOffset;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > directoryOffset + directorySize || archive.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Allocation archive has a malformed ZIP entry.');
    }
    const flags = archive.readUInt16LE(offset + 8);
    const method = archive.readUInt16LE(offset + 10);
    const expectedCrc = archive.readUInt32LE(offset + 16);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const uncompressedSize = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const entryCommentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const end = offset + 46 + nameLength + extraLength + entryCommentLength;
    if (end > directoryOffset + directorySize || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error('Allocation archive has an invalid ZIP entry size.');
    }
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) {
      throw new Error('Allocation archive contains an unsafe entry path.');
    }
    if (name.toLowerCase().endsWith('.csv') && !name.endsWith('/')) {
      if (flags & 1 || (method !== 0 && method !== 8) || uncompressedSize > MAX_CSV_BYTES
          || localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new Error('Allocation archive contains an unsupported or oversized CSV entry.');
      }
      const localNameLength = archive.readUInt16LE(localOffset + 26);
      const localExtraLength = archive.readUInt16LE(localOffset + 28);
      const localName = archive.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8');
      if (localName !== name) throw new Error('Allocation archive ZIP entry names do not match.');
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      if (dataOffset + compressedSize > archive.length) throw new Error('Allocation archive CSV data is truncated.');
      const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
      let content;
      try {
        content = method === 0 ? Buffer.from(compressed)
          : zlib.inflateRawSync(compressed, { maxOutputLength: MAX_CSV_BYTES });
      } catch (_) {
        throw new Error('Allocation archive CSV decompression failed or exceeded its limit.');
      }
      if (content.length !== uncompressedSize || crc32(content) !== expectedCrc) {
        throw new Error('Allocation archive CSV failed its size or checksum check.');
      }
      csvFiles.push({ name, content });
    }
    offset = end;
  }
  if (offset !== directoryOffset + directorySize) throw new Error('Allocation archive ZIP directory size is inconsistent.');
  if (csvFiles.length !== 1) throw new Error(`Allocation archive must contain exactly one CSV file; found ${csvFiles.length}.`);
  return csvFiles[0];
}

function parseCsv(buffer) {
  const input = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let quoteClosed = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') { quoted = false; quoteClosed = true; }
      else field += char;
    } else if (quoteClosed) {
      if (char === ',') { row.push(field); field = ''; quoteClosed = false; }
      else if (char === '\n' || char === '\r') {
        if (char === '\r' && input[index + 1] === '\n') index += 1;
        row.push(field);
        if (row.some(value => value.trim())) rows.push(row);
        if (rows.length > MAX_CSV_ROWS) throw new Error('Allocation CSV has too many rows.');
        row = [];
        field = '';
        quoteClosed = false;
      } else throw new Error('Allocation CSV has invalid text after a quoted field.');
    } else if (char === '"' && field === '') quoted = true;
    else if (char === '"') throw new Error('Allocation CSV has an unexpected quote.');
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[index + 1] === '\n') index += 1;
      row.push(field);
      if (row.some(value => value.trim())) rows.push(row);
      if (rows.length > MAX_CSV_ROWS) throw new Error('Allocation CSV has too many rows.');
      row = [];
      field = '';
    } else field += char;
    if (field.length > 10000) throw new Error('Allocation CSV contains an oversized field.');
  }
  if (quoted) throw new Error('Allocation CSV has an unterminated quoted field.');
  if (field.length || row.length) {
    row.push(field);
    if (row.some(value => value.trim())) rows.push(row);
  }
  if (!rows.length) throw new Error('Allocation CSV is empty.');
  const width = rows[0].length;
  if (!width || rows.slice(1).some(values => values.length !== width)) {
    throw new Error('Allocation CSV has inconsistent column counts.');
  }
  return rows;
}

function headerKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function columnIndex(headers, names) {
  const candidates = new Set(names.map(headerKey));
  return headers.findIndex(header => candidates.has(headerKey(header)));
}

function cell(row, index) {
  return index < 0 ? '' : String(row[index] || '').trim();
}

function normalizeDigits(value, country) {
  const raw = String(value || '').trim();
  if (!raw || !/^[+\d\s().-]+$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  if (country === 'AU') {
    if (digits.length === 10 && digits.startsWith('0')) return `61${digits.slice(1)}`;
    if (digits.length === 11 && digits.startsWith('61')) return digits;
    return null;
  }
  if (country === 'US' && digits.length === 10) return `1${digits}`;
  return digits;
}

function statusValue(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (/^(allocated|assigned)$/.test(normalized)) return 'allocated';
  if (/^(unallocated|unassigned|available)$/.test(normalized)) return 'unassigned';
  if (/^(reserved|held)$/.test(normalized)) return 'reserved';
  if (/^(fictional|drama)$/.test(normalized)) return 'fictional';
  return 'unknown';
}

function splitRange(value) {
  const parts = String(value || '').split(/\s*(?:-|–|—|\bto\b)\s*/i);
  if (parts.length !== 2) return null;
  return parts.every(part => part.trim()) ? parts.map(part => part.trim()) : null;
}

function normalizeAllocationRows(rows, country, columns, sourceName) {
  const header = rows[0];
  const startIndex = columnIndex(header, columns.start);
  const endIndex = columnIndex(header, columns.end);
  const rangeIndex = columnIndex(header, columns.range);
  const statusIndex = columnIndex(header, columns.status);
  if ((startIndex < 0 || endIndex < 0) && rangeIndex < 0) {
    throw new Error(`${sourceName} CSV schema failure: number-range start/end columns were not found.`);
  }
  if (statusIndex < 0) throw new Error(`${sourceName} CSV schema failure: allocation status column was not found.`);
  const holderIndex = columnIndex(header, columns.holder);
  const serviceIndex = columnIndex(header, columns.service);
  const dateIndex = columnIndex(header, columns.date);
  const ocnIndex = columnIndex(header, columns.ocn || []);
  const rateCenterIndex = columnIndex(header, columns.rateCenter || []);
  const prefixIndex = columnIndex(header, columns.prefix || []);
  const normalized = [];
  let invalidRows = 0;
  for (const sourceRow of rows.slice(1)) {
    let start = cell(sourceRow, startIndex);
    let end = cell(sourceRow, endIndex);
    if ((!start || !end) && rangeIndex >= 0) {
      const range = splitRange(cell(sourceRow, rangeIndex));
      if (range) [start, end] = range;
    }
    start = normalizeDigits(start, country);
    end = normalizeDigits(end, country);
    if (!start || !end || start.length !== end.length || start > end) {
      invalidRows += 1;
      continue;
    }
    normalized.push({
      country,
      start,
      end,
      prefix: cell(sourceRow, prefixIndex) || start,
      status: statusValue(cell(sourceRow, statusIndex)),
      holder: cell(sourceRow, holderIndex) || null,
      serviceType: cell(sourceRow, serviceIndex) || null,
      allocatedAt: cell(sourceRow, dateIndex) || null,
      ...(ocnIndex >= 0 && cell(sourceRow, ocnIndex) ? { ocn: cell(sourceRow, ocnIndex) } : {}),
      ...(rateCenterIndex >= 0 && cell(sourceRow, rateCenterIndex)
        ? { rateCenter: cell(sourceRow, rateCenterIndex) } : {}),
    });
  }
  if (invalidRows) throw new Error(`${sourceName} CSV schema failure: ${invalidRows} non-empty rows had invalid number ranges.`);
  if (!normalized.length) throw new Error(`${sourceName} CSV schema failure: no valid allocation ranges were found.`);
  return { rows: normalized, complete: false };
}

function parseAcmaAllocationZip(archive) {
  const file = extractZipCsv(archive);
  return normalizeAllocationRows(parseCsv(file.content), 'AU', {
    start: ['Number Range Start', 'NumberRangeStart', 'Range Start', 'From', 'Start'],
    end: ['Number Range End', 'NumberRangeEnd', 'Range End', 'To', 'End'],
    range: ['Number Range', 'NumberRange'],
    status: ['Status', 'Allocation Status'],
    holder: ['Allocation Holder', 'Allocated To', 'Assignee', 'Holder'],
    service: ['Service Type', 'Service', 'Numbering Service'],
    date: ['Allocation Date', 'Allocated Date', 'Date Allocated', 'Effective Date'],
    prefix: ['Prefix'],
  }, 'ACMA');
}

function parseNanpaAllocationZip(archive) {
  const file = extractZipCsv(archive);
  const rows = parseCsv(file.content);
  const headers = rows[0];
  const areaIndex = columnIndex(headers, ['NPA', 'Area Code']);
  const officeIndex = columnIndex(headers, ['NXX', 'Central Office Code', 'CO Code']);
  const thousandIndex = columnIndex(headers, ['Thousands Block', 'Thousands Block Number', 'Block ID']);
  const countryIndex = columnIndex(headers, ['Country', 'Country Code']);
  const stateIndex = columnIndex(headers, ['State', 'Province', 'State Province']);
  const statusIndex = columnIndex(headers, ['Status', 'Assignment Status', 'Code Status']);
  const holderIndex = columnIndex(headers, ['Company', 'Company Name', 'Assignment Name']);
  const serviceIndex = columnIndex(headers, ['Service Type', 'Type']);
  const dateIndex = columnIndex(headers, ['Effective Date', 'Assigned Date', 'Assignment Date']);
  const ocnIndex = columnIndex(headers, ['OCN', 'Operating Company Number']);
  const rateIndex = columnIndex(headers, ['Rate Center', 'Rate Centre', 'RateCenter']);
  const prefixIndex = columnIndex(headers, ['Prefix']);
  if (areaIndex < 0 || officeIndex < 0 || statusIndex < 0) {
    throw new Error('NANPA CSV schema failure: NPA, NXX, and allocation status columns were not found.');
  }
  if (countryIndex < 0 && stateIndex < 0) {
    throw new Error('NANPA CSV schema failure: country or state/province column was not found.');
  }
  const usRegions = new Set([
    'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
    'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
    'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT',
    'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
    'ALABAMA', 'ALASKA', 'ARIZONA', 'ARKANSAS', 'CALIFORNIA', 'COLORADO', 'CONNECTICUT',
    'DELAWARE', 'FLORIDA', 'GEORGIA', 'HAWAII', 'IDAHO', 'ILLINOIS', 'INDIANA', 'IOWA',
    'KANSAS', 'KENTUCKY', 'LOUISIANA', 'MAINE', 'MARYLAND', 'MASSACHUSETTS', 'MICHIGAN',
    'MINNESOTA', 'MISSISSIPPI', 'MISSOURI', 'MONTANA', 'NEBRASKA', 'NEVADA', 'NEW HAMPSHIRE',
    'NEW JERSEY', 'NEW MEXICO', 'NEW YORK', 'NORTH CAROLINA', 'NORTH DAKOTA', 'OHIO',
    'OKLAHOMA', 'OREGON', 'PENNSYLVANIA', 'RHODE ISLAND', 'SOUTH CAROLINA', 'SOUTH DAKOTA',
    'TENNESSEE', 'TEXAS', 'UTAH', 'VERMONT', 'VIRGINIA', 'WASHINGTON', 'WEST VIRGINIA',
    'WISCONSIN', 'WYOMING',
  ]);
  const caRegions = new Set([
    'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT',
    'ALBERTA', 'BRITISH COLUMBIA', 'MANITOBA', 'NEW BRUNSWICK', 'NEWFOUNDLAND',
    'NEWFOUNDLAND AND LABRADOR', 'NOVA SCOTIA', 'NORTHWEST TERRITORIES', 'NUNAVUT',
    'ONTARIO', 'PRINCE EDWARD ISLAND', 'QUEBEC', 'SASKATCHEWAN', 'YUKON',
  ]);
  const countryForRow = row => {
    const statedCountry = cell(row, countryIndex).toUpperCase();
    if (['US', 'USA', 'UNITED STATES'].includes(statedCountry)) return 'US';
    if (['CA', 'CAN', 'CANADA'].includes(statedCountry)) return 'CA';
    if (statedCountry) return null;
    const region = cell(row, stateIndex).toUpperCase();
    if (usRegions.has(region)) return 'US';
    if (caRegions.has(region)) return 'CA';
    return null;
  };
  const normalized = [];
  let invalidRows = 0;
  for (const sourceRow of rows.slice(1)) {
    const npa = cell(sourceRow, areaIndex);
    const nxx = cell(sourceRow, officeIndex);
    const block = cell(sourceRow, thousandIndex);
    if (!npa && !nxx && !block && !cell(sourceRow, statusIndex)) continue;
    if (!/^[2-9]\d{2}$/.test(npa) || !/^[2-9]\d{2}$/.test(nxx)) {
      invalidRows += 1;
      continue;
    }
    if (thousandIndex >= 0 && block && !/^[0-9]$/.test(block)) {
      invalidRows += 1;
      continue;
    }
    const country = countryForRow(sourceRow);
    if (!country) continue;
    const blockDigit = block.match(/\d/);
    const start = blockDigit ? `1${npa}${nxx}${blockDigit[0]}000` : `1${npa}${nxx}0000`;
    const end = blockDigit ? `1${npa}${nxx}${blockDigit[0]}999` : `1${npa}${nxx}9999`;
    normalized.push({
      country,
      start,
      end,
      prefix: cell(sourceRow, prefixIndex) || (blockDigit ? `1${npa}${nxx}${blockDigit[0]}` : `1${npa}${nxx}`),
      status: statusValue(cell(sourceRow, statusIndex)),
      holder: cell(sourceRow, holderIndex) || null,
      serviceType: cell(sourceRow, serviceIndex) || null,
      allocatedAt: cell(sourceRow, dateIndex) || null,
      ...(cell(sourceRow, ocnIndex) ? { ocn: cell(sourceRow, ocnIndex) } : {}),
      ...(cell(sourceRow, rateIndex) ? { rateCenter: cell(sourceRow, rateIndex) } : {}),
    });
  }
  if (invalidRows) throw new Error(`NANPA CSV schema failure: ${invalidRows} non-empty rows had invalid NPA/NXX or thousand-block values.`);
  if (!normalized.length) throw new Error('NANPA CSV schema failure: no valid NPA/NXX allocation ranges were found.');
  return { rows: normalized, complete: false };
}

function parseAllocationInWorker(source, archive) {
  const transferBuffer = archive.byteOffset === 0 && archive.buffer.byteLength === archive.byteLength
    ? archive : Buffer.allocUnsafeSlow(archive.length);
  if (transferBuffer !== archive) archive.copy(transferBuffer);
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(path.join(__dirname, 'allocation-parse-worker.js'), {
      workerData: { source, archive: transferBuffer },
      transferList: [transferBuffer.buffer],
      resourceLimits: { maxOldGenerationSizeMb: 640, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 },
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      reject(new Error('Allocation archive parsing exceeded its time limit.'));
    }, 120000);
    worker.once('message', message => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (message?.error) reject(new Error(message.error));
      else resolve(message?.parsed);
    });
    worker.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    worker.once('exit', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Allocation parser worker exited with code ${code}.`));
      else reject(new Error('Allocation parser worker exited without a result.'));
    });
  });
}

function normalizeIanaBootstrap(buffer, kind = 'dns') {
  let parsed;
  try { parsed = JSON.parse(buffer.toString('utf8')); } catch (_) { return null; }
  if (!parsed || !Array.isArray(parsed.services)) return null;
  const services = [];
  for (const entry of parsed.services) {
    if (!Array.isArray(entry) || !Array.isArray(entry[0]) || !Array.isArray(entry[1])) continue;
    for (const tld of entry[0]) {
      if (kind !== 'dns') {
        if (typeof tld !== 'string' || !/^[0-9a-f:.]+\/\d+$/i.test(tld)) continue;
        const [network, bits] = tld.split('/');
        const family = network.includes(':') ? 6 : 4;
        if ((family === 4 && Number(bits) > 32) || (family === 6 && Number(bits) > 128)) continue;
        const endpoints = entry[1].filter(url => {
          try {
            const parsedUrl = new URL(url);
            return parsedUrl.protocol === 'https:' && !parsedUrl.username && !parsedUrl.password;
          } catch (_) { return false; }
        });
        if (endpoints.length) services.push({ network, prefixLength: Number(bits), family, endpoints });
        continue;
      }
      if (typeof tld !== 'string' || !/^[a-z0-9-]{1,63}$/i.test(tld)) continue;
      const endpoints = entry[1].filter(url => {
        try {
          const parsedUrl = new URL(url);
          return parsedUrl.protocol === 'https:' && !parsedUrl.username && !parsedUrl.password;
        } catch (_) { return false; }
      });
      if (endpoints.length) services.push({ tld: tld.toLowerCase(), endpoints });
    }
  }
  Object.defineProperty(services, 'publicationDate', { value: parsed.publication || null });
  return services.length ? services : null;
}

function sourceEnabled(source) {
  return Boolean(SOURCES[source]?.url && SOURCES[source]?.enabled());
}

function refreshFixedSource(source, { fetcher = fetchFixedUrl, parser, now = Date.now() } = {}) {
  const config = SOURCES[source];
  if (!config) return Promise.reject(new TypeError('Unknown fixed data source.'));
  if (!sourceEnabled(source)) return Promise.resolve(null);
  if (pending.has(source)) return pending.get(source);
  const operation = Promise.resolve().then(() => fetcher(source, {
    url: config.url, maxBytes: config.maxBytes,
  })).then(async buffer => {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer));
    if (bytes.length > config.maxBytes) throw new Error('Fixed source exceeded its size limit.');
    const sha256 = digest(bytes);
    const parsed = parser ? await parser(bytes)
      : source === 'iana-rdap' ? normalizeIanaBootstrap(bytes)
        : source === 'iana-ipv4' ? normalizeIanaBootstrap(bytes, 'ipv4')
          : source === 'iana-ipv6' ? normalizeIanaBootstrap(bytes, 'ipv6')
            : ['acma-numbering', 'nanpa-numbering'].includes(source)
              ? await parseAllocationInWorker(source, bytes) : null;
    const rows = Array.isArray(parsed) ? parsed : parsed?.rows;
    if (!Array.isArray(rows) || !rows.length) throw new Error('Fixed source returned unusable data.');
    const value = {
      source,
      sourceUrl: config.url,
      fetchedAt: new Date(now).toISOString(),
      publicationDate: parsed.publicationDate || null,
      sha256,
      rowCount: rows.length,
      rows,
      complete: parsed.complete === true,
      status: 'ready',
    };
    cache.set(source, value);
    refreshErrors.delete(source);
    return value;
  }).catch(error => {
    const message = String(error?.message || 'Unknown fixed-source refresh error.').slice(0, 240);
    refreshErrors.set(source, {
      message,
      failedAt: new Date(now).toISOString(),
      retryAfter: now + REFRESH_RETRY_MS,
    });
    throw error;
  }).finally(() => pending.delete(source));
  pending.set(source, operation);
  return operation;
}

function readFixedSource(source, { parser, now = Date.now(), fetcher = fetchFixedUrl } = {}) {
  const config = SOURCES[source];
  if (!config) return { status: 'not_wired', reason: 'Unknown fixed data source.' };
  if (!sourceEnabled(source)) return {
    status: 'not_wired',
    reason: config.reason || 'This source is disabled by configuration.',
    sourceUrl: config.url,
  };
  const current = cache.get(source);
  const lastError = refreshErrors.get(source);
  if ((!current || now - Date.parse(current.fetchedAt) >= config.maxAgeMs)
      && (!lastError || now >= lastError.retryAfter)) {
    refreshFixedSource(source, { fetcher, parser, now }).catch(() => {});
  }
  if (!current) return {
    status: 'unknown',
    reason: lastError ? `Last fixed-source refresh failed: ${lastError.message}` : 'No cached data is available; a background refresh was started.',
    sourceUrl: config.url,
    ...(lastError ? { lastRefreshError: { ...lastError } } : {}),
  };
  return {
    status: 'ready',
    stale: now - Date.parse(current.fetchedAt) > config.maxAgeMs,
    ...current,
    ...(lastError ? { lastRefreshError: { ...lastError } } : {}),
  };
}

function resolveRdapEndpoint(domain, bootstrap) {
  const tld = String(domain || '').toLowerCase().split('.').at(-1);
  if (!tld || !Array.isArray(bootstrap?.rows)) return {
    status: 'unknown',
    reason: 'No RDAP bootstrap data is available.',
  };
  const entry = bootstrap.rows.find(row => row.tld === tld);
  if (!entry) return {
    status: 'unknown',
    reason: 'No RDAP service is listed for this TLD; this does not mean the domain is unregistered.',
    coverage: { wired: 0, attempted: 1, directoryTlds: bootstrap.rowCount },
  };
  return { status: 'ready', endpoints: entry.endpoints, tld };
}

function ipToBigInt(address) {
  const net = require('node:net');
  const family = net.isIP(address);
  if (family === 4) return { family: 4, bits: 32, value: address.split('.').reduce((value, part) => (value << 8n) | BigInt(part), 0n) };
  if (family !== 6 || address.includes('.')) return null;
  const halves = address.toLowerCase().split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  return { family: 6, bits: 128, value: groups.reduce((value, group) => (value << 16n) | BigInt(`0x${group || '0'}`), 0n) };
}

function resolveIpRdapEndpoint(address, bootstrap) {
  const value = ipToBigInt(address);
  if (!value || !Array.isArray(bootstrap?.rows)) return { status: 'unknown', reason: 'IP RDAP bootstrap data is unavailable.' };
  const matches = bootstrap.rows.filter(row => row.family === value.family).filter(row => {
    const network = ipToBigInt(row.network.split('/')[0]);
    if (!network) return false;
    const shift = BigInt(value.bits - row.prefixLength);
    return (value.value >> shift) === (network.value >> shift);
  }).sort((a, b) => b.prefixLength - a.prefixLength);
  if (!matches.length) return {
    status: 'unknown',
    reason: 'No IP RDAP service is listed for this address range.',
    coverage: { wired: 0, attempted: 1, directoryRanges: bootstrap.rowCount },
  };
  return {
    status: 'ready',
    endpoints: matches[0].endpoints,
    prefixLength: matches[0].prefixLength,
  };
}

function clearFixedSourceCache() {
  cache.clear();
  refreshErrors.clear();
}

module.exports = {
  SOURCES, fixedSourceUrl, fetchFixedUrl, normalizeIanaBootstrap, refreshFixedSource,
  extractZipCsv, parseCsv, parseAcmaAllocationZip, parseNanpaAllocationZip,
  readFixedSource, resolveRdapEndpoint, clearFixedSourceCache,
  resolveIpRdapEndpoint,
};
