'use strict';

const {
  getCountries, getCountryCallingCode, parsePhoneNumberFromString, isSupportedCountry,
} = require('libphonenumber-js/max');
const phoneMetadataVersion = require('libphonenumber-js/package.json').version;

const SHARED_CALLING_CODES = new Set(['1', '7', '61', '262', '358', '590', '599']);
const NOT_WIRED_REASON = 'The source is not enabled; allocation cannot be inferred from number format or carrier prefixes.';

function countryCallingCodeCountries() {
  const grouped = new Map();
  for (const country of getCountries()) {
    const callingCode = getCountryCallingCode(country);
    if (!grouped.has(callingCode)) grouped.set(callingCode, []);
    grouped.get(callingCode).push(country);
  }
  return grouped;
}

function parsePublicPhone(value, country = 'AU') {
  if (typeof value !== 'string' || value.length > 64 || !isSupportedCountry(country)) return null;
  const trimmed = value.trim();
  if (!trimmed || !/^[+0-9\s().-]+$/.test(trimmed)) return null;
  const international = trimmed.startsWith('+') || trimmed.startsWith('00');
  const normalized = trimmed.startsWith('00') ? `+${trimmed.slice(2)}` : trimmed;
  let number;
  try {
    number = parsePhoneNumberFromString(normalized, international ? undefined : country);
  } catch (_) {
    return null;
  }
  if (!number || !number.isPossible()) return null;
  const alternatives = countryCallingCodeCountries().get(number.countryCallingCode) || [];
  const selectorMatchesCode = getCountryCallingCode(country) === number.countryCallingCode;
  const selectedAssumption = alternatives.length > 1 && selectorMatchesCode;
  const resolvedCountry = selectedAssumption ? country
    : alternatives.length === 1 ? alternatives[0]
      : alternatives.length > 1 ? null : number.country || country;
  return {
    e164: number.number,
    country: resolvedCountry,
    countryCallingCode: `+${number.countryCallingCode}`,
    countrySource: selectedAssumption ? 'selector-asserted' : alternatives.length > 1 ? 'unknown-shared-code'
      : international ? 'international-prefix' : 'selector',
    sharedCallingCode: alternatives.length > 1,
    valid: number.isValid(),
    possible: number.isPossible(),
    type: number.getType() || 'Unknown',
    nationalNumber: number.nationalNumber,
    internationalFormat: number.formatInternational(),
    nationalFormat: number.formatNational(),
    e164Format: number.format('E.164'),
    rfc3966Format: number.format('RFC3966'),
    extension: number.ext || null,
    countryChoices: alternatives,
    metadata: {
      name: 'libphonenumber-js/max',
      version: phoneMetadataVersion,
      rowCount: getCountries().length,
    },
  };
}

function isPhoneCountrySupported(country) {
  return isSupportedCountry(country);
}

function lookupAllocation(phone, { enabled = false, dataset = null, now = Date.now() } = {}) {
  if (!enabled) return {
    status: 'not_wired',
    meaning: 'Whether this number block is allocated, and to whom, is not wired yet. Its country and format do not prove the number is in service.',
    reason: NOT_WIRED_REASON,
    provenance: { source: 'ACMA/NANPA/CNA allocation tables', enabled: false },
  };
  if (!dataset || !Array.isArray(dataset.rows) || !Number.isFinite(Date.parse(dataset.fetchedAt))) {
    return { status: 'unknown', meaning: 'Allocation data is unavailable, so no allocation conclusion can be drawn.', reason: 'No usable cached allocation dataset.' };
  }
  const ageMs = now - Date.parse(dataset.fetchedAt);
  if (ageMs < 0 || ageMs > 45 * 86400000) {
    return { status: 'unknown', meaning: 'The cached allocation data is more than 45 days old, so the number block status is unknown.', reason: 'Dataset is stale.', provenance: datasetProvenance(dataset) };
  }
  const digits = phone.e164.replace(/\D/g, '');
  const rows = dataset.rows.filter(row => row.country === phone.country && typeof row.start === 'string'
    && typeof row.end === 'string' && /^\d+$/.test(row.start) && /^\d+$/.test(row.end)
    && row.start.length === digits.length && row.end.length === digits.length
    && row.start <= digits && digits <= row.end);
  const prefixLength = row => String(row.prefix || '').length;
  const rangeWidth = row => BigInt(row.end) - BigInt(row.start);
  rows.sort((a, b) => prefixLength(b) - prefixLength(a)
    || (rangeWidth(a) < rangeWidth(b) ? -1 : rangeWidth(a) > rangeWidth(b) ? 1 : 0));
  const row = rows[0];
  if (!row) return {
    status: 'unknown',
    meaning: 'This number is outside the cached allocation-table rows; that does not mean it is unassigned.',
    reason: dataset.complete === true ? 'No matching range in the reported complete dataset.' : 'The cached allocation dataset does not cover this range.',
    provenance: datasetProvenance(dataset),
  };
  const samePriority = other => prefixLength(other) === prefixLength(row) && rangeWidth(other) === rangeWidth(row);
  const conflicts = rows.slice(1).filter(samePriority).some(other =>
    ['status', 'holder', 'serviceType', 'allocatedAt', 'ocn', 'rateCenter']
      .some(key => (other[key] || null) !== (row[key] || null)));
  if (conflicts) return {
    status: 'unknown',
    meaning: 'Overlapping allocation rows disagree at the same specificity, so the number block status is unknown.',
    reason: 'Ambiguous overlapping allocation rows.',
    provenance: datasetProvenance(dataset),
  };
  if (!['allocated', 'unassigned', 'reserved', 'fictional'].includes(row.status)) {
    return { status: 'unknown', meaning: 'The matching range has no recognized allocation status.', reason: 'Unknown source status.', provenance: datasetProvenance(dataset) };
  }
  return {
    status: row.status,
    meaning: row.status === 'allocated'
      ? `This number block was allocated${row.holder ? ` to ${row.holder}` : ''}${row.allocatedAt ? ` on ${row.allocatedAt}` : ''}. That does not prove the number is in service or who has it now.`
      : `The cached allocation table labels this number block ${row.status}; this does not establish anything about a subscriber.`,
    data: {
      holder: row.holder || null,
      serviceType: row.serviceType || null,
      allocatedAt: row.allocatedAt || null,
      prefixLength: String(row.prefix || '').length,
      ocn: row.ocn || null,
      rateCenter: row.rateCenter || null,
    },
    provenance: datasetProvenance(dataset),
  };
}

function datasetProvenance(dataset) {
  return {
    name: dataset.name || 'Number allocation data',
    version: dataset.version || 'unknown',
    sourceUrl: dataset.sourceUrl || null,
    fetchedAt: dataset.fetchedAt,
    rowCount: dataset.rowCount ?? dataset.rows?.length ?? 0,
    sha256: dataset.sha256 || null,
  };
}

function allocationResultFields(allocation) {
  const known = ['allocated', 'unassigned', 'reserved', 'fictional'].includes(allocation.status);
  return {
    status: known ? 'found' : allocation.status === 'not_wired' ? 'not_wired' : 'unknown',
    data: { ...(allocation.data || {}), allocationStatus: known ? allocation.status : null, meaning: allocation.meaning },
  };
}

module.exports = { parsePublicPhone, lookupAllocation, allocationResultFields, countryCallingCodeCountries, isPhoneCountrySupported };
