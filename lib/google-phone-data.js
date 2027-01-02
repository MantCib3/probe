'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const { publicLookup } = require('./net-guard');
const { isStagingDeployment } = require('./config');

const REVISION = 'e5af21d639c405f4095bc58f7d1786e9881a696a';
const SNAPSHOT_DATE = '2026-12-30T13:12:13Z';
const BASE = `https://raw.githubusercontent.com/google/libphonenumber/${REVISION}/resources/`;
const PATHS = Object.freeze({
  'carrier-1': 'carrier/en/1.txt',
  'carrier-61': 'carrier/en/61.txt',
  'area-1': 'geocoding/en/1.txt',
  'area-61': 'geocoding/en/61.txt',
  timeZones: 'timezones/map_data.txt',
});
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 100000;
const REFRESH_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = 45 * REFRESH_MS;
const RETRY_MS = 5 * 60 * 1000;
const CAVEAT = 'Carrier is the original allocation, not necessarily the current carrier; porting can change the current carrier. Area and time zones are prefix hints, not the device location or proof of service or subscriber identity.';

function parseDataset(buffer, isTimeZones = false) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_BYTES) throw new Error('Invalid dataset size.');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  const rows = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([1-9][0-9]{0,14})\|([^\u0000-\u001f|]{1,1000})$/.exec(line);
    if (!match || rows.has(match[1])) throw new Error('Invalid dataset row.');
    const value = match[2].trim();
    if (!value) throw new Error('Empty dataset value.');
    const parsed = isTimeZones ? value.split('&') : value;
    if (isTimeZones && (parsed.length > 100 || parsed.some(zone => !/^[A-Za-z0-9_+./-]{1,100}$/.test(zone)))) {
      throw new Error('Invalid time zone list.');
    }
    rows.set(match[1], parsed);
    if (rows.size > MAX_ROWS) throw new Error('Too many dataset rows.');
  }
  if (!rows.size) throw new Error('Empty dataset.');
  return rows;
}

function fetchDataset(key) {
  const path = PATHS[key];
  if (!path) return Promise.reject(new Error('Dataset is not allowlisted.'));
  const url = new URL(BASE + path);
  if (url.protocol !== 'https:' || url.hostname !== 'raw.githubusercontent.com') {
    return Promise.reject(new Error('Invalid dataset URL.'));
  }
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (error, value) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const request = https.get(url, {
      agent: false, lookup: publicLookup,
      headers: { 'User-Agent': 'PROBE public-data lookup (contact: maintainers)' },
    }, response => {
      if (response.statusCode !== 200 || response.headers.location) {
        response.resume();
        finish(new Error('Dataset did not return a direct successful response.'));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) return request.destroy(new Error('Dataset too large.'));
        chunks.push(chunk);
      });
      response.on('end', () => finish(null, Buffer.concat(chunks)));
      response.on('aborted', () => finish(new Error('Dataset response was aborted.')));
      response.on('error', error => finish(error));
    });
    timer = setTimeout(() => {
      request.destroy(new Error('Dataset timed out.'));
      finish(new Error('Dataset timed out.'));
    }, 10000);
    request.on('error', error => finish(error));
  });
}

function createDatasetService({ fetcher = fetchDataset, clock = Date.now } = {}) {
  const cache = new Map();
  const pending = new Map();
  const lastAttempt = new Map();

  function refresh(key) {
    if (!PATHS[key]) return Promise.reject(new Error('Dataset is not allowlisted.'));
    if (pending.has(key)) return pending.get(key);
    lastAttempt.set(key, clock());
    const operation = Promise.resolve().then(() => fetcher(key)).then(buffer => {
      const rows = parseDataset(buffer, key === 'timeZones');
      const value = {
        rows,
        provenance: {
          name: 'Google libphonenumber', sourceUrl: BASE + PATHS[key], revision: REVISION,
          license: 'Apache-2.0', licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0',
          snapshotDate: SNAPSHOT_DATE, fetchedAt: new Date(clock()).toISOString(),
          rowCount: rows.size, sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        },
      };
      cache.set(key, value);
      return value;
    }).finally(() => pending.delete(key));
    pending.set(key, operation);
    return operation;
  }

  function read(key) {
    const now = clock();
    const current = cache.get(key);
    const age = current ? now - Date.parse(current.provenance.fetchedAt) : Infinity;
    if ((age < 0 || age >= REFRESH_MS) && now - (lastAttempt.get(key) ?? -Infinity) >= RETRY_MS) {
      refresh(key).catch(() => {});
    }
    if (!current || age < 0 || age > MAX_AGE_MS) {
      return { status: 'unknown', reason: 'No fresh cached dataset is available; a background refresh may be in progress.' };
    }
    return { status: 'ready', rows: current.rows, provenance: { ...current.provenance, stale: age >= REFRESH_MS } };
  }

  function lookup(phone) {
    const fields = {};
    const provenance = {};
    const data = { originalCarrier: null, area: null, timeZones: [], fields };
    const code = String(phone?.countryCallingCode || '').replace(/^\+/, '');
    const digits = typeof phone?.e164 === 'string' && /^\+[1-9]\d{1,14}$/.test(phone.e164)
      ? phone.e164.slice(1) : '';
    const enabled = isStagingDeployment() || process.env.PROBE_GOOGLE_PHONE_ENABLED === '1';
    const eligible = enabled && ['1', '61'].includes(code) && digits.startsWith(code);
    for (const [field, key] of Object.entries({
      originalCarrier: `carrier-${code}`, area: `area-${code}`, timeZones: 'timeZones',
    })) {
      if (!eligible) {
        fields[field] = { status: 'not_wired', reason: 'Source disabled or calling code not allowlisted.' };
        continue;
      }
      const dataset = read(key);
      if (dataset.status !== 'ready') {
        fields[field] = { status: 'unknown', reason: dataset.reason };
        continue;
      }
      provenance[field] = dataset.provenance;
      let value;
      for (let length = digits.length; length >= code.length; length--) {
        if (dataset.rows.has(digits.slice(0, length))) {
          value = dataset.rows.get(digits.slice(0, length));
          break;
        }
      }
      if (value !== undefined) {
        data[field] = value;
        fields[field] = { status: 'found', reason: 'Longest matching prefix in the cached dataset.' };
      } else {
        fields[field] = { status: 'unknown', reason: 'No matching prefix; coverage is incomplete.' };
      }
    }
    const statuses = Object.values(fields).map(field => field.status);
    return {
      status: statuses.includes('found') ? 'found' : statuses.every(status => status === 'not_wired') ? 'not_wired' : 'unknown',
      data, provenance, reason: CAVEAT,
    };
  }
  return { lookup, refresh };
}

const googlePhoneData = createDatasetService();

module.exports = { createDatasetService, parseDataset, googlePhoneData, REVISION, SNAPSHOT_DATE };
