'use strict';

const CASE_BUNDLE_MAX_BYTES = 10 * 1024 * 1024;
const ANALYST_STORAGE_KEY = 'probe_case_analyst_v1';
const ANALYST_MAX_ACTIONS = 1000;
const ANALYST_MAX_STORAGE_BYTES = 512 * 1024;
const ANALYST_DISPOSITIONS = Object.freeze(['unreviewed', 'confirmed', 'rejected', 'excluded']);
const ANALYST_ACTION_TYPES = Object.freeze(['confirm', 'reject', 'exclude', 'include', 'annotate',
  'grade', 'requirement', 'export', 'import', 'revert',
  'next_probe_task', 'next_probe_dismiss', 'next_probe_restore', 'cluster_assign',
  'cluster_create', 'cluster_rename', 'handling', 'case_handling',
  'cluster_suggestion_dismiss', 'cluster_suggestion_restore',
  'next_probe_task_done', 'next_probe_task_reopen',
  'pivot_lead_vetted', 'pivot_lead_rejected', 'pivot_lead_review_cleared',
  'ach_rating_set', 'ach_diagnosticity_set', 'ach_hypothesis_note_set',
  'ach_assumption_added', 'ach_assumption_updated', 'ach_assumption_removed',
  'ach_sensitivity_added', 'ach_sensitivity_updated', 'ach_sensitivity_removed',
  'ach_cleared']);
const ANALYST_AXES = Object.freeze({
  sourceReliability: Object.freeze(['high', 'moderate', 'low', 'cannot_judge']),
  observationCredibility: Object.freeze(['confirmed', 'probable', 'possible', 'doubtful', 'cannot_judge']),
  analyticalConfidence: Object.freeze(['high', 'moderate', 'low', 'cannot_judge']),
});
const ACH_HYPOTHESES = Object.freeze([
  Object.freeze({ id: 'different_people', label: 'Different people' }),
  Object.freeze({ id: 'impersonation', label: 'Impersonation' }),
  Object.freeze({ id: 'reused_handle', label: 'Reused handle' }),
  Object.freeze({ id: 'shared_account', label: 'Shared account' }),
  Object.freeze({ id: 'automated_placeholder', label: 'Automated or placeholder account' }),
]);
const ACH_HYPOTHESIS_GLOSSES = Object.freeze([
  Object.freeze({ label: 'Different people', gloss: 'The pinned accounts belong to unrelated people.' }),
  Object.freeze({ label: 'Impersonation', gloss: 'At least one account is impersonating another person.' }),
  Object.freeze({ label: 'Reused handle', gloss: 'The handle was reused by a different person over time.' }),
  Object.freeze({ label: 'Shared account', gloss: 'At least one account is used by more than one person.' }),
  Object.freeze({ label: 'Automated or placeholder account', gloss: 'At least one account is automated or a placeholder.' }),
]);
const ACH_RATINGS = Object.freeze(['strongly_consistent', 'consistent', 'neutral', 'inconsistent',
  'strongly_inconsistent', 'not_applicable']);
const ACH_DIAGNOSTICITY = Object.freeze(['high', 'moderate', 'low']);
const ACH_ASSUMPTION_STATUSES = Object.freeze(['untested', 'checking', 'supported', 'challenged']);
const ACH_SENSITIVITY_OUTCOMES = Object.freeze(['would_change', 'would_not_change', 'unsure']);

function safeCaseUrl(value) {
  return safeUrl(value);
}

function caseExportFilename(title) {
  const slug = stripControls(title, 200)
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || 'case';
}

function sanitiseAnalystGrade(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const grade = {};
  for (const [axis, allowed] of Object.entries(ANALYST_AXES)) {
    grade[axis] = allowed.includes(value[axis]) ? value[axis] : null;
  }
  grade.gradedAt = isIsoTimestamp(value.gradedAt) ? value.gradedAt : null;
  return Object.keys(ANALYST_AXES).some(axis => grade[axis] !== null) ? grade : null;
}

function sanitiseAnalystRequirement(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const decision = typeof value.decision === 'string' ? stripControls(value.decision, 1000) : '';
  const stopCriteria = typeof value.stopCriteria === 'string' ? stripControls(value.stopCriteria, 2000) : '';
  let deadline = null;
  if (typeof value.deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.deadline)) {
    const date = new Date(`${value.deadline}T00:00:00Z`);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value.deadline) deadline = value.deadline;
  }
  if (!decision.trim() && !stopCriteria.trim() && !deadline) return null;
  return { decision, deadline, stopCriteria, updatedAt: isIsoTimestamp(value.updatedAt) ? value.updatedAt : null };
}

function emptyAchState() {
  return { ratings: {}, diagnosticity: {}, hypothesisNotes: {}, assumptions: [], sensitivity: [] };
}

function sanitiseAchRating(value) {
  return typeof value === 'string' && ACH_RATINGS.includes(value) ? value : null;
}

function sanitiseAchDiagnosticity(value) {
  return typeof value === 'string' && ACH_DIAGNOSTICITY.includes(value) ? value : null;
}

function sanitiseAchRatings(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let pinCount = 0;
  let cellCount = 0;
  for (const [rawPinId, rawCells] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(rawPinId)) continue;
    if (typeof rawPinId !== 'string') continue;
    const pinId = stripControls(rawPinId, 128).trim();
    if (!pinId || rawPinId.length > 128 || pinId.length > 128
        || !rawCells || typeof rawCells !== 'object' || Array.isArray(rawCells)) continue;
    const cells = {};
    for (const hypothesis of ACH_HYPOTHESES) {
      if (!Object.prototype.hasOwnProperty.call(rawCells, hypothesis.id)) continue;
      const rating = sanitiseAchRating(rawCells[hypothesis.id]);
      if (!rating || pinCount >= 200 || cellCount >= 1200) continue;
      cells[hypothesis.id] = rating;
      cellCount++;
    }
    if (Object.keys(cells).length) {
      out[pinId] = cells;
      pinCount++;
    }
  }
  return out;
}

function sanitiseAchDiagnosticityMap(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let count = 0;
  for (const [rawPinId, rawValue] of Object.entries(value)) {
    if (count >= 200 || ['__proto__', 'constructor', 'prototype'].includes(rawPinId)) continue;
    if (typeof rawPinId !== 'string' || rawPinId.length > 128) continue;
    const pinId = stripControls(rawPinId, 128).trim();
    const diagnosticity = sanitiseAchDiagnosticity(rawValue);
    if (pinId && diagnosticity) {
      out[pinId] = diagnosticity;
      count++;
    }
  }
  return out;
}

function sanitiseAchHypothesisNotes(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const hypothesis of ACH_HYPOTHESES) {
    if (typeof value[hypothesis.id] !== 'string') continue;
    const note = stripControls(value[hypothesis.id], 2000).trim().slice(0, 2000);
    if (note) out[hypothesis.id] = note;
  }
  return out;
}

function sanitiseAchAssumption(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.id !== 'string' || value.id.length > 128) return null;
  const id = stripControls(value.id, 128).trim();
  if (!id) return null;
  const text = typeof value.text === 'string' ? stripControls(value.text, 1000).trim().slice(0, 1000) : '';
  if (!text.trim()) return null;
  const seen = new Set();
  const basisPinIds = Array.isArray(value.basisPinIds) ? value.basisPinIds
    .map(id => typeof id === 'string' ? stripControls(id, 128).trim() : '')
    .filter(id => id && id.length <= 128 && !seen.has(id) && seen.add(id)).slice(0, 20) : [];
  return {
    id,
    text,
    basisPinIds,
    status: ACH_ASSUMPTION_STATUSES.includes(value.status) ? value.status : 'untested',
    note: typeof value.note === 'string' ? stripControls(value.note, 1000).trim().slice(0, 1000) : '',
  };
}

function sanitiseAchSensitivity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.id !== 'string' || value.id.length > 128) return null;
  const id = stripControls(value.id, 128).trim();
  const text = typeof value.text === 'string' ? stripControls(value.text, 1000).trim().slice(0, 1000) : '';
  if (!id || !text.trim()) return null;
  const affected = new Set();
  const affectedHypothesisIds = Array.isArray(value.affectedHypothesisIds)
    ? value.affectedHypothesisIds.filter(id => ACH_HYPOTHESES.some(h => h.id === id)
      && !affected.has(id) && affected.add(id)).slice(0, 6) : [];
  return {
    id,
    text,
    targetPinId: typeof value.targetPinId === 'string'
      ? (stripControls(value.targetPinId, 128).trim() || null) : null,
    assumptionId: typeof value.assumptionId === 'string'
      ? (stripControls(value.assumptionId, 128).trim() || null) : null,
    affectedHypothesisIds,
    outcome: ACH_SENSITIVITY_OUTCOMES.includes(value.outcome) ? value.outcome : 'unsure',
    note: typeof value.note === 'string' ? stripControls(value.note, 1000).trim().slice(0, 1000) : '',
  };
}

function sanitiseAchState(value) {
  const out = emptyAchState();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  out.ratings = sanitiseAchRatings(value.ratings);
  out.diagnosticity = sanitiseAchDiagnosticityMap(value.diagnosticity);
  out.hypothesisNotes = sanitiseAchHypothesisNotes(value.hypothesisNotes);
  if (Array.isArray(value.assumptions)) {
    const seen = new Set();
    for (const raw of value.assumptions) {
      const item = sanitiseAchAssumption(raw);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.assumptions.push(item);
        if (out.assumptions.length >= 50) break;
      }
    }
  }
  if (Array.isArray(value.sensitivity)) {
    const seen = new Set();
    for (const raw of value.sensitivity) {
      const item = sanitiseAchSensitivity(raw);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.sensitivity.push(item);
        if (out.sensitivity.length >= 50) break;
      }
    }
  }
  return out;
}

const ANALYST_HANDLING = Object.freeze(['shareable', 'share_with_conditions', 'local_only']);
const ANALYST_SOURCE_STATUSES = Object.freeze([
  'found', 'not_found', 'deleted', 'unknown', 'blocked', 'error',
  'timeout', 'skipped', 'auth_required', 'link',
]);
const CLUSTER_SUGGESTION_BASES = Object.freeze([
  'shared_host', 'shared_account_id', 'linked_account', 'profile_link',
]);
const ANALYST_CLUSTER_LIMIT = 100;
const NEXT_PROBE_TASK_LIMIT = 200;
const NEXT_PROBE_DISMISSAL_LIMIT = 200;
const CLUSTER_SUGGESTION_DISMISSAL_LIMIT = 200;
const PIVOT_LEAD_REVIEW_LIMIT = 200;

function sanitisePivotLeadReviews(value) {
  const records = new Map();
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.key !== 'string' || item.key.length > 500
        || !['linked_handle', 'bio_mention', 'external_domain'].includes(item.kind)
        || !item.key.startsWith(`${item.kind}:`) || !['vetted', 'rejected'].includes(item.state)
        || !isIsoTimestamp(item.reviewedAt)) continue;
    const valuePart = item.key.slice(item.kind.length + 1);
    if (!(item.kind === 'external_domain' ? /^[a-z0-9.-]{1,253}$/ : /^[a-z0-9._-]{1,50}$/).test(valuePart)) continue;
    const label = typeof item.label === 'string' ? stripControls(item.label, 300).trim() : '';
    const reason = typeof item.reason === 'string' ? stripControls(item.reason, 1000).trim() : '';
    const expectedLabel = item.kind === 'external_domain' ? valuePart : `@${valuePart}`;
    if (label.toLowerCase() !== expectedLabel || (item.state === 'rejected' && !reason)) continue;
    const record = { key: item.key, kind: item.kind, label, state: item.state, reason,
      sourcePinIds: Array.isArray(item.sourcePinIds)
        ? item.sourcePinIds.filter(id => typeof id === 'string')
          .map(id => stripControls(id, 200).trim()).filter(Boolean).slice(0, 10) : [],
      reviewedAt: item.reviewedAt };
    const old = records.get(record.key);
    if (!old || Date.parse(record.reviewedAt) > Date.parse(old.reviewedAt)) records.set(record.key, record);
  }
  return [...records.values()].slice(0, PIVOT_LEAD_REVIEW_LIMIT);
}

function sanitiseAnalystHandling(value) {
  return ANALYST_HANDLING.includes(value) ? value : null;
}

function sanitiseHandlingPair(value) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const code = sanitiseAnalystHandling(value.code);
  if (!code) return null;
  const note = code === 'share_with_conditions' && typeof value.note === 'string'
    ? stripControls(value.note, 500).trim().slice(0, 500) : '';
  return { code, note };
}

function sanitiseAnalystClusterRef(value) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof value.id !== 'string' || typeof value.label !== 'string') return null;
  const id = stripControls(value.id, 200).trim();
  const label = stripControls(value.label, 120).trim();
  return id && label && !['__proto__', 'constructor', 'prototype'].includes(id)
    ? { id, label } : null;
}

function sanitiseClusterRegistry(value) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(value)) return out;
  for (const raw of value) {
    if (out.length >= ANALYST_CLUSTER_LIMIT) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
        || typeof raw.id !== 'string' || typeof raw.label !== 'string'
        || !isIsoTimestamp(raw.createdAt)) continue;
    const id = stripControls(raw.id, 200).trim();
    const label = stripControls(raw.label, 120).trim();
    if (!id || !label || ['__proto__', 'constructor', 'prototype'].includes(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label, createdAt: raw.createdAt,
      note: typeof raw.note === 'string' ? stripControls(raw.note, 500).trim().slice(0, 500) : '' });
  }
  return out;
}

function analystSourceKey(value) {
  if (!value || typeof value !== 'object') return '';
  if (typeof value.sourceId === 'string' && stripControls(value.sourceId, 200).trim()) {
    return stripControls(value.sourceId, 200).trim();
  }
  if (typeof value.sourceKey === 'string' && stripControls(value.sourceKey, 200).trim()) {
    return stripControls(value.sourceKey, 200).trim();
  }
  const name = typeof value.name === 'string' ? stripControls(value.name, 200).trim().toLowerCase() : '';
  return name ? `name:${name}` : '';
}

function normaliseProbeUsername(value) {
  return typeof value === 'string' ? stripControls(value, 100).trim().toLowerCase().slice(0, 100) : '';
}

function nextProbeKey(username, sourceKey) {
  return `${normaliseProbeUsername(username)}|${stripControls(sourceKey, 200).trim()}`;
}

function sanitiseNextProbeTasks(value) {
  const out = [];
  const byId = new Map();
  if (!Array.isArray(value)) return out;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = typeof raw.id === 'string' ? stripControls(raw.id, 200).trim() : '';
    const sourceKey = analystSourceKey(raw);
    const username = normaliseProbeUsername(raw.username);
    const key = nextProbeKey(username, sourceKey);
    if (!id || !sourceKey || !username || (raw.key && raw.key !== key)) continue;
    const status = typeof raw.status === 'string' ? stripControls(raw.status, 50).trim() : '';
    if (!ANALYST_SOURCE_STATUSES.includes(status)) continue;
    const item = {
      id, key, sourceKey, username,
      label: typeof raw.label === 'string' ? stripControls(raw.label, 300).trim() : '',
      category: typeof raw.category === 'string' ? stripControls(raw.category, 100).trim() : '',
      status,
      url: typeof raw.url === 'string' && safeUrl(raw.url) !== '#' ? safeUrl(raw.url) : '',
      reason: typeof raw.reason === 'string' ? stripControls(raw.reason, 1000).trim() : '',
      createdAt: isIsoTimestamp(raw.createdAt) ? raw.createdAt : null,
      doneAt: raw.doneAt === null || raw.doneAt === undefined ? null
        : (isIsoTimestamp(raw.doneAt) ? raw.doneAt : null),
      updatedAt: isIsoTimestamp(raw.updatedAt) ? raw.updatedAt : null,
    };
    if (!item.label || !item.createdAt) continue;
    const previous = byId.get(id);
    if (!previous || Date.parse(item.updatedAt || item.createdAt) > Date.parse(previous.updatedAt || previous.createdAt)) {
      byId.set(id, item);
    }
  }
  return [...byId.values()].slice(0, NEXT_PROBE_TASK_LIMIT);
}

function sanitiseNextProbeDismissals(value) {
  return sanitiseDatedKeyRecords(value, NEXT_PROBE_DISMISSAL_LIMIT, 'dismissedAt',
    raw => {
      const sourceKey = analystSourceKey(raw);
      const username = normaliseProbeUsername(raw.username);
      const key = nextProbeKey(username, sourceKey);
      if (!sourceKey || !username || raw.key !== key) return null;
      return {
        key, sourceKey, username,
        label: typeof raw.label === 'string' ? stripControls(raw.label, 300).trim() : '',
        reason: typeof raw.reason === 'string' ? stripControls(raw.reason, 1000).trim() : '',
        dismissedAt: raw.dismissedAt,
        restoredAt: raw.restoredAt == null ? null : (isIsoTimestamp(raw.restoredAt) ? raw.restoredAt : null),
      };
    });
}

function sanitiseClusterSuggestionDismissals(value) {
  return sanitiseDatedKeyRecords(value, CLUSTER_SUGGESTION_DISMISSAL_LIMIT, 'dismissedAt',
    raw => {
      if (typeof raw.key !== 'string' || !raw.key || !CLUSTER_SUGGESTION_BASES.includes(raw.basis)) return null;
      return {
        key: stripControls(raw.key, 500000).trim(),
        basis: stripControls(raw.basis, 50).trim(),
        dismissedAt: raw.dismissedAt,
        restoredAt: raw.restoredAt == null ? null : (isIsoTimestamp(raw.restoredAt) ? raw.restoredAt : null),
      };
    });
}

function sanitiseDatedKeyRecords(value, limit, timestampKey, cleanRecord) {
  const byKey = new Map();
  if (!Array.isArray(value)) return [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isIsoTimestamp(raw[timestampKey])) continue;
    const item = cleanRecord(raw);
    if (!item || !item.key) continue;
    const currentTime = Math.max(Date.parse(item.dismissedAt || '') || 0, Date.parse(item.restoredAt || '') || 0);
    const existing = byKey.get(item.key);
    const existingTime = existing
      ? Math.max(Date.parse(existing.dismissedAt || '') || 0, Date.parse(existing.restoredAt || '') || 0) : -Infinity;
    if (!existing || currentTime > existingTime) byKey.set(item.key, item);
  }
  return [...byKey.values()].slice(0, limit);
}

function sanitiseAnalystAction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !ANALYST_ACTION_TYPES.includes(value.type) || !isIsoTimestamp(value.at)) return null;
  const id = typeof value.id === 'string' ? stripControls(value.id, 200).trim() : '';
  if (!id) return null;
  const achTypes = ['ach_rating_set', 'ach_diagnosticity_set', 'ach_hypothesis_note_set',
    'ach_assumption_added', 'ach_assumption_updated', 'ach_assumption_removed',
    'ach_sensitivity_added', 'ach_sensitivity_updated', 'ach_sensitivity_removed', 'ach_cleared'];
  if (achTypes.includes(value.type)) {
    const action = {
      id, at: value.at, type: value.type,
      targetPinId: typeof value.targetPinId === 'string'
        ? (stripControls(value.targetPinId, 128).trim() || null) : null,
      targetLabel: typeof value.targetLabel === 'string' ? stripControls(value.targetLabel, 300).trim() : '',
      reason: typeof value.reason === 'string' ? stripControls(value.reason, 1000).trim() : '',
      field: null, prev: null, next: null, reverts: null,
      hypothesisId: ACH_HYPOTHESES.some(h => h.id === value.hypothesisId) ? value.hypothesisId : null,
      assumptionId: typeof value.assumptionId === 'string'
        ? (stripControls(value.assumptionId, 128).trim() || null) : null,
      sensitivityId: typeof value.sensitivityId === 'string'
        ? (stripControls(value.sensitivityId, 128).trim() || null) : null,
    };
    if (value.type === 'ach_rating_set') {
      action.before = sanitiseAchRating(value.before);
      action.after = sanitiseAchRating(value.after);
      if ((value.targetPinId !== null && !action.targetPinId) || !action.hypothesisId
          || (value.before !== null && action.before === null)
          || (value.after !== null && action.after === null)) return null;
    } else if (value.type === 'ach_diagnosticity_set') {
      if (value.before !== null && !ACH_DIAGNOSTICITY.includes(value.before)) return null;
      if (value.after !== null && !ACH_DIAGNOSTICITY.includes(value.after)) return null;
      action.before = value.before === null ? null : value.before;
      action.after = value.after === null ? null : value.after;
      if (value.targetPinId !== null && (!action.targetPinId || action.targetPinId.length > 128)) return null;
    } else if (value.type === 'ach_hypothesis_note_set') {
      action.before = typeof value.before === 'string' ? stripControls(value.before, 2000).trim() : '';
      action.after = typeof value.after === 'string' ? stripControls(value.after, 2000).trim() : '';
      if (!action.hypothesisId) return null;
    } else if (value.type === 'ach_assumption_added' || value.type === 'ach_assumption_updated') {
      action.after = sanitiseAchAssumption(value.after);
      if (!action.after || !action.assumptionId) return null;
      action.before = value.type === 'ach_assumption_updated' ? sanitiseAchAssumption(value.before) : null;
      if (value.type === 'ach_assumption_updated' && (!action.before || action.before.id !== action.assumptionId)) return null;
    } else if (value.type === 'ach_assumption_removed') {
      action.before = sanitiseAchAssumption(value.before);
      action.unlinkedSensitivityIds = Array.isArray(value.unlinkedSensitivityIds)
        ? value.unlinkedSensitivityIds.filter(id => typeof id === 'string')
          .map(id => stripControls(id, 128).trim()).filter(Boolean).slice(0, 50) : [];
      if (!action.before || !action.assumptionId) return null;
    } else if (value.type === 'ach_sensitivity_added' || value.type === 'ach_sensitivity_updated') {
      action.after = sanitiseAchSensitivity(value.after);
      if (!action.after || !action.sensitivityId) return null;
      action.before = value.type === 'ach_sensitivity_updated' ? sanitiseAchSensitivity(value.before) : null;
      if (value.type === 'ach_sensitivity_updated' && (!action.before || action.before.id !== action.sensitivityId)) return null;
    } else if (value.type === 'ach_sensitivity_removed') {
      action.before = sanitiseAchSensitivity(value.before);
      if (!action.before || !action.sensitivityId) return null;
    } else if (value.type === 'ach_cleared') {
      action.beforeOmitted = value.beforeOmitted === true;
      action.before = action.beforeOmitted ? null : sanitiseAchState(value.before);
      if (!action.beforeOmitted && !action.before) return null;
    }
    return action;
  }
  const field = ['disposition', 'grade', 'requirement', 'cluster', 'handling',
    'case_handling', 'next_probe', 'pivot_lead'].includes(value.field)
    ? value.field : null;
  const cleanValue = item => {
    if (field === 'disposition') return ANALYST_DISPOSITIONS.includes(item) ? item : null;
    if (field === 'grade') return sanitiseAnalystGrade(item);
    if (field === 'requirement') return sanitiseAnalystRequirement(item);
    if (field === 'cluster') return sanitiseAnalystClusterRef(item);
    if (field === 'handling' || field === 'case_handling') return sanitiseHandlingPair(item);
    if (field === 'next_probe') {
      if (!item || typeof item !== 'object' || typeof item.key !== 'string'
          || !['tasked', 'dismissed', 'restored', 'done', 'open', null].includes(item.state)) return null;
      return { key: stripControls(item.key, 500000).trim(), state: item.state };
    }
    if (field === 'pivot_lead') {
      if (!item || typeof item !== 'object' || typeof item.key !== 'string'
          || !['vetted', 'rejected', null].includes(item.state)) return null;
      return { key: stripControls(item.key, 500).trim(), state: item.state };
    }
    return null;
  };
  const action = {
    id, at: value.at, type: value.type,
    targetPinId: typeof value.targetPinId === 'string' ? stripControls(value.targetPinId, 200) || null : null,
    targetLabel: typeof value.targetLabel === 'string' ? stripControls(value.targetLabel, 300) : '',
    reason: typeof value.reason === 'string' ? stripControls(value.reason, 1000) : '',
    field, prev: cleanValue(value.prev), next: cleanValue(value.next),
    achFieldKey: typeof value.achFieldKey === 'string' ? stripControls(value.achFieldKey, 300) : null,
    achHypothesisId: typeof value.achHypothesisId === 'string'
      && ACH_HYPOTHESES.some(h => h.id === value.achHypothesisId) ? value.achHypothesisId : null,
    reverts: value.type === 'revert' && typeof value.reverts === 'string'
      ? stripControls(value.reverts, 200) || null : null,
  };
  if (field === 'pivot_lead') {
    action.beforeReview = sanitisePivotLeadReviews(value.beforeReview ? [value.beforeReview] : [])[0] || null;
    action.afterReview = sanitisePivotLeadReviews(value.afterReview ? [value.afterReview] : [])[0] || null;
  }
  return action;
}

function sanitiseAnalystState(value) {
  if (value !== null && value !== undefined) {
    if (typeof value !== 'object' || Array.isArray(value) ||
        ![1, 2, 3].includes(value.analystVersion)) {
      return emptyAnalystState();
    }
  }
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const seen = new Set();
  const actions = (Array.isArray(source.actions) ? source.actions : [])
    .map(sanitiseAnalystAction).filter(action => {
      if (!action || seen.has(action.id)) return false;
      seen.add(action.id);
      return true;
    });
  actions.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    analystVersion: 3, requirement: sanitiseAnalystRequirement(source.requirement),
    actions: actions.slice(-ANALYST_MAX_ACTIONS), ach: sanitiseAchState(source.ach),
    caseHandling: sanitiseAnalystHandling(source.caseHandling),
    caseHandlingNote: source.caseHandling === 'share_with_conditions'
      ? (typeof source.caseHandlingNote === 'string' ? stripControls(source.caseHandlingNote, 500).trim().slice(0, 500) : '') : '',
    clusters: sanitiseClusterRegistry(source.clusters),
    nextProbeTasks: sanitiseNextProbeTasks(source.nextProbeTasks),
    nextProbeDismissals: sanitiseNextProbeDismissals(source.nextProbeDismissals),
    clusterSuggestionDismissals: sanitiseClusterSuggestionDismissals(source.clusterSuggestionDismissals),
    pivotLeadReviews: sanitisePivotLeadReviews(source.pivotLeadReviews),
  };
}

function emptyAnalystState() {
  return { analystVersion: 3, requirement: null, actions: [], ach: emptyAchState(),
    caseHandling: null, caseHandlingNote: '', clusters: [], nextProbeTasks: [],
    nextProbeDismissals: [], clusterSuggestionDismissals: [], pivotLeadReviews: [] };
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function computeNextProbeRecommendations(input = {}) {
  const results = Array.isArray(input.results) ? input.results : [];
  const manualResults = Array.isArray(input.manualResults) ? input.manualResults : [];
  const pins = Array.isArray(input.pins) ? input.pins : [];
  const state = sanitiseAnalystState(input.analystState);
  const username = normaliseProbeUsername(input.username);
  if ((!results.length && !manualResults.length) || !username) {
    return { recommendations: [], totalCandidates: 0 };
  }
  const alreadyPinned = candidate => pins.some(pin => {
    if (candidate.sourceId && pin.sourceId) return candidate.sourceId === pin.sourceId;
    const candidateName = typeof candidate.name === 'string' ? candidate.name.trim().toLowerCase() : '';
    const pinName = typeof pin.name === 'string' ? pin.name.trim().toLowerCase() : '';
    if (candidateName && pinName) return candidateName === pinName;
    return Boolean(candidate.url && pin.url && candidate.url === pin.url);
  });
  const candidates = new Map();
  const add = (item, manual) => {
    if (!item || typeof item !== 'object' || !['unknown', 'blocked', 'manual'].includes(item.status)) return;
    const name = typeof item.name === 'string' ? stripControls(item.name, 300).trim() : '';
    const sourceKey = analystSourceKey(item);
    if (!name || !sourceKey || alreadyPinned(item)) return;
    const key = nextProbeKey(username, sourceKey);
    if (state.nextProbeDismissals.some(record => record.key === key && record.restoredAt === null)) return;
    if (state.nextProbeTasks.some(task => task.key === key && !task.doneAt)) return;
    const existing = candidates.get(sourceKey);
    if (existing) {
      existing.inManualList ||= manual;
      if (manual) {
        const resultStatus = existing.resultStatus;
        existing.name = name;
        existing.category = typeof item.category === 'string' ? stripControls(item.category, 100).trim() : '';
        existing.status = item.status;
        existing.url = typeof item.url === 'string' && safeUrl(item.url) !== '#' ? safeUrl(item.url) : '';
        existing.manualResult = true;
        if (resultStatus !== item.status) {
          existing.extraReason = `Also listed with status ${resultStatus}.`;
        }
      } else {
        existing.resultStatus = item.status;
        if (existing.manualResult && existing.status !== item.status) {
          existing.extraReason = `Also listed with status ${item.status}.`;
        }
      }
      return;
    }
    candidates.set(sourceKey, {
      key, sourceKey, name,
      category: typeof item.category === 'string' ? stripControls(item.category, 100).trim() : '',
      status: item.status,
      url: typeof item.url === 'string' && safeUrl(item.url) !== '#' ? safeUrl(item.url) : '',
      resultStatus: item.status, manualResult: manual, inManualList: manual,
    });
  };
  manualResults.forEach(item => add(item, true));
  results.forEach(item => add(item, false));
  const candidateList = [...candidates.values()];
  const graded = pin => {
    const grade = sanitiseAnalystGrade(pin.analystGrade);
    return Boolean(grade && Object.keys(ANALYST_AXES).some(axis => grade[axis]));
  };
  const hasAnyRating = Object.values(state.ach.ratings).some(cells =>
    cells && Object.values(cells).some(Boolean));
  const ranked = candidateList.map(candidate => {
    let points = 30;
    const reasons = [candidate.status === 'manual'
      ? 'Manual source was not checked. Open it to check by hand.'
      : candidate.status === 'blocked'
        ? 'Automatic check was blocked. A manual check may resolve it.'
        : 'Automatic check could not decide (unknown). A manual check may resolve it.'];
    if (candidate.extraReason) reasons.push(candidate.extraReason);
    const categoryPins = pins.filter(pin => pin.category === candidate.category);
    const confirmedPins = categoryPins.filter(pin => pin.analystDisposition === 'confirmed');
    const foundPins = categoryPins.filter(pin => pin.status === 'found');
    const gradedPins = categoryPins.filter(graded);
    if (confirmedPins.length) {
      points += 25;
      reasons.push(`Category '${candidate.category}' already has confirmed pin(s); this source could corroborate or contradict them.`);
    } else if (!foundPins.length) {
      points += 20;
      reasons.push(`No confirmed or found pin yet in category '${candidate.category}'; this would open a new category.`);
    } else if (gradedPins.length) {
      points += 10;
      reasons.push(`Category '${candidate.category}' has graded pin(s) under review but none confirmed.`);
    }
    const categoryHasRating = categoryPins.some(pin => {
      const cells = state.ach.ratings[pin.localId];
      return cells && Object.values(cells).some(Boolean);
    });
    if (hasAnyRating && !categoryHasRating) {
      points += 15;
      reasons.push(`Open hypotheses have no rated evidence in category '${candidate.category}' yet; a result here could help discriminate between them.`);
    }
    return { ...candidate, points, reasons };
  });
  ranked.sort((a, b) => b.points - a.points
    || compareCodeUnits(a.category, b.category)
    || compareCodeUnits(a.name, b.name)
    || compareCodeUnits(a.sourceKey, b.sourceKey));
  return {
    recommendations: ranked.slice(0, 10).map(({ key, sourceKey, name, category, status, url, reasons }) =>
      ({ key, sourceKey, name, category, status, url, reasons })),
    totalCandidates: ranked.length,
  };
}

function computeClusterSummary(pins, clusters) {
  const list = Array.isArray(pins) ? pins : [];
  const registry = sanitiseClusterRegistry(clusters);
  const rows = registry.map(cluster => {
    const members = list.filter(pin => pin.analystCluster?.id === cluster.id);
    const dispositionCounts = { confirmed: 0, rejected: 0, excluded: 0, unreviewed: 0 };
    const categories = new Set();
    for (const pin of members) {
      const disposition = ANALYST_DISPOSITIONS.includes(pin.analystDisposition)
        ? pin.analystDisposition : 'unreviewed';
      dispositionCounts[disposition]++;
      if (typeof pin.category === 'string' && pin.category) categories.add(pin.category);
    }
    return { id: cluster.id, label: cluster.label, pinCount: members.length,
      dispositionCounts, categories: [...categories].sort(compareCodeUnits) };
  });
  const confirmed = list.filter(pin => pin.analystDisposition === 'confirmed');
  const clusteredConfirmed = confirmed.filter(pin => pin.analystCluster?.id);
  const clusterIds = new Set(clusteredConfirmed.map(pin => pin.analystCluster.id));
  return {
    distinctClusterCount: rows.filter(row => row.pinCount > 0).length,
    clusteredPinCount: list.filter(pin => pin.analystCluster?.id).length,
    unclusteredPinCount: list.filter(pin => !pin.analystCluster?.id).length,
    clusters: rows,
    largestClusterSize: rows.reduce((largest, row) => Math.max(largest, row.pinCount), 0),
    singleClusterCorroboration: confirmed.length >= 3 && clusteredConfirmed.length === confirmed.length && clusterIds.size === 1,
    unclusteredConfirmed: confirmed.some(pin => !pin.analystCluster?.id),
  };
}

function clusterSuggestionKey(basis, pins) {
  const keys = (Array.isArray(pins) ? pins : []).map(pin =>
    analystSourceKey(pin) || (typeof pin.localId === 'string' ? stripControls(pin.localId, 200) : ''))
    .filter(Boolean).sort(compareCodeUnits);
  return `${basis}|${keys.join(',')}`;
}

function recheckStableAccountIds(result, pins) {
  const source = recheckIdSource(result);
  if (!source) return [];
  const matchingPins = (Array.isArray(pins) ? pins : [])
    .map((pin, index) => ({ pin, index }))
    .filter(({ pin }) => pin.name === result.name && recheckIdSource(pin)?.host === source.host);
  if (!matchingPins.length) return [{ outcome: 'no-saved-id', pinIndex: null }];
  const currentId = stableAccountId(result);
  return matchingPins.map(({ pin, index }) => {
    const savedId = stableAccountId(pin);
    const hasSavedClue = Boolean(profileView(pin).profile?.accountId);
    return { pinIndex: index, outcome: !savedId
      ? (!currentId && hasSavedClue ? 'id-absent' : 'no-saved-id')
      : !currentId ? 'id-absent' : savedId === currentId ? 'same-id' : 'different-id' };
  });
}

function computeClusterSuggestions(pins, analystStateValue) {
  const list = Array.isArray(pins) ? pins : [];
  const state = sanitiseAnalystState(analystStateValue);
  const groups = [];
  const addGroup = (basis, detail, members) => {
    const unique = [...new Map(members.map(pin => [pin.localId, pin])).values()];
    if (unique.length < 2) return;
    const assigned = unique.map(pin => pin.analystCluster?.id || null);
    if (assigned.every(id => id && id === assigned[0])) return;
    const key = clusterSuggestionKey(basis, unique);
    const dismissal = state.clusterSuggestionDismissals.find(item => item.key === key);
    if (dismissal && dismissal.restoredAt === null) return;
    groups.push({
      key, basis, detail, pinIds: unique.map(pin => pin.localId),
      pinLabels: unique.map(pin => `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`),
      mergesClusters: new Set(assigned.filter(Boolean)).size > 1,
    });
  };
  const byHost = new Map();
  const byAccount = new Map();
  const profileViews = new Map(list.map(pin => [pin, profileView(pin)]));
  for (const pin of list) {
    try {
      const host = new URL(pin.url).hostname.toLowerCase();
      if (host) {
        if (!byHost.has(host)) byHost.set(host, []);
        byHost.get(host).push(pin);
      }
    } catch (_) {}
    const accountId = typeof stableAccountId === 'function' ? stableAccountId(pin) : null;
    const source = typeof stableIdSource === 'function' ? stableIdSource(pin) : null;
    if (source && accountId !== null) {
      const key = JSON.stringify([source.host, accountId]);
      if (!byAccount.has(key)) byAccount.set(key, []);
      byAccount.get(key).push(pin);
    }
  }
  for (const [host, members] of byHost) addGroup('shared_host', `Same host: ${host}`, members);
  for (const members of byAccount.values()) {
    if (members.length > 1) {
      const sourceNames = [...new Set(members.map(pin => pin.name || pin.sourceId || 'source'))];
      addGroup('shared_account_id', `Same account ID on ${sourceNames.join(', ')}`, members);
    }
  }
  const label = pin => `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`;
  for (const pin of list) {
    const profile = profileViews.get(pin)?.profile;
    const links = linkedAccountsFor(profile?.links || []);
    for (const account of links) {
      const other = list.find(candidate => candidate !== pin
        && candidate.name === account.site && candidate.username === account.username);
      if (other) addGroup('linked_account', `${label(pin)} lists ${label(other)} as a linked account`, [pin, other]);
    }
    for (const link of profile?.links || []) {
      let linked;
      try { linked = new URL(link); } catch (_) { continue; }
      const linkedUsername = linked.pathname.split('/').filter(Boolean).pop() || '';
      for (const other of list) {
        if (other === pin || !other.url) continue;
        let target;
        try { target = new URL(other.url); } catch (_) { continue; }
        const targetUsername = target.pathname.split('/').filter(Boolean).pop() || '';
        if (linked.hostname.toLowerCase() === target.hostname.toLowerCase()
            && linkedUsername && targetUsername && linkedUsername === targetUsername
            && (!other.username || linkedUsername === other.username)) {
          addGroup('profile_link', `${label(pin)} links to ${label(other)}`, [pin, other]);
        }
      }
    }
  }
  const unique = new Map();
  for (const suggestion of groups) {
    const existing = unique.get(suggestion.key);
    if (!existing) unique.set(suggestion.key, suggestion);
    else if (!existing.detail.includes(suggestion.detail)) existing.detail += `; ${suggestion.detail}`;
  }
  return [...unique.values()];
}

function assessHandleRarity(handle) {
  if (typeof handle !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(handle)) {
    return { category: 'ordinary', reasons: [] };
  }
  const text = handle.toLowerCase();
  const letters = text.replace(/[^a-z]/g, '');
  const hasDigit = /\d/.test(text);
  const hasSeparator = /[._-]/.test(text);
  const lettersOnly = /^[a-z]+$/.test(text);
  const vowelRatio = letters.length ? (letters.match(/[aeiou]/g) || []).length / letters.length : 0;
  const suffix = /^([a-z]+)\d{1,4}$/.exec(text);
  const repeated = /(.)\1{2}/.test(text);
  const reasons = [];
  if (text.length >= 12) reasons.push(`${text.length} characters`);
  if (text.length >= 9 && (hasDigit || hasSeparator)) reasons.push(`${text.length} characters with ${hasDigit ? 'digits' : 'separators'}`);
  if (hasDigit && hasSeparator) reasons.push('mixes digits and separators');
  if (letters.length && vowelRatio <= 0.2 && text.length >= 7) reasons.push('unusual letter pattern');
  if (reasons.length) return { category: 'distinctive', reasons };
  if (text.length <= 6 && lettersOnly) reasons.push('short, letters only');
  if (suffix && suffix[1].length <= 8) reasons.push('common name-plus-digits pattern');
  if (text.length <= 8 && lettersOnly && vowelRatio >= 0.3 && vowelRatio <= 0.6) reasons.push('letters only with a balanced vowel pattern');
  if (reasons.length) return { category: 'common_looking', reasons };
  reasons.push(`${text.length} characters`);
  if (hasDigit) reasons.push('contains digits');
  if (hasSeparator) reasons.push('contains separators');
  if (lettersOnly) reasons.push('letters only');
  if (repeated) reasons.push('repeated character');
  return { category: 'ordinary', reasons };
}

function computePivotLeads(pins, options = {}) {
  const leads = new Map();
  const sourcePins = new Map();
  const sourceKeys = new Map();
  const sourceUrls = new Map();
  const mentions = [];
  const current = typeof options.currentUsername === 'string' ? options.currentUsername.toLowerCase() : '';
  const add = (kind, value, source) => {
    const key = `${kind}:${(value.handle || value.domain).toLowerCase()}`;
    if (!leads.has(key)) {
      leads.set(key, { key, kind, clueKind: kind === 'bio_mention' ? 'handle_lead' : 'profile_link',
        ...value, epistemicState: 'inferred', vettingState: 'unreviewed', reviewReason: '',
        rarity: value.handle ? assessHandleRarity(value.handle) : null, verdictContribution: 'none', sources: [] });
      sourcePins.set(key, new Set());
      sourceKeys.set(key, new Set());
      sourceUrls.set(key, []);
    }
    const lead = leads.get(key);
    if (!lead.url && value.url) {
      lead.url = value.url;
      if (value.site) lead.site = value.site;
    }
    if (value.url) sourceUrls.get(key).push({ pinId: source.pinId, url: value.url });
    const identities = sourcePins.get(key);
    identities.add(source.pinId);
    const sources = sourceKeys.get(key);
    const sourceKey = JSON.stringify([source.pinId, source.field]);
    if (!sources.has(sourceKey)) {
      sources.add(sourceKey);
      if (lead.sources.length < 10) lead.sources.push(source);
      else lead.sourcesTruncated = true;
    }
    if (kind === 'external_domain' && identities.size >= 2) lead.clueKind = 'shared_link';
  };
  for (const [index, pin] of (Array.isArray(pins) ? pins : []).entries()) {
    if (!pin || pin.status !== 'found' || pin.analystDisposition === 'excluded' || pin.analystDisposition === 'rejected') continue;
    if (!pin.profile) continue;
    const view = profileView(pin);
    const profile = view?.profile;
    if (!profile) continue;
    const enrichment = view.enrichment;
    const source = (field, link) => {
      const entry = enrichment?.fields?.[field];
      const p = field === 'links' && (!Array.isArray(entry?.value) || !entry.value.includes(link))
        ? null : entry?.provenance;
      return { pinId: pin.localId || `pin-${index}`, pinLabel: stripControls(`${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`),
        field, provenance: p ? { epistemicState: p.epistemicState, schema: p.schema, host: p.source?.host || null, observedAt: p.observedAt } : null };
    };
    const own = typeof pin.username === 'string' ? pin.username.toLowerCase() : '';
    const validHandle = handle => typeof handle === 'string' && /^[A-Za-z0-9._-]{1,50}$/.test(handle)
      && handle.toLowerCase() !== own && handle.toLowerCase() !== current;
    const linkedHere = new Set();
    let ownHost = '';
    try { ownHost = new URL(pin.url).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) {}
    const considerUrl = (raw, field) => {
      const url = httpsUrl(raw);
      if (!url || safeUrl(url) === '#') return;
      const matches = linkedAccountsFor([url]);
      if (matches.length) {
        for (const account of matches) {
          if (!validHandle(account.username)) continue;
          linkedHere.add(account.username.toLowerCase());
          add('linked_handle', { handle: account.username, site: account.site, url }, source(field, url));
        }
        return;
      }
      const domain = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
      if (domain && domain !== ownHost) add('external_domain', { domain, url }, source(field, url));
    };
    for (const { url, field } of capturedPublicProfileLinks(profile)) considerUrl(url, field);
    for (const [field, site] of [['twitterUsername', 'Twitter'], ['githubUsername', 'GitHub']]) {
      const handle = profile[field];
      if (validHandle(handle)) add('linked_handle', { handle, site }, source(field));
    }
    for (const proof of profile.keybaseProofs || []) {
      if (httpsUrl(proof.url) && validHandle(proof.nametag)) {
        add('linked_handle', { handle: proof.nametag, site: proof.service }, source('keybaseProofs'));
      }
    }
    if (profile.contactEmail) {
      const domain = profile.contactEmail.slice(profile.contactEmail.lastIndexOf('@') + 1).toLowerCase();
      const url = httpsUrl(`https://${domain}/`);
      if (url && new URL(url).hostname === domain && domain.includes('.') && domain !== ownHost) {
        add('external_domain', { domain }, source('contactEmail'));
      }
    }
    const bio = profile.bio || '';
    if (/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(bio)) continue;
    const re = /(?:^|[\s(])@([A-Za-z0-9._-]{2,50})(?![A-Za-z0-9._-])/g;
    for (const match of bio.matchAll(re)) {
      const handle = match[1].replace(/[._-]+$/, '');
      if (handle.length < 2 || /^\d+$/.test(handle) || !validHandle(handle) || linkedHere.has(handle.toLowerCase())) continue;
      mentions.push({ handle, source: source('bio') });
    }
  }
  for (const mention of mentions) {
    const linked = leads.get(`linked_handle:${mention.handle.toLowerCase()}`);
    if (linked) add('linked_handle', { handle: linked.handle, site: linked.site, url: linked.url }, mention.source);
    else add('bio_mention', { handle: mention.handle }, mention.source);
  }
  for (const result of Array.isArray(options.resolved) ? options.resolved : []) {
    const pin = (Array.isArray(pins) ? pins : []).find(item => item.localId === result.pinId && item.status === 'found' &&
      !['excluded', 'rejected'].includes(item.analystDisposition) && httpsUrl(item.url) === result.sourceUrl);
    if (!pin) continue;
    const source = { pinId: pin.localId, pinLabel: stripControls(`${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`),
      field: 'resolved link', provenance: null };
    const normaliseLink = raw => {
      try {
        const url = new URL(httpsUrl(raw));
        return { host: url.hostname.toLowerCase().replace(/^www\./, ''), port: url.port,
          path: url.pathname.replace(/\/+$/, '') || '/', search: url.search };
      } catch (_) { return null; }
    };
    const matches = (left, right, domainOnly) => {
      const a = normaliseLink(left), b = normaliseLink(right);
      return !!a && !!b && a.host === b.host && a.port === b.port &&
        (domainOnly || (a.path === b.path && a.search === b.search));
    };
    const annotate = lead => {
      if (!result.finalUrl) return;
      lead.resolved = true;
      if (result.reciprocal === true) lead.reciprocal = true;
      if (result.sameAsBacklink === true) lead.sameAsBacklink = true;
    };
    for (const lead of leads.values()) {
      if (lead.kind === 'bio_mention') continue;
      if (sourceUrls.get(lead.key).some(item => item.pinId === pin.localId &&
          [result.url, result.finalUrl].some(url => matches(item.url, url, lead.kind === 'external_domain')))) annotate(lead);
    }
    if (!result.finalUrl) continue;
    const urls = [result.finalUrl, ...(result.relMe || []), ...(result.sameAs || [])];
    for (const raw of urls) {
      const url = httpsUrl(raw);
      if (!url) continue;
      for (const account of linkedAccountsFor([url])) {
        if (account.username.toLowerCase() === String(pin.username || '').toLowerCase() ||
            account.username.toLowerCase() === current) continue;
        const evidence = raw === result.finalUrl ? source
          : { ...source, pinLabel: `${source.pinLabel} → ${result.finalHost || 'resolved page'}`, field: 'resolved page link' };
        add('linked_handle', { handle: account.username, site: account.site, url }, evidence);
        const lead = leads.get(`linked_handle:${account.username.toLowerCase()}`);
        if (raw === result.finalUrl) annotate(lead);
      }
    }
  }
  const reviews = new Map((Array.isArray(options.reviews) ? options.reviews : []).map(item => [item.key, item]));
  for (const lead of leads.values()) {
    const review = reviews.get(lead.key);
    if (review && ['vetted', 'rejected'].includes(review.state)) {
      lead.vettingState = review.state;
      lead.reviewReason = review.reason || '';
    }
  }
  const rank = { linked_handle: 0, external_domain: 1, bio_mention: 2 };
  const rarityRank = { distinctive: 0, ordinary: 1, common_looking: 2 };
  const sorted = [...leads.values()].sort((a, b) =>
    (a.vettingState === 'vetted' ? 0 : 1) - (b.vettingState === 'vetted' ? 0 : 1)
    || rank[a.kind] - rank[b.kind] ||
    sourceKeys.get(b.key).size - sourceKeys.get(a.key).size ||
    (rarityRank[a.rarity?.category] ?? 1) - (rarityRank[b.rarity?.category] ?? 1) ||
    compareCodeUnits((a.handle || a.domain).toLowerCase(), (b.handle || b.domain).toLowerCase()));
  const active = sorted.filter(lead => lead.vettingState !== 'rejected');
  const rejected = sorted.filter(lead => lead.vettingState === 'rejected');
  const limit = options.forRedaction ? Infinity : 20;
  return { leads: active.slice(0, limit), totalLeads: active.length,
    rejectedLeads: rejected.slice(0, limit), totalRejected: rejected.length };
}

function contentNormText(value) {
  return stripControls(String(value == null ? '' : value).normalize('NFKC').toLowerCase(), 1000)
    .replace(/\s+/g, ' ').trim();
}

function contentPictureReference(value) {
  const valid = httpsUrl(value);
  if (!valid) return null;
  try {
    const url = new URL(valid);
    return `${url.hostname.toLowerCase().replace(/^www\./, '')}${url.pathname.toLowerCase()}`;
  } catch (_) { return null; }
}

function avatarHashDistance(a, b) {
  let distance = 0;
  for (let i = 0; i < 16; i++) {
    let bits = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (bits) { distance++; bits &= bits - 1; }
  }
  return distance;
}

function computeContentClues(pins) {
  const stopwords = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'you', 'your', 'are',
    'was', 'not', 'all', 'can', 'has', 'have', 'its', 'it', 'in', 'on', 'of', 'to', 'a', 'an',
    'i', 'me', 'my', 'we', 'our', 'is', 'at', 'by', 'or', 'be', 'do', 'if', 'so', 'no', 'up']);
  const unsafeText = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
  const defaultPicture = /(default|placeholder|blank|no[-_]?avatar|avatar[-_]?default|profile[-_]?default|missing|silhouette|letter[_-]?avatar|gravatar\.com\/avatar\/0{32})/i;
  const eligible = [];
  for (const [index, pin] of (Array.isArray(pins) ? pins : []).entries()) {
    if (!pin || pin.status !== 'found' || pin.analystDisposition === 'excluded'
        || pin.analystDisposition === 'rejected' || !pin.profile) continue;
    const view = profileView(pin);
    const profile = view?.profile;
    if (!profile) continue;
    eligible.push({ pin, profile, index, enrichment: view.enrichment });
    if (eligible.length > 100) break;
  }
  const considered = eligible.slice(0, 100);
  const clues = new Map();
  const pinCounts = new Map();
  const rank = { image_hash_match: -1, same_picture_reference: 0, shared_bio_phrase: 1, shared_display_name: 2,
    shared_location: 3, shared_hashtags: 4, shared_bio_terms: 5, default_picture_reference: 6 };
  const sourceFor = (entry, field) => {
    const enrichment = entry.enrichment;
    const provenance = enrichment?.fields?.[field]?.provenance;
    return {
      pinId: entry.pin.localId || `pin-${entry.index}`,
      pinLabel: stripControls(`${entry.pin.name || 'Source'}${entry.pin.username ? ` @${entry.pin.username}` : ''}`),
      field,
      provenance: provenance ? { epistemicState: provenance.epistemicState, schema: provenance.schema,
        host: provenance.source.host, observedAt: provenance.observedAt } : null,
    };
  };
  const add = (kind, normalized, detail, entries, field) => {
    const unique = new Map();
    for (const entry of entries) {
      const source = sourceFor(entry, field);
      if (!unique.has(source.pinId)) unique.set(source.pinId, source);
    }
    if (unique.size < 2) return;
    const key = `${kind}:${normalized}`;
    pinCounts.set(key, Math.max(pinCounts.get(key) || 0, unique.size));
    if (!clues.has(key)) {
      const sources = [...unique.values()];
      clues.set(key, {
        key, kind, detail: String(detail).slice(0, kind === 'image_hash_match' ? 300 : 200),
        pinIds: sources.slice(0, 10).map(source => source.pinId),
        pinLabels: sources.slice(0, 10).map(source => source.pinLabel),
        fields: [field], sources: sources.slice(0, 10),
        ...(sources.length > 10 ? { sourcesTruncated: true } : {}),
        epistemicState: 'inferred', verdictContribution: 'none',
      });
    } else {
      const clue = clues.get(key);
      for (const source of unique.values()) {
        if (clue.sources.some(existing => existing.pinId === source.pinId)) continue;
        if (clue.sources.length < 10) {
          clue.sources.push(source);
          clue.pinIds.push(source.pinId);
          clue.pinLabels.push(source.pinLabel);
        } else clue.sourcesTruncated = true;
      }
    }
  };
  const safeField = (entry, field) => {
    const value = entry.profile[field];
    return typeof value === 'string' && !unsafeText.test(value) ? contentNormText(value) : '';
  };
  const pictureInfo = entry => {
    const reference = contentPictureReference(entry.profile.picture);
    if (!reference) return null;
    let url;
    try { url = new URL(httpsUrl(entry.profile.picture)); }
    catch (_) { return null; }
    const isFallback = /fallback/i.test(`${url.pathname}?${url.search}`);
    return {
      reference,
      detail: reference.slice(0, 200),
      isDefault: defaultPicture.test(reference),
      isFallback,
    };
  };
  const hashed = considered.filter(entry => {
    const avatar = entry.pin.avatarHash;
    const picture = pictureInfo(entry);
    return picture && !picture.isFallback && !picture.isDefault && avatar && (!avatar.status || avatar.status === 'ok')
      && /^[0-9a-f]{16}$/.test(avatar.hash) && avatar.pictureReference === picture.reference;
  });
  const visited = new Set();
  for (const first of hashed) {
    if (visited.has(first)) continue;
    const cluster = [first];
    visited.add(first);
    for (let i = 0; i < cluster.length; i++) {
      for (const candidate of hashed) {
        if (!visited.has(candidate) && avatarHashDistance(cluster[i].pin.avatarHash.hash, candidate.pin.avatarHash.hash) <= 10) {
          visited.add(candidate);
          cluster.push(candidate);
        }
      }
    }
    if (cluster.length < 2) continue;
    let maxDistance = 0;
    for (let i = 0; i < cluster.length; i++) for (let j = i + 1; j < cluster.length; j++) {
      maxDistance = Math.max(maxDistance, avatarHashDistance(cluster[i].pin.avatarHash.hash, cluster[j].pin.avatarHash.hash));
    }
    const commonImage = (selected, candidates) => {
      if (selected.length >= 5) return true;
      if (selected.length + candidates.length < 5) return false;
      for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        const source = entry.pin.sourceId || entry.pin.name || entry.pin.url || entry.pin.localId;
        if (selected.some(other => (other.pin.sourceId || other.pin.name || other.pin.url || other.pin.localId) === source)) continue;
        if (commonImage([...selected, entry], candidates.slice(i + 1).filter(other =>
          avatarHashDistance(entry.pin.avatarHash.hash, other.pin.avatarHash.hash) <= 4))) return true;
      }
      return false;
    };
    const caution = commonImage([], cluster)
      ? ' This image appears on many profiles and may be a common/default image; treat with extra caution.' : '';
    const detail = `Same or near-same avatar image (hash distance ${maxDistance}, threshold 10). Visual similarity only — not the same person, not face recognition.${caution}`;
    add('image_hash_match', JSON.stringify(cluster.map(entry => entry.pin.localId || `pin-${entry.index}`).sort(compareCodeUnits)),
      detail, cluster, 'picture');
  }
  const pictures = new Map();
  for (const entry of considered) {
    const picture = pictureInfo(entry);
    if (!picture || picture.isFallback) continue;
    if (!pictures.has(picture.reference)) pictures.set(picture.reference, { picture, entries: [] });
    pictures.get(picture.reference).entries.push(entry);
  }
  for (const [reference, group] of pictures) {
    if (group.entries.length < 2) continue;
    if (group.picture.isDefault) {
      add('default_picture_reference', reference,
        `Looks like a default or placeholder picture reference: ${group.picture.detail}; carries little weight.`,
        group.entries, 'picture');
    } else add('same_picture_reference', reference, group.picture.detail, group.entries, 'picture');
  }

  const nameGroups = new Map();
  const locationGroups = new Map();
  for (const entry of considered) {
    const name = safeField(entry, 'name');
    const own = typeof entry.pin.username === 'string' && !unsafeText.test(entry.pin.username)
      ? contentNormText(entry.pin.username) : '';
    if (name.length >= 3 && name !== own) {
      if (!nameGroups.has(name)) nameGroups.set(name, []);
      nameGroups.get(name).push(entry);
    }
    const location = safeField(entry, 'location');
    if (location.length >= 3) {
      if (!locationGroups.has(location)) locationGroups.set(location, []);
      locationGroups.get(location).push(entry);
    }
  }
  for (const [value, entries] of nameGroups) {
    if (entries.length >= 2) add('shared_display_name', value, value, entries, 'name');
  }
  for (const [value, entries] of locationGroups) {
    if (entries.length >= 2) add('shared_location', value, value, entries, 'location');
  }

  const bios = new Map();
  const hashtags = new Map();
  for (const entry of considered) {
    const bio = safeField(entry, 'bio');
    if (!bio) continue;
    const tokens = bio.match(/[a-z0-9]+/g) || [];
    const hashtagsHere = new Set([...bio.matchAll(/#([a-z0-9_]{2,50})/g)].map(match => match[1]));
    const handlesHere = new Set([...bio.matchAll(/@([a-z0-9._-]{2,50})/g)]
      .flatMap(match => match[1].match(/[a-z0-9]+/g) || []));
    const excludedTerms = new Set([...hashtagsHere].flatMap(tag => tag.match(/[a-z0-9]+/g) || []));
    for (const token of handlesHere) excludedTerms.add(token);
    const terms = new Set(tokens.filter(token => token.length >= 4 && !stopwords.has(token)
      && !excludedTerms.has(token)));
    bios.set(entry, { bio, tokens, terms });
    for (const tag of hashtagsHere) {
      if (!hashtags.has(tag)) hashtags.set(tag, []);
      hashtags.get(tag).push(entry);
    }
  }
  for (const [tag, entries] of hashtags) {
    if (entries.length >= 2) add('shared_hashtags', `#${tag}`, `#${tag}`, entries, 'bio');
  }

  const phraseGroups = new Map();
  for (const [entry, data] of bios) {
    for (let size = 4; size <= data.tokens.length; size++) {
      for (let start = 0; start + size <= data.tokens.length; start++) {
        const phraseTokens = data.tokens.slice(start, start + size);
        const phrase = phraseTokens.join(' ');
        if (phrase.length < 15 || phraseTokens.filter(token => !stopwords.has(token)).length < 2) continue;
        if (!phraseGroups.has(phrase)) phraseGroups.set(phrase, { tokens: phraseTokens, entries: [] });
        if (!phraseGroups.get(phrase).entries.includes(entry)) phraseGroups.get(phrase).entries.push(entry);
      }
    }
  }
  const sharedPhrases = [...phraseGroups.entries()].filter(([, group]) => group.entries.length >= 2);
  const emittedPhrases = sharedPhrases.filter(([phrase, group]) => !sharedPhrases.some(([longer, longerGroup]) =>
    longer.length > phrase.length && longerGroup.entries.length >= 2
    && longer.split(' ').some((_, index, tokens) => tokens.slice(index, index + group.tokens.length).join(' ') === phrase)));
  const excludedByPin = new Map();
  for (const [phrase, group] of emittedPhrases) {
    for (const entry of group.entries) {
      if (!excludedByPin.has(entry)) excludedByPin.set(entry, new Set());
      for (const token of group.tokens) excludedByPin.get(entry).add(token);
    }
    add('shared_bio_phrase', phrase, phrase, group.entries, 'bio');
  }

  const termSets = new Map();
  for (const [entry, data] of bios) {
    const excluded = excludedByPin.get(entry) || new Set();
    termSets.set(entry, new Set([...data.terms].filter(token => !excluded.has(token))));
  }
  const entries = [...termSets.keys()];
  for (let first = 0; first < entries.length; first++) {
    for (let second = first + 1; second < entries.length; second++) {
      const left = entries[first];
      const right = entries[second];
      const overlap = [...termSets.get(left)].filter(token => termSets.get(right).has(token)).sort(compareCodeUnits);
      if (overlap.length < 3) continue;
      const pair = [left, right].sort((a, b) => compareCodeUnits(
        a.pin.localId || `pin-${a.index}`, b.pin.localId || `pin-${b.index}`));
      const normalized = JSON.stringify(pair.map(entry => entry.pin.localId || `pin-${entry.index}`));
      add('shared_bio_terms', normalized, overlap.slice(0, 8).join(', '), pair, 'bio');
    }
  }

  const sorted = [...clues.values()].sort((a, b) => rank[a.kind] - rank[b.kind]
    || pinCounts.get(b.key) - pinCounts.get(a.key) || compareCodeUnits(a.key, b.key));
  const totalClues = sorted.length;
  return { clues: sorted.slice(0, 50), totalClues, pinsConsidered: considered.length,
    pinsTruncated: eligible.length > 100 };
}

function planHandlingExport(pins, analystStateValue) {
  const state = sanitiseAnalystState(analystStateValue);
  const localOnlyPins = [];
  const conditionsPins = [];
  let unmarkedCount = 0;
  let shareableCount = 0;
  for (const pin of Array.isArray(pins) ? pins : []) {
    const code = effectiveHandlingCode(pin, state);
    const ref = { localId: pin.localId || null,
      label: `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}` };
    if (code === 'local_only') localOnlyPins.push(ref);
    else if (code === 'share_with_conditions') {
      conditionsPins.push({ ...ref, note: pin.analystHandling === code
        ? (pin.analystHandlingNote || '') : (state.caseHandlingNote || '') });
    } else if (code === 'shareable') shareableCount++;
    else if (!code) unmarkedCount++;
  }
  const requiresCheckpoint = state.caseHandling === 'local_only' || localOnlyPins.length > 0
    || state.caseHandling === 'share_with_conditions'
    || conditionsPins.length > 0;
  return {
    caseHandling: state.caseHandling, localOnlyPins, conditionsPins, shareableCount, unmarkedCount,
    requiresCheckpoint, redactionAvailable: state.caseHandling !== 'local_only',
  };
}

function handlingRank(code) {
  return ({ local_only: 3, share_with_conditions: 2, shareable: 1 })[code] || 0;
}

function effectiveHandlingCode(pin, state) {
  if (state.caseHandling === 'local_only') return 'local_only';
  return handlingRank(pin.analystHandling) > handlingRank(state.caseHandling)
    ? pin.analystHandling || null : state.caseHandling || null;
}

function buildRedactedExport(pins, captureMap, analystStateValue) {
  const state = sanitiseAnalystState(analystStateValue);
  const allPins = Array.isArray(pins) ? pins : [];
  const excluded = allPins.filter(pin => state.caseHandling === 'local_only'
    || pin.analystHandling === 'local_only');
  const excludedIds = new Set(excluded.map(pin => pin.localId).filter(Boolean));
  const excludedLabels = new Set(excluded.flatMap(pin => [pin.name, pin.displayName].filter(Boolean).map(name =>
    `${name}${pin.username ? ` @${pin.username}` : ''}`.trim())));
  const excludedUrls = new Set(excluded.map(pin => pin.url).filter(Boolean));
  const excludedCaptureIds = new Set(excluded.map(pin => pin.captureId).filter(Boolean));
  const excludedSourceKeys = new Set(excluded.map(analystSourceKey).filter(Boolean));
  const retainedPins = allPins.filter(pin => !excluded.includes(pin));
  const retainedIds = new Set(retainedPins.map(pin => pin.localId));
  const retainedCaptures = Object.fromEntries(Object.entries(captureMap || {}).filter(([key, capture]) =>
    !excludedUrls.has(key) && !excludedIds.has(key) && !excludedCaptureIds.has(key) && !excludedUrls.has(capture?.url)
    && !excludedCaptureIds.has(capture?.captureId)));
  const clusterIds = new Set(retainedPins.map(pin => pin.analystCluster?.id).filter(Boolean));
  const removedClusterLabels = new Set(state.clusters.filter(cluster => !clusterIds.has(cluster.id))
    .map(cluster => cluster.label));
  const analyst = sanitiseAnalystState(state);
  const excludedLeads = computePivotLeads(excluded, { forRedaction: true }).leads;
  const droppedReviewKeys = new Set(excludedLeads.flatMap(lead => lead.handle
    ? [`linked_handle:${lead.handle.toLowerCase()}`, `bio_mention:${lead.handle.toLowerCase()}`] : [lead.key]));
  const touchesExcluded = review => review && review.sourcePinIds.some(id => excludedIds.has(id));
  for (const review of analyst.pivotLeadReviews) {
    if (touchesExcluded(review)) droppedReviewKeys.add(review.key);
  }
  for (const action of analyst.actions) {
    for (const review of [action.beforeReview, action.afterReview]) {
      if (touchesExcluded(review)) droppedReviewKeys.add(review.key);
    }
  }
  analyst.pivotLeadReviews = analyst.pivotLeadReviews.filter(review => !droppedReviewKeys.has(review.key));
  analyst.clusters = analyst.clusters.filter(cluster => clusterIds.has(cluster.id));
  for (const pinId of excludedIds) {
    delete analyst.ach.ratings[pinId];
    delete analyst.ach.diagnosticity[pinId];
  }
  analyst.ach.assumptions = analyst.ach.assumptions.map(item => ({
    ...item, basisPinIds: item.basisPinIds.filter(id => !excludedIds.has(id)),
  }));
  analyst.ach.sensitivity = analyst.ach.sensitivity.map(item => ({
    ...item, targetPinId: excludedIds.has(item.targetPinId) ? null : item.targetPinId,
  }));
  analyst.nextProbeTasks = analyst.nextProbeTasks.filter(task => !excludedSourceKeys.has(task.sourceKey));
  analyst.nextProbeDismissals = analyst.nextProbeDismissals.filter(item => !excludedSourceKeys.has(item.sourceKey));
  analyst.clusterSuggestionDismissals = analyst.clusterSuggestionDismissals.filter(item =>
    ![...excludedSourceKeys].some(sourceKey => item.key.includes(sourceKey)));
  analyst.actions = analyst.actions.filter(action => {
    if (action.targetPinId && excludedIds.has(action.targetPinId)) return false;
    if (action.targetLabel && excludedLabels.has(action.targetLabel)) return false;
    if (action.field === 'pivot_lead' && [action.prev?.key, action.next?.key]
      .some(key => droppedReviewKeys.has(key))) return false;
    if (['cluster_create', 'cluster_rename'].includes(action.type)
        && removedClusterLabels.has(action.targetLabel)) return false;
    if (action.field === 'cluster') {
      const ids = [action.prev?.id, action.next?.id].filter(Boolean);
      if (ids.some(id => !clusterIds.has(id))) return false;
    }
    if (action.field === 'next_probe'
        && [...excludedSourceKeys].some(sourceKey => [action.prev?.key, action.next?.key]
          .some(key => typeof key === 'string' && key.split('|').slice(1).join('|').split(',').includes(sourceKey)))) return false;
    if (action.type === 'ach_cleared' && action.before && typeof action.before === 'object') {
      for (const pinId of excludedIds) {
        delete action.before.ratings?.[pinId];
        delete action.before.diagnosticity?.[pinId];
      }
      action.before.assumptions = (action.before.assumptions || []).map(item => ({
        ...item, basisPinIds: (item.basisPinIds || []).filter(id => !excludedIds.has(id)),
      }));
      action.before.sensitivity = (action.before.sensitivity || []).map(item => ({
        ...item, targetPinId: excludedIds.has(item.targetPinId) ? null : item.targetPinId,
      }));
    }
    for (const snapshot of [action.before, action.after]) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      if (Array.isArray(snapshot.basisPinIds)) {
        snapshot.basisPinIds = snapshot.basisPinIds.filter(id => !excludedIds.has(id));
      }
      if (Object.prototype.hasOwnProperty.call(snapshot, 'targetPinId')
          && excludedIds.has(snapshot.targetPinId)) snapshot.targetPinId = null;
    }
    return true;
  });
  analyst.ach.ratings = Object.fromEntries(Object.entries(analyst.ach.ratings)
    .filter(([id]) => retainedIds.has(id)));
  analyst.ach.diagnosticity = Object.fromEntries(Object.entries(analyst.ach.diagnosticity)
    .filter(([id]) => retainedIds.has(id)));
  return {
    pins: retainedPins, captures: retainedCaptures, analyst,
    excludedCount: excluded.length,
  };
}

function loadAnalystState() {
  let raw = null;
  try {
    raw = localStorage.getItem(ANALYST_STORAGE_KEY);
    if (raw === null) {
      analystState = sanitiseAnalystState(null);
      analystBaselineRequirement = null;
      analystBaselineAch = emptyAchState();
      analystBaselineState = analystStateBaseline(analystState);
      analystCorruptRaw = null;
      return analystState;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || ![1, 2, 3].includes(parsed.analystVersion) ||
        !Array.isArray(parsed.actions)) throw new Error('Invalid analyst state');
    analystState = sanitiseAnalystState(parsed);
    analystBaselineRequirement = analystState.requirement;
    analystBaselineAch = sanitiseAchState(analystState.ach);
    analystBaselineState = analystStateBaseline(analystState);
    analystCorruptRaw = null;
  } catch (_) {
    if (raw !== null) {
      try {
        const backupKey = `${ANALYST_STORAGE_KEY}_backup`;
        if (localStorage.getItem(backupKey) === null) localStorage.setItem(backupKey, raw);
      } catch (_) {}
    }
    analystState = sanitiseAnalystState(null);
    analystBaselineRequirement = null;
    analystBaselineAch = emptyAchState();
    analystBaselineState = analystStateBaseline(analystState);
    analystCorruptRaw = raw;
    showCaseWarning('Saved analyst log could not be read and was preserved as a backup. Export your case bundle.');
  }
  return analystState;
}

function analystStateBaseline(state) {
  const clean = sanitiseAnalystState(state);
  return JSON.stringify({
    requirement: clean.requirement, ach: clean.ach,
    caseHandling: clean.caseHandling, caseHandlingNote: clean.caseHandlingNote,
    clusters: clean.clusters, nextProbeTasks: clean.nextProbeTasks,
    nextProbeDismissals: clean.nextProbeDismissals,
    clusterSuggestionDismissals: clean.clusterSuggestionDismissals,
    pivotLeadReviews: clean.pivotLeadReviews,
  });
}

function saveAnalystState() {
  try {
    if (!Array.isArray(analystState.actions) || analystState.actions.length > ANALYST_MAX_ACTIONS) {
      showCaseWarning('Analyst log is full in this browser — export your case bundle before adding more actions.');
      return false;
    }
    const localState = sanitiseAnalystState(analystState);
    if (!achWithinStructuralCaps(localState.ach)) {
      showCaseWarning('ACH worksheet is over its browser-storage limit.');
      return false;
    }
    const stored = localStorage.getItem(ANALYST_STORAGE_KEY);
    let remoteState = sanitiseAnalystState(null);
    if (stored !== null && stored !== analystCorruptRaw) {
      const parsed = JSON.parse(stored);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
          || ![1, 2, 3].includes(parsed.analystVersion) || !Array.isArray(parsed.actions)) {
        showCaseWarning('Saved analyst log could not be read. Export your case bundle before saving changes.');
        return false;
      }
      remoteState = sanitiseAnalystState(parsed);
    }
    const proposalBaseline = analystStateBaseline(localState);
    const remoteBaseline = analystStateBaseline(remoteState);
    const baseline = analystBaselineState || analystStateBaseline({
      analystVersion: 3, requirement: analystBaselineRequirement,
      ach: analystBaselineAch || emptyAchState(),
    });
    if (remoteBaseline !== baseline && remoteBaseline !== proposalBaseline) {
      showCaseWarning('This case was changed in another tab, including analyst markings. Reload to see the latest version before saving.');
      return false;
    }
    const actions = remoteState.actions.slice();
    const actionIds = new Set(actions.map(action => action.id));
    for (const action of localState.actions) {
      if (!actionIds.has(action.id)) {
        actions.push(action);
        actionIds.add(action.id);
      }
    }
    actions.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (actions.length > ANALYST_MAX_ACTIONS) {
      showCaseWarning('Analyst log is full in this browser — export your case bundle before adding more actions.');
      return false;
    }
    const merged = {
      ...localState, analystVersion: 3,
      actions,
    };
    const text = JSON.stringify(merged);
    if (new Blob([text]).size > ANALYST_MAX_STORAGE_BYTES) {
      showCaseWarning('Analyst log is full in this browser — export your case bundle before adding more actions.');
      return false;
    }
    localStorage.setItem(ANALYST_STORAGE_KEY, text);
    analystState = merged;
    analystBaselineRequirement = merged.requirement;
    analystBaselineAch = sanitiseAchState(merged.ach);
    analystBaselineState = analystStateBaseline(merged);
    analystCorruptRaw = null;
    return true;
  } catch (_) {
    showCaseWarning('Not saved in this browser — export your case bundle.');
    return false;
  }
}

function recordAnalystAction({ type, pin = null, reason = '', field = null, prev = null, next = null,
  reverts = null, targetPinId = null, targetLabel = '',
  hypothesisId = null, assumptionId = null, sensitivityId = null,
  before = null, after = null, unlinkedSensitivityIds = null, beforeOmitted = false,
  beforeReview = null, afterReview = null }, save = true) {
  const label = pin ? `${pin.displayName || pin.name || ''}${pin.username ? ` @${pin.username}` : ''}`.trim() : targetLabel;
  const action = sanitiseAnalystAction({
    id: localId('action'), at: new Date().toISOString(), type,
    targetPinId: pin ? ensurePinId(pin) : targetPinId, targetLabel: label,
    reason, field, prev, next, reverts, hypothesisId, assumptionId, sensitivityId,
    before, after, unlinkedSensitivityIds, beforeOmitted, beforeReview, afterReview,
  });
  if (!action) return null;
  analystState.actions.push(action);
  if (save && !saveAnalystState()) {
    analystState.actions.pop();
    return null;
  }
  if (save && typeof renderAnalystLog === 'function') renderAnalystLog();
  return action;
}

function setPinDisposition(pin, disposition, reason = '') {
  if (!pin || !ANALYST_DISPOSITIONS.includes(disposition)) return false;
  const previous = ANALYST_DISPOSITIONS.includes(pin.analystDisposition) ? pin.analystDisposition : 'unreviewed';
  if (previous === disposition) return false;
  const type = { confirmed: 'confirm', rejected: 'reject', excluded: 'exclude', unreviewed: 'include' }[disposition];
  const oldValue = pin.analystDisposition;
  pin.analystDisposition = disposition;
  if (!recordAnalystAction({ type, pin, reason, field: 'disposition', prev: previous, next: disposition })) {
    if (oldValue === undefined) delete pin.analystDisposition; else pin.analystDisposition = oldValue;
    return false;
  }
  pinStore.putPin(pin);
  return true;
}

function setPinGradeAxis(pin, axis, value) {
  if (!pin || !Object.prototype.hasOwnProperty.call(ANALYST_AXES, axis) ||
      (value !== null && !ANALYST_AXES[axis].includes(value))) return false;
  const previous = sanitiseAnalystGrade(pin.analystGrade);
  if ((previous ? previous[axis] : null) === value) return false;
  const grade = previous ? { ...previous } : Object.fromEntries(Object.keys(ANALYST_AXES).map(key => [key, null]));
  grade[axis] = value;
  grade.gradedAt = new Date().toISOString();
  const next = Object.keys(ANALYST_AXES).some(key => grade[key] !== null) ? grade : null;
  const oldValue = pin.analystGrade;
  pin.analystGrade = next;
  if (!recordAnalystAction({ type: 'grade', pin, field: 'grade', prev: previous, next })) {
    if (oldValue === undefined) delete pin.analystGrade; else pin.analystGrade = oldValue;
    return false;
  }
  pinStore.putPin(pin);
  return true;
}

function saveRequirement({ decision, deadline, stopCriteria }) {
  const previous = sanitiseAnalystRequirement(analystState.requirement);
  const next = sanitiseAnalystRequirement({ decision, deadline, stopCriteria, updatedAt: new Date().toISOString() });
  const comparable = value => value && [value.decision, value.deadline, value.stopCriteria];
  if (JSON.stringify(comparable(previous)) === JSON.stringify(comparable(next))) return false;
  analystState.requirement = next;
  if (!recordAnalystAction({ type: 'requirement', field: 'requirement', prev: previous, next })) {
    analystState.requirement = previous;
    return false;
  }
  return true;
}

function annotatePin(pin, text) {
  if (typeof text !== 'string') return null;
  const reason = stripControls(text, 1000).trim();
  return reason ? recordAnalystAction({ type: 'annotate', pin, reason }) : null;
}

function achRatingsSummary(ach, pinIds) {
  const state = sanitiseAchState(ach);
  const pinned = new Set((Array.isArray(pinIds) ? pinIds : []).map(id =>
    typeof id === 'string' ? stripControls(id, 128).trim() : '').filter(Boolean));
  return ACH_HYPOTHESES.map(hypothesis => {
    const counts = { inconsistent: 0, stronglyInconsistent: 0, consistent: 0,
      unrated: 0, neutralOrNotApplicable: 0 };
    for (const pinId of pinned) {
      const rating = state.ratings[pinId]?.[hypothesis.id] || null;
      if (rating === 'inconsistent') counts.inconsistent++;
      else if (rating === 'strongly_inconsistent') counts.stronglyInconsistent++;
      else if (rating === 'consistent' || rating === 'strongly_consistent') counts.consistent++;
      else if (rating === 'neutral' || rating === 'not_applicable') counts.neutralOrNotApplicable++;
      else counts.unrated++;
    }
    return { hypothesisId: hypothesis.id, label: hypothesis.label, counts };
  });
}

function remapAchReferences(ach, pinIdMap) {
  const out = sanitiseAchState(ach);
  const mapId = id => pinIdMap.get(id) || null;
  const ratings = {};
  for (const [pinId, cells] of Object.entries(out.ratings)) {
    const mapped = mapId(pinId);
    if (mapped) ratings[mapped] = cells;
  }
  out.ratings = ratings;
  const diagnosticity = {};
  for (const [pinId, value] of Object.entries(out.diagnosticity)) {
    const mapped = mapId(pinId);
    if (mapped) diagnosticity[mapped] = value;
  }
  out.diagnosticity = diagnosticity;
  out.assumptions = out.assumptions.map(item => ({
    ...item,
    basisPinIds: item.basisPinIds.map(mapId).filter(Boolean),
  }));
  out.sensitivity = out.sensitivity.map(item => ({
    ...item,
    targetPinId: item.targetPinId ? mapId(item.targetPinId) : null,
  }));
  return out;
}

function mergeAchStates(localValue, importedValue) {
  const local = sanitiseAchState(localValue);
  const imported = sanitiseAchState(importedValue);
  const conflicts = { ratings: 0, diagnosticity: 0, hypothesisNotes: 0 };
  for (const [pinId, cells] of Object.entries(imported.ratings)) {
    local.ratings[pinId] = local.ratings[pinId] || {};
    for (const [hypothesisId, rating] of Object.entries(cells)) {
      if (!Object.prototype.hasOwnProperty.call(local.ratings[pinId], hypothesisId)) {
        local.ratings[pinId][hypothesisId] = rating;
      } else if (local.ratings[pinId][hypothesisId] !== rating) {
        conflicts.ratings++;
      }
    }
    if (!Object.keys(local.ratings[pinId]).length) delete local.ratings[pinId];
  }
  for (const [pinId, value] of Object.entries(imported.diagnosticity)) {
    if (!Object.prototype.hasOwnProperty.call(local.diagnosticity, pinId)) local.diagnosticity[pinId] = value;
    else if (local.diagnosticity[pinId] !== value) conflicts.diagnosticity++;
  }
  for (const [hypothesisId, note] of Object.entries(imported.hypothesisNotes)) {
    if (!local.hypothesisNotes[hypothesisId]) local.hypothesisNotes[hypothesisId] = note;
    else if (local.hypothesisNotes[hypothesisId] !== note) conflicts.hypothesisNotes++;
  }
  const normaliseAssumption = item => JSON.stringify([item.text.trim(), item.status,
    item.basisPinIds.join('|'), item.note.trim()]);
  const assumptionIds = new Set(local.assumptions.map(item => item.id));
  const assumptionDuplicates = new Set(local.assumptions.map(normaliseAssumption));
  const assumptionIdMap = new Map();
  for (const localItem of local.assumptions) assumptionIdMap.set(localItem.id, localItem.id);
  for (const item of imported.assumptions) {
    const normalised = normaliseAssumption(item);
    const duplicate = local.assumptions.find(localItem => normaliseAssumption(localItem) === normalised);
    if (duplicate) {
      assumptionIdMap.set(item.id, duplicate.id);
      continue;
    }
    let id = item.id;
    if (assumptionIds.has(id)) id = stripControls(localId('assumption'), 128);
    assumptionIdMap.set(item.id, id);
    local.assumptions.push({ ...item, id });
    assumptionIds.add(id);
    assumptionDuplicates.add(normalised);
  }
  const sensitivityDuplicates = new Set(local.sensitivity.map(item =>
    JSON.stringify([item.text.trim(), item.targetPinId, item.assumptionId,
      item.affectedHypothesisIds.join('|'), item.outcome, item.note.trim()])));
  const sensitivityIds = new Set(local.sensitivity.map(item => item.id));
  const sensitivityIdMap = new Map();
  for (const localItem of local.sensitivity) sensitivityIdMap.set(localItem.id, localItem.id);
  for (const item of imported.sensitivity) {
    const mappedAssumptionId = item.assumptionId ? (assumptionIdMap.get(item.assumptionId) || null) : null;
    const mappedItem = { ...item, assumptionId: mappedAssumptionId };
    const normalised = JSON.stringify([mappedItem.text.trim(), mappedItem.targetPinId, mappedItem.assumptionId,
      item.affectedHypothesisIds.join('|'), item.outcome, item.note.trim()]);
    if (sensitivityDuplicates.has(normalised)) {
      const duplicate = local.sensitivity.find(localItem =>
        JSON.stringify([localItem.text.trim(), localItem.targetPinId, localItem.assumptionId,
          localItem.affectedHypothesisIds.join('|'), localItem.outcome, localItem.note.trim()]) === normalised);
      if (duplicate) sensitivityIdMap.set(mappedItem.id, duplicate.id);
      continue;
    }
    let id = mappedItem.id;
    if (sensitivityIds.has(id)) id = stripControls(localId('sensitivity'), 128);
    sensitivityIdMap.set(mappedItem.id, id);
    local.sensitivity.push({ ...mappedItem, id });
    sensitivityIds.add(id);
    sensitivityDuplicates.add(normalised);
  }
  return {
    ach: local,
    conflicts,
    assumptionIdMap,
    sensitivityIdMap,
  };
}

function achWithinStructuralCaps(ach) {
  const value = ach && typeof ach === 'object' ? ach : emptyAchState();
  let ratedPins = 0;
  let ratingCells = 0;
  for (const cells of Object.values(value.ratings || {})) {
    if (cells && typeof cells === 'object' && !Array.isArray(cells)
        && Object.keys(cells).length) {
      ratedPins++;
      ratingCells += Object.keys(cells).length;
    }
  }
  const unionPinIds = new Set([
    ...Object.keys(value.ratings || {}),
    ...Object.keys(value.diagnosticity || {}),
  ]);
  return ratedPins <= 200 && ratingCells <= 1200
    && unionPinIds.size <= 200
    && Object.keys(value.hypothesisNotes || {}).length <= 6
    && (value.assumptions || []).length <= 50
    && (value.sensitivity || []).length <= 50;
}

function setAchRating(pinId, hypothesisId, ratingOrNull) {
  const id = typeof pinId === 'string' && pinId.length <= 128
    ? stripControls(pinId, 128).trim() : '';
  if (!id || !ACH_HYPOTHESES.some(h => h.id === hypothesisId)) return false;
  const rating = ratingOrNull === null ? null : sanitiseAchRating(ratingOrNull);
  if (ratingOrNull !== null && !rating) return false;
  const before = sanitiseAchRating(analystState.ach?.ratings?.[id]?.[hypothesisId]) || null;
  if (before === rating) return false;
  const next = sanitiseAchState(analystState.ach);
  next.ratings = sanitiseAchRatings(next.ratings);
  if (rating) {
    const unionSize = new Set([...Object.keys(next.ratings || {}),
      ...Object.keys(next.diagnosticity || {})]).size;
    if (!Object.prototype.hasOwnProperty.call(next.ratings, id)
        && !Object.prototype.hasOwnProperty.call(next.diagnosticity, id)
        && unionSize >= 200) {
      showCaseWarning('ACH worksheet has reached the 200-pin worksheet limit.');
      return false;
    }
    if (next.ratings[id] && !next.ratings[id][hypothesisId]
        && Object.values(next.ratings).reduce((sum, cells) => sum + Object.keys(cells).length, 0) >= 1200) {
      showCaseWarning('ACH worksheet has reached the 1,200-rating limit.');
      return false;
    }
    if (!next.ratings[id]) next.ratings[id] = {};
    next.ratings[id][hypothesisId] = rating;
  } else if (next.ratings[id]) {
    delete next.ratings[id][hypothesisId];
    if (!Object.keys(next.ratings[id]).length) delete next.ratings[id];
  }
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_rating_set', pin: pinnedItems.find(item => item.localId === id) || null, targetPinId: id,
    hypothesisId, before, after: rating, field: null })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function setAchDiagnosticity(pinId, valueOrNull) {
  const id = typeof pinId === 'string' && pinId.length <= 128
    ? stripControls(pinId, 128).trim() : '';
  if (!id) return false;
  const value = valueOrNull === null ? null : sanitiseAchDiagnosticity(valueOrNull);
  if (valueOrNull !== null && !value) return false;
  const before = sanitiseAchDiagnosticity(analystState.ach?.diagnosticity?.[id]) || null;
  if (before === value) return false;
  const next = sanitiseAchState(analystState.ach);
  if (value && !Object.prototype.hasOwnProperty.call(next.diagnosticity, id)) {
    const unionSize = new Set([...Object.keys(next.ratings || {}),
      ...Object.keys(next.diagnosticity || {})]).size;
    if (unionSize >= 200 && !Object.prototype.hasOwnProperty.call(next.ratings, id)) {
      showCaseWarning('ACH worksheet has reached the 200-pin worksheet limit.');
      return false;
    }
  }
  if (value) next.diagnosticity[id] = value;
  else delete next.diagnosticity[id];
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_diagnosticity_set', pin: pinnedItems.find(item => item.localId === id) || null, targetPinId: id,
    before, after: value })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function setAchHypothesisNote(hypothesisId, text) {
  if (!ACH_HYPOTHESES.some(h => h.id === hypothesisId) || typeof text !== 'string'
      || text.trim().length > 2000) return false;
  const after = stripControls(text, 2000).trim();
  const before = analystState.ach?.hypothesisNotes?.[hypothesisId] || '';
  if (before === after) return false;
  const next = sanitiseAchState(analystState.ach);
  if (after) next.hypothesisNotes[hypothesisId] = after;
  else delete next.hypothesisNotes[hypothesisId];
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_hypothesis_note_set', hypothesisId,
    before, after })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function addAchAssumption({ text, basisPinIds = [], status = 'untested', note = '' } = {}) {
  if (analystState.ach.assumptions.length >= 50) {
    showCaseWarning('ACH assumptions are full in this browser.');
    return null;
  }
  if (typeof text !== 'string' || text.trim().length > 1000
      || typeof note !== 'string' || note.trim().length > 1000
      || !Array.isArray(basisPinIds) || basisPinIds.length > 20
      || basisPinIds.some(id => typeof id !== 'string' || id.length > 128)
      || !ACH_ASSUMPTION_STATUSES.includes(status)) return null;
  const entry = sanitiseAchAssumption({
    id: stripControls(localId('assumption'), 128),
    text, basisPinIds, status, note,
  });
  if (!entry) return null;
  const next = sanitiseAchState(analystState.ach);
  if (next.assumptions.some(item => item.id === entry.id)) entry.id = stripControls(localId('assumption'), 128);
  next.assumptions.push(entry);
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_assumption_added', assumptionId: entry.id, after: entry })) {
    analystState.ach = old;
    return null;
  }
  return entry;
}

function updateAchAssumption(id, patch = {}) {
  const entryId = typeof id === 'string' ? stripControls(id, 128).trim() : '';
  const next = sanitiseAchState(analystState.ach);
  const index = next.assumptions.findIndex(item => item.id === entryId);
  if (index < 0) return false;
  const before = next.assumptions[index];
  const allowed = {};
  for (const key of ['text', 'basisPinIds', 'status', 'note']) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) allowed[key] = patch[key];
  }
  if ((Object.prototype.hasOwnProperty.call(allowed, 'text') && (typeof allowed.text !== 'string' || allowed.text.trim().length > 1000))
      || (Object.prototype.hasOwnProperty.call(allowed, 'note') && (typeof allowed.note !== 'string' || allowed.note.trim().length > 1000))
      || (Object.prototype.hasOwnProperty.call(allowed, 'basisPinIds') && (!Array.isArray(allowed.basisPinIds)
        || allowed.basisPinIds.length > 20 || allowed.basisPinIds.some(id => typeof id !== 'string' || id.length > 128)))
      || (Object.prototype.hasOwnProperty.call(allowed, 'status') && !ACH_ASSUMPTION_STATUSES.includes(allowed.status))) return false;
  const after = sanitiseAchAssumption({ ...before, ...allowed });
  if (!after || JSON.stringify(before) === JSON.stringify(after)) return false;
  next.assumptions[index] = after;
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_assumption_updated', assumptionId: entryId,
    before, after })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function removeAchAssumption(id) {
  const entryId = typeof id === 'string' ? stripControls(id, 128).trim() : '';
  const next = sanitiseAchState(analystState.ach);
  const before = next.assumptions.find(item => item.id === entryId);
  if (!before) return false;
  const unlinkedSensitivityIds = [];
  next.assumptions = next.assumptions.filter(item => item.id !== entryId);
  for (const sensitivity of next.sensitivity) {
    if (sensitivity.assumptionId === entryId) {
      sensitivity.assumptionId = null;
      unlinkedSensitivityIds.push(sensitivity.id);
    }
  }
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_assumption_removed', assumptionId: entryId,
    before, unlinkedSensitivityIds })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function addAchSensitivity({ text, targetPinId = null, assumptionId = null,
  affectedHypothesisIds = [], outcome = 'unsure', note = '' } = {}) {
  if (analystState.ach.sensitivity.length >= 50) {
    showCaseWarning('ACH sensitivity entries are full in this browser.');
    return null;
  }
  if (typeof text !== 'string' || text.trim().length > 1000
      || typeof note !== 'string' || note.trim().length > 1000
      || (targetPinId !== null && (typeof targetPinId !== 'string' || targetPinId.length > 128))
      || (assumptionId !== null && (typeof assumptionId !== 'string' || assumptionId.length > 128))
      || !Array.isArray(affectedHypothesisIds) || affectedHypothesisIds.length > 6
      || affectedHypothesisIds.some(id => !ACH_HYPOTHESES.some(h => h.id === id))
      || !ACH_SENSITIVITY_OUTCOMES.includes(outcome)) return null;
  const entry = sanitiseAchSensitivity({
    id: stripControls(localId('sensitivity'), 128),
    text, targetPinId, assumptionId, affectedHypothesisIds, outcome, note,
  });
  if (!entry) return null;
  const next = sanitiseAchState(analystState.ach);
  next.sensitivity.push(entry);
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_sensitivity_added', sensitivityId: entry.id, after: entry })) {
    analystState.ach = old;
    return null;
  }
  return entry;
}

function updateAchSensitivity(id, patch = {}) {
  const entryId = typeof id === 'string' ? stripControls(id, 128).trim() : '';
  const next = sanitiseAchState(analystState.ach);
  const index = next.sensitivity.findIndex(item => item.id === entryId);
  if (index < 0) return false;
  const before = next.sensitivity[index];
  const allowed = {};
  for (const key of ['text', 'targetPinId', 'assumptionId', 'affectedHypothesisIds', 'outcome', 'note']) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) allowed[key] = patch[key];
  }
  if ((Object.prototype.hasOwnProperty.call(allowed, 'text') && (typeof allowed.text !== 'string' || allowed.text.trim().length > 1000))
      || (Object.prototype.hasOwnProperty.call(allowed, 'note') && (typeof allowed.note !== 'string' || allowed.note.trim().length > 1000))
      || (Object.prototype.hasOwnProperty.call(allowed, 'targetPinId') && allowed.targetPinId !== null
        && (typeof allowed.targetPinId !== 'string' || allowed.targetPinId.length > 128))
      || (Object.prototype.hasOwnProperty.call(allowed, 'assumptionId') && allowed.assumptionId !== null
        && (typeof allowed.assumptionId !== 'string' || allowed.assumptionId.length > 128))
      || (Object.prototype.hasOwnProperty.call(allowed, 'affectedHypothesisIds')
        && (!Array.isArray(allowed.affectedHypothesisIds) || allowed.affectedHypothesisIds.length > 6
          || allowed.affectedHypothesisIds.some(h => !ACH_HYPOTHESES.some(x => x.id === h))))
      || (Object.prototype.hasOwnProperty.call(allowed, 'outcome') && !ACH_SENSITIVITY_OUTCOMES.includes(allowed.outcome))) return false;
  const after = sanitiseAchSensitivity({ ...before, ...allowed });
  if (!after || JSON.stringify(before) === JSON.stringify(after)) return false;
  next.sensitivity[index] = after;
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_sensitivity_updated', sensitivityId: entryId,
    before, after })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function removeAchSensitivity(id) {
  const entryId = typeof id === 'string' ? stripControls(id, 128).trim() : '';
  const next = sanitiseAchState(analystState.ach);
  const before = next.sensitivity.find(item => item.id === entryId);
  if (!before) return false;
  next.sensitivity = next.sensitivity.filter(item => item.id !== entryId);
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_sensitivity_removed', sensitivityId: entryId, before })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function clearAchWorksheet() {
  const before = sanitiseAchState(analystState.ach);
  if (!Object.keys(before.ratings).length && !Object.keys(before.diagnosticity).length
      && !Object.keys(before.hypothesisNotes).length && !before.assumptions.length
      && !before.sensitivity.length) return false;
  analystState.ach = emptyAchState();
  if (analystState.actions.length >= ANALYST_MAX_ACTIONS) {
    const saved = saveAnalystState();
    if (!saved) {
      analystState.ach = before;
      showCaseWarning('ACH worksheet could not be cleared because the save was refused. Reload or export the case bundle.');
      return false;
    } else {
      analystBaselineAch = emptyAchState();
      analystBaselineState = analystStateBaseline(analystState);
      showCaseWarning('ACH worksheet cleared, but the clear could not be added to the full analyst log. Export a case bundle to keep the audit trail.');
      return true;
    }
  }
  let action = recordAnalystAction({ type: 'ach_cleared', before,
    beforeOmitted: false });
  if (!action) {
    // Try the size-safe omitted-before audit entry.
    analystState.ach = emptyAchState();
    action = recordAnalystAction({ type: 'ach_cleared', before: null,
      beforeOmitted: true });
  }
  if (!action) {
    // Cross-tab/storage refusal must not leave unsaved worksheet changes.
    analystState.ach = before;
  }
  return Boolean(action);
}

function achFieldKey(action) {
  if (!action || !action.type) return null;
  if (action.type === 'ach_rating_set') return `rating:${action.targetPinId || ''}:${action.hypothesisId || ''}`;
  if (action.type === 'ach_diagnosticity_set') return `diagnosticity:${action.targetPinId || ''}`;
  if (action.type === 'ach_hypothesis_note_set') return `hypothesis-note:${action.hypothesisId || ''}`;
  if (action.type.startsWith('ach_assumption_')) return `assumption:${action.assumptionId || ''}`;
  if (action.type.startsWith('ach_sensitivity_')) return `sensitivity:${action.sensitivityId || ''}`;
  if (action.type === 'ach_cleared') return 'ach:clear';
  return action.achFieldKey || null;
}

function achActionCurrentMatchesAfter(action) {
  const ach = sanitiseAchState(analystState.ach);
  if (action.type === 'ach_rating_set') {
    return (ach.ratings[action.targetPinId]?.[action.hypothesisId] || null) === (action.after || null);
  }
  if (action.type === 'ach_diagnosticity_set') {
    return (ach.diagnosticity[action.targetPinId] || null) === (action.after || null);
  }
  if (action.type === 'ach_hypothesis_note_set') {
    return (ach.hypothesisNotes[action.hypothesisId] || '') === (action.after || '');
  }
  if (action.type === 'ach_assumption_added') {
    return ach.assumptions.some(item => item.id === action.assumptionId
      && JSON.stringify(item) === JSON.stringify(action.after));
  }
  if (action.type === 'ach_assumption_updated') {
    return ach.assumptions.some(item => item.id === action.assumptionId
      && JSON.stringify(item) === JSON.stringify(action.after));
  }
  if (action.type === 'ach_assumption_removed') {
    if (ach.assumptions.some(item => item.id === action.assumptionId)) return false;
    for (const sensitivityId of action.unlinkedSensitivityIds || []) {
      const sensitivity = ach.sensitivity.find(item => item.id === sensitivityId);
      if (!sensitivity || sensitivity.assumptionId !== null) return false;
    }
    return true;
  }
  if (action.type === 'ach_sensitivity_added') {
    return ach.sensitivity.some(item => item.id === action.sensitivityId
      && JSON.stringify(item) === JSON.stringify(action.after));
  }
  if (action.type === 'ach_sensitivity_updated') {
    return ach.sensitivity.some(item => item.id === action.sensitivityId
      && JSON.stringify(item) === JSON.stringify(action.after));
  }
  if (action.type === 'ach_sensitivity_removed') return !ach.sensitivity.some(item => item.id === action.sensitivityId);
  if (action.type === 'ach_cleared') return JSON.stringify(ach) === JSON.stringify(emptyAchState());
  return false;
}

function canRevertAnalystAction(actionId) {
  const actions = analystState.actions;
  const index = actions.findIndex(action => action.id === actionId);
  const entry = actions[index];
  const achType = entry && entry.type && entry.type.startsWith('ach_');
  if (achType) {
    if (entry.type === 'ach_cleared' && (entry.beforeOmitted || entry.before === null)) return false;
    const key = achFieldKey(entry);
    if (!key) return false;
    for (let i = index + 1; i < actions.length; i++) {
      const later = actions[i];
      if (later.type === 'ach_cleared' && later.reverts !== entry.id
          && entry.type !== 'ach_cleared') return false;
      if (entry.type === 'ach_cleared' && later.type
          && later.type.startsWith('ach_') && !later.reverts) return false;
      if (!later.reverts && achFieldKey(later) === key) return false;
      if (later.reverts === actionId) return false;
      if (entry.type === 'ach_assumption_removed'
          && later.type && later.type.startsWith('ach_sensitivity_')
          && (entry.unlinkedSensitivityIds || []).includes(later.sensitivityId)) return false;
    }
    if (!achActionCurrentMatchesAfter(entry)) return false;
    return true;
  }
  if (!entry || !entry.field || actions.slice(index + 1).some(action =>
    action.reverts === actionId || analystActionFieldKey(action) === analystActionFieldKey(entry))) return false;
  if (entry.field === 'requirement') {
    return JSON.stringify(sanitiseAnalystRequirement(analystState.requirement))
      === JSON.stringify(sanitiseAnalystRequirement(entry.next));
  }
  if (entry.field === 'case_handling') {
    return JSON.stringify(sanitiseHandlingPair(analystState.caseHandling
      ? { code: analystState.caseHandling, note: analystState.caseHandlingNote } : null))
      === JSON.stringify(sanitiseHandlingPair(entry.next));
  }
  if (entry.field === 'pivot_lead') {
    const key = entry.next?.key || entry.prev?.key;
    const record = analystState.pivotLeadReviews.find(item => item.key === key);
    return (record?.state || null) === (entry.next?.state || null);
  }
  if (entry.field === 'next_probe') {
    const key = entry.next?.key || entry.prev?.key;
    if (entry.type.startsWith('cluster_suggestion_')) {
      const record = analystState.clusterSuggestionDismissals.find(item => item.key === key);
      return entry.next?.state === 'dismissed' ? Boolean(record && record.restoredAt === null)
        : entry.next?.state === 'restored' ? Boolean(record && record.restoredAt !== null)
          : !record;
    }
    if (['next_probe_dismiss', 'next_probe_restore'].includes(entry.type)) {
      const record = analystState.nextProbeDismissals.find(item => item.key === key);
      return entry.next?.state === 'dismissed' ? Boolean(record && record.restoredAt === null)
        : Boolean(record && record.restoredAt !== null);
    }
    const task = analystState.nextProbeTasks.filter(item => item.key === key)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (entry.next?.state === null) return !task;
    return Boolean(task && (entry.next?.state === 'done' ? task.doneAt : !task.doneAt));
  }
  const pin = pinnedItems.find(item => item.localId === entry.targetPinId);
  if (!pin) return true;
  const current = entry.field === 'grade' ? sanitiseAnalystGrade(pin.analystGrade)
    : entry.field === 'disposition'
      ? (ANALYST_DISPOSITIONS.includes(pin.analystDisposition) ? pin.analystDisposition : 'unreviewed')
      : entry.field === 'cluster' ? sanitiseAnalystClusterRef(pin.analystCluster)
        : sanitiseHandlingPair(pin.analystHandling ? { code: pin.analystHandling, note: pin.analystHandlingNote } : null);
  const expected = entry.field === 'grade' ? sanitiseAnalystGrade(entry.next)
    : entry.field === 'disposition' ? entry.next
      : entry.field === 'cluster' ? sanitiseAnalystClusterRef(entry.next) : sanitiseHandlingPair(entry.next);
  return JSON.stringify(current) === JSON.stringify(expected);
}

function analystActionFieldKey(action) {
  if (!action?.field) return '';
  const target = action.field === 'requirement' || action.field === 'case_handling'
    ? 'case' : ['next_probe', 'pivot_lead'].includes(action.field)
      ? (action.prev?.key || action.next?.key || '') : (action.targetPinId || '');
  return `${action.field}|${target}`;
}

function revertAnalystAction(actionId, reason = '') {
  const actions = analystState.actions;
  const index = actions.findIndex(action => action.id === actionId);
  const entry = actions[index];
  if (!canRevertAnalystAction(actionId)) {
    showCaseWarning('Only the latest unreverted change to this field can be reverted.');
    return false;
  }
  if (entry.type && entry.type.startsWith('ach_')) {
    const oldAch = sanitiseAchState(analystState.ach);
    const inverse = JSON.parse(JSON.stringify(oldAch));
    if (entry.type === 'ach_rating_set') {
      if (entry.before === null) {
        delete inverse.ratings[entry.targetPinId]?.[entry.hypothesisId];
        if (inverse.ratings[entry.targetPinId] && !Object.keys(inverse.ratings[entry.targetPinId]).length) delete inverse.ratings[entry.targetPinId];
      } else {
        inverse.ratings[entry.targetPinId] = inverse.ratings[entry.targetPinId] || {};
        inverse.ratings[entry.targetPinId][entry.hypothesisId] = entry.before;
      }
    } else if (entry.type === 'ach_diagnosticity_set') {
      if (entry.before === null) delete inverse.diagnosticity[entry.targetPinId];
      else inverse.diagnosticity[entry.targetPinId] = entry.before;
    } else if (entry.type === 'ach_hypothesis_note_set') {
      if (entry.before) inverse.hypothesisNotes[entry.hypothesisId] = entry.before;
      else delete inverse.hypothesisNotes[entry.hypothesisId];
    } else if (entry.type === 'ach_assumption_added') {
      inverse.assumptions = inverse.assumptions.filter(item => item.id !== entry.assumptionId);
    } else if (entry.type === 'ach_assumption_updated') {
      const index = inverse.assumptions.findIndex(item => item.id === entry.assumptionId);
      if (index >= 0) inverse.assumptions[index] = sanitiseAchAssumption(entry.before);
    } else if (entry.type === 'ach_assumption_removed') {
      inverse.assumptions.push(sanitiseAchAssumption(entry.before));
      for (const sensitivityId of entry.unlinkedSensitivityIds || []) {
        const sensitivity = inverse.sensitivity.find(item => item.id === sensitivityId);
        if (sensitivity) sensitivity.assumptionId = entry.assumptionId;
      }
    } else if (entry.type === 'ach_sensitivity_added') {
      inverse.sensitivity = inverse.sensitivity.filter(item => item.id !== entry.sensitivityId);
    } else if (entry.type === 'ach_sensitivity_updated') {
      const index = inverse.sensitivity.findIndex(item => item.id === entry.sensitivityId);
      if (index >= 0) inverse.sensitivity[index] = sanitiseAchSensitivity(entry.before);
    } else if (entry.type === 'ach_sensitivity_removed') {
      inverse.sensitivity.push(sanitiseAchSensitivity(entry.before));
    } else if (entry.type === 'ach_cleared') {
      if (!entry.beforeOmitted) analystState.ach = sanitiseAchState(entry.before);
    }
    if (entry.type !== 'ach_cleared') analystState.ach = sanitiseAchState(inverse);
    const action = recordAnalystAction({ type: 'revert', reason,
      reverts: entry.id, field: null, targetPinId: entry.targetPinId || null,
      targetLabel: entry.targetLabel || '' });
    if (!action) {
      analystState.ach = oldAch;
      return false;
    }
    return true;
  }
  if (entry.field === 'pivot_lead') {
    const key = entry.next?.key || entry.prev?.key;
    const old = analystState.pivotLeadReviews.slice();
    const current = old.find(item => item.key === key) || null;
    const previous = entry.beforeReview;
    if (entry.prev?.state && (!previous || previous.key !== key || previous.state !== entry.prev.state)) return false;
    analystState.pivotLeadReviews = old.filter(item => item.key !== key);
    if (previous) analystState.pivotLeadReviews.push(previous);
    if (!recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel, reason,
      field: 'pivot_lead', prev: { key, state: current?.state || null },
      next: { key, state: previous?.state || null }, beforeReview: current,
      afterReview: previous, reverts: entry.id })) {
      analystState.pivotLeadReviews = old;
      return false;
    }
    return true;
  }
  if (entry.field === 'next_probe') {
    const key = entry.next?.key || entry.prev?.key;
    const previousState = entry.next?.state || null;
    let restored = false;
    if (entry.type.startsWith('cluster_suggestion_')) {
      const dismissal = analystState.clusterSuggestionDismissals.find(item => item.key === key);
      if (!dismissal) return false;
      const old = dismissal.restoredAt;
      dismissal.restoredAt = entry.prev?.state === 'dismissed' ? null : new Date().toISOString();
      restored = recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel,
        reason, field: 'next_probe', prev: { key, state: previousState },
        next: entry.prev, reverts: entry.id });
      if (!restored) dismissal.restoredAt = old;
    } else if (previousState === 'tasked' || previousState === 'done') {
      const task = analystState.nextProbeTasks.filter(item => item.key === key)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      if (task) {
        const old = { ...task };
        if (entry.prev?.state === null) analystState.nextProbeTasks =
          analystState.nextProbeTasks.filter(item => item.id !== task.id);
        else {
          task.doneAt = entry.prev.state === 'done' ? new Date().toISOString() : null;
          task.updatedAt = new Date().toISOString();
        }
        restored = recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel,
          reason, field: 'next_probe', prev: { key, state: previousState },
          next: entry.prev, reverts: entry.id });
        if (!restored) {
          if (entry.prev?.state === null) analystState.nextProbeTasks.push(old);
          else Object.assign(task, old);
        }
      }
    } else {
      const dismissal = analystState.nextProbeDismissals.find(item => item.key === key);
      if (dismissal) {
        const old = dismissal.restoredAt;
        dismissal.restoredAt = entry.prev?.state === 'dismissed' ? null : new Date().toISOString();
        restored = recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel,
          reason, field: 'next_probe', prev: { key, state: previousState },
          next: entry.prev, reverts: entry.id });
        if (!restored) dismissal.restoredAt = old;
      }
    }
    return restored;
  }
  if (entry.field === 'case_handling') {
    const current = sanitiseHandlingPair(analystState.caseHandling
      ? { code: analystState.caseHandling, note: analystState.caseHandlingNote } : null);
    analystState.caseHandling = entry.prev?.code || null;
    analystState.caseHandlingNote = entry.prev?.note || '';
    if (!recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel, reason,
      field: 'case_handling', prev: current, next: entry.prev, reverts: entry.id })) {
      analystState.caseHandling = current?.code || null;
      analystState.caseHandlingNote = current?.note || '';
      return false;
    }
    return true;
  }
  const pin = entry.field === 'requirement' ? null : pinnedItems.find(item => item.localId === entry.targetPinId);
  const property = ({ grade: 'analystGrade', disposition: 'analystDisposition',
    cluster: 'analystCluster', handling: 'analystHandling' })[entry.field];
  const oldValue = pin ? pin[property] : undefined;
  const current = entry.field === 'requirement' ? sanitiseAnalystRequirement(analystState.requirement)
    : pin ? entry.field === 'grade' ? sanitiseAnalystGrade(pin[property])
      : entry.field === 'disposition' ? (ANALYST_DISPOSITIONS.includes(pin[property]) ? pin[property] : 'unreviewed')
        : entry.field === 'cluster' ? sanitiseAnalystClusterRef(pin[property])
          : sanitiseHandlingPair(pin[property] ? { code: pin[property], note: pin.analystHandlingNote } : null)
      : entry.next;
  const previous = entry.field === 'handling' ? sanitiseHandlingPair(entry.prev) : entry.prev;
  if (entry.field === 'requirement') analystState.requirement = entry.prev;
  else if (pin && entry.field === 'handling') {
    pin.analystHandling = previous?.code || null;
    pin.analystHandlingNote = previous?.note || '';
  } else if (pin) pin[property] = previous;
  const action = recordAnalystAction({ type: 'revert', pin, reason, field: entry.field,
    prev: current, next: previous, reverts: entry.id,
    targetPinId: entry.targetPinId, targetLabel: entry.targetLabel });
  if (!action) {
    if (entry.field === 'requirement') analystState.requirement = current;
    else if (pin) {
      if (oldValue === undefined) delete pin[property]; else pin[property] = oldValue;
      if (entry.field === 'handling') pin.analystHandlingNote = current?.note || '';
    }
    return false;
  }
  if (pin) pinStore.putPin(pin);
  return true;
}

function taskNextProbe(candidate, reason = '') {
  const username = normaliseProbeUsername((typeof lastScannedTarget !== 'undefined' && lastScannedTarget)
    || ($('usernameInput') || {}).value || '');
  const sourceKey = analystSourceKey(candidate);
  if (!candidate || !username || !sourceKey || !['unknown', 'blocked', 'manual'].includes(candidate.status)) return false;
  const key = nextProbeKey(username, sourceKey);
  if (analystState.nextProbeTasks.some(task => task.key === key && !task.doneAt)) return false;
  if (analystState.nextProbeTasks.length >= NEXT_PROBE_TASK_LIMIT) {
    showCaseWarning('Manual-check task limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const now = new Date().toISOString();
  const item = {
    id: localId('task'), key, sourceKey, username,
    label: `${stripControls(candidate.name || 'Source', 200).trim()} @${username}`.slice(0, 300),
    category: stripControls(candidate.category || '', 100).trim(),
    status: stripControls(candidate.status, 50).trim(),
    url: typeof candidate.url === 'string' && safeUrl(candidate.url) !== '#' ? safeUrl(candidate.url) : '',
    reason: stripControls(reason, 1000).trim(), createdAt: now, doneAt: null, updatedAt: now,
  };
  analystState.nextProbeTasks.push(item);
  if (!recordAnalystAction({ type: 'next_probe_task', targetLabel: item.label,
    reason: item.reason, field: 'next_probe', prev: { key, state: null }, next: { key, state: 'tasked' } })) {
    analystState.nextProbeTasks.pop();
    return false;
  }
  return true;
}

function setPivotLeadReview(lead, state, reason = '') {
  if (!lead || !['vetted', 'rejected', null].includes(state)) return false;
  const key = lead.key;
  const identity = sanitisePivotLeadReviews([{
    key, kind: lead.kind, label: lead.handle ? `@${lead.handle}` : lead.domain,
    state: 'vetted', reason: '', sourcePinIds: [], reviewedAt: new Date().toISOString(),
  }])[0];
  if (!identity) return false;
  const old = analystState.pivotLeadReviews.find(item => item.key === key) || null;
  if (!state && !old) return false;
  const record = state ? sanitisePivotLeadReviews([{
    key, kind: lead.kind, label: lead.handle ? `@${lead.handle}` : lead.domain,
    state, reason, sourcePinIds: [...new Set((lead.sources || []).map(source => source.pinId))],
    reviewedAt: new Date().toISOString(),
  }])[0] : null;
  if (state && !record) return false;
  if (!old && analystState.pivotLeadReviews.length >= PIVOT_LEAD_REVIEW_LIMIT) {
    showCaseWarning('Pivot lead review limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const previous = analystState.pivotLeadReviews.slice();
  analystState.pivotLeadReviews = previous.filter(item => item.key !== key);
  if (record) analystState.pivotLeadReviews.push(record);
  if (!recordAnalystAction({ type: state ? `pivot_lead_${state}` : 'pivot_lead_review_cleared',
    targetLabel: record?.label || old.label, reason: record?.reason || '',
    field: 'pivot_lead', prev: { key, state: old?.state || null },
    next: { key, state }, beforeReview: old, afterReview: record })) {
    analystState.pivotLeadReviews = previous;
    return false;
  }
  return true;
}

function dismissNextProbe(candidate, reason = '') {
  const username = normaliseProbeUsername((typeof lastScannedTarget !== 'undefined' && lastScannedTarget)
    || ($('usernameInput') || {}).value || '');
  const sourceKey = analystSourceKey(candidate);
  const cleanReason = stripControls(reason, 1000).trim();
  if (!candidate || !username || !sourceKey || !cleanReason) return false;
  const key = nextProbeKey(username, sourceKey);
  const now = new Date().toISOString();
  let record = analystState.nextProbeDismissals.find(item => item.key === key);
  const previous = record ? { key, state: record.restoredAt === null ? 'dismissed' : 'restored' } : null;
  if (!record && analystState.nextProbeDismissals.length >= NEXT_PROBE_DISMISSAL_LIMIT) {
    showCaseWarning('Recommendation dismissal limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const old = record ? { ...record } : null;
  if (!record) {
    record = { key, sourceKey, username, label: `${candidate.name} @${username}`.slice(0, 300),
      reason: cleanReason, dismissedAt: now, restoredAt: null };
    analystState.nextProbeDismissals.push(record);
  } else Object.assign(record, { sourceKey, username, label: `${candidate.name} @${username}`.slice(0, 300),
    reason: cleanReason, dismissedAt: now, restoredAt: null });
  if (!recordAnalystAction({ type: 'next_probe_dismiss', targetLabel: record.label,
    reason: cleanReason, field: 'next_probe', prev: previous, next: { key, state: 'dismissed' } })) {
    if (old) Object.assign(record, old);
    else analystState.nextProbeDismissals.pop();
    return false;
  }
  return true;
}

function restoreNextProbeDismissal(key) {
  const record = analystState.nextProbeDismissals.find(item => item.key === key && item.restoredAt === null);
  if (!record) return false;
  const previous = { key, state: 'dismissed' };
  record.restoredAt = new Date().toISOString();
  if (!recordAnalystAction({ type: 'next_probe_restore', targetLabel: record.label,
    field: 'next_probe', prev: previous, next: { key, state: 'restored' } })) {
    record.restoredAt = null;
    return false;
  }
  return true;
}

function setNextProbeTaskDone(taskId, done) {
  const task = analystState.nextProbeTasks.find(item => item.id === taskId);
  if (!task || typeof done !== 'boolean') return false;
  const previous = { doneAt: task.doneAt, updatedAt: task.updatedAt };
  if (Boolean(previous.doneAt) === done) return false;
  task.doneAt = done ? new Date().toISOString() : null;
  task.updatedAt = new Date().toISOString();
  if (!recordAnalystAction({ type: done ? 'next_probe_task_done' : 'next_probe_task_reopen',
    targetLabel: task.label, field: 'next_probe',
    prev: { key: task.key, state: done ? 'tasked' : 'done' },
    next: { key: task.key, state: done ? 'done' : 'tasked' } })) {
    task.doneAt = previous.doneAt;
    task.updatedAt = previous.updatedAt;
    return false;
  }
  return true;
}

function createCluster(label, note = '') {
  const cleanLabel = stripControls(label, 120).trim();
  if (!cleanLabel) return null;
  if (analystState.clusters.length >= ANALYST_CLUSTER_LIMIT) {
    showCaseWarning('Cluster limit reached in this browser — export your case bundle before adding more.');
    return null;
  }
  const cluster = { id: localId('cluster'), label: cleanLabel,
    createdAt: new Date().toISOString(), note: stripControls(note, 500).trim() };
  analystState.clusters.push(cluster);
  if (!recordAnalystAction({ type: 'cluster_create', targetLabel: cluster.label,
    reason: cluster.note, field: null })) {
    analystState.clusters.pop();
    return null;
  }
  return cluster;
}

function renameCluster(clusterId, label, reason = '') {
  const cluster = analystState.clusters.find(item => item.id === clusterId);
  const cleanLabel = stripControls(label, 120).trim();
  if (!cluster || !cleanLabel || cluster.label === cleanLabel) return false;
  const previous = cluster.label;
  const oldRefs = pinnedItems.filter(pin => pin.analystCluster?.id === clusterId)
    .map(pin => [pin, pin.analystCluster]);
  cluster.label = cleanLabel;
  for (const [pin] of oldRefs) {
    pin.analystCluster = { id: clusterId, label: cleanLabel };
    pinStore.putPin(pin);
  }
  if (!recordAnalystAction({ type: 'cluster_rename', targetLabel: cleanLabel,
    reason: stripControls(reason, 1000).trim() || `${previous} → ${cleanLabel}`, field: null })) {
    cluster.label = previous;
    for (const [pin, ref] of oldRefs) { pin.analystCluster = ref; pinStore.putPin(pin); }
    return false;
  }
  return true;
}

function assignPinCluster(pin, clusterIdOrNull, reason = '') {
  if (!pin) return false;
  const cluster = clusterIdOrNull === null ? null
    : analystState.clusters.find(item => item.id === clusterIdOrNull);
  if (clusterIdOrNull !== null && !cluster) return false;
  const previous = sanitiseAnalystClusterRef(pin.analystCluster);
  const next = cluster ? { id: cluster.id, label: cluster.label } : null;
  if (JSON.stringify(previous) === JSON.stringify(next)) return false;
  pin.analystCluster = next;
  if (!recordAnalystAction({ type: 'cluster_assign', pin, reason, field: 'cluster', prev: previous, next })) {
    if (previous) pin.analystCluster = previous; else delete pin.analystCluster;
    return false;
  }
  pinStore.putPin(pin);
  return true;
}

function confirmClusterSuggestion(suggestion, clusterIdOrNewLabel) {
  if (!suggestion || !Array.isArray(suggestion.pinIds)) return false;
  let cluster = analystState.clusters.find(item => item.id === clusterIdOrNewLabel);
  const createNew = !cluster;
  const pins = suggestion.pinIds.map(pinId => pinnedItems.find(item => item.localId === pinId)).filter(Boolean);
  const changedPins = pins.filter(pin => pin.analystCluster?.id !== (cluster?.id || null));
  if (!changedPins.length) return false;
  if (analystState.actions.length + changedPins.length + Number(createNew) > ANALYST_MAX_ACTIONS) {
    showCaseWarning('Analyst action limit reached in this browser — export your case bundle before confirming this suggestion.');
    return false;
  }
  if (createNew && analystState.clusters.length >= ANALYST_CLUSTER_LIMIT) {
    showCaseWarning('Cluster limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const oldActions = analystState.actions.slice();
  const oldClusters = analystState.clusters.slice();
  const oldRefs = changedPins.map(pin => [pin, pin.analystCluster]);
  const rollback = () => {
    analystState.actions = oldActions;
    analystState.clusters = oldClusters;
    for (const [pin, ref] of oldRefs) {
      if (ref === undefined) delete pin.analystCluster; else pin.analystCluster = ref;
    }
  };
  if (createNew) {
    const label = stripControls(clusterIdOrNewLabel, 120).trim();
    if (!label) return false;
    cluster = { id: localId('cluster'), label, createdAt: new Date().toISOString(), note: '' };
    analystState.clusters.push(cluster);
    if (!recordAnalystAction({ type: 'cluster_create', targetLabel: label, field: null }, false)) {
      rollback();
      return false;
    }
  }
  const reason = `Confirmed suggestion: ${suggestion.detail}`;
  for (const pin of changedPins) {
    const previous = sanitiseAnalystClusterRef(pin.analystCluster);
    const next = { id: cluster.id, label: cluster.label };
    pin.analystCluster = next;
    if (!recordAnalystAction({ type: 'cluster_assign', pin, reason, field: 'cluster', prev: previous, next }, false)) {
      rollback();
      return false;
    }
  }
  if (!saveAnalystState()) {
    rollback();
    return false;
  }
  for (const pin of changedPins) pinStore.putPin(pin);
  if (typeof renderAnalystLog === 'function') renderAnalystLog();
  return true;
}

function dismissClusterSuggestion(suggestion, reason = '') {
  const cleanReason = stripControls(reason, 1000).trim();
  if (!suggestion || !suggestion.key || !cleanReason) return false;
  const previous = analystState.clusterSuggestionDismissals.find(item => item.key === suggestion.key);
  if (!previous && analystState.clusterSuggestionDismissals.length >= CLUSTER_SUGGESTION_DISMISSAL_LIMIT) {
    showCaseWarning('Suggestion dismissal limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const old = previous ? { ...previous } : null;
  const item = previous || { key: stripControls(suggestion.key, 500000).trim(), basis: suggestion.basis,
    dismissedAt: new Date().toISOString(), restoredAt: null };
  Object.assign(item, { dismissedAt: new Date().toISOString(), restoredAt: null });
  if (!previous) analystState.clusterSuggestionDismissals.push(item);
  const targetLabel = suggestion.pinLabels.join(', ').slice(0, 300);
  if (!recordAnalystAction({ type: 'cluster_suggestion_dismiss', targetLabel, reason: cleanReason,
    field: 'next_probe', prev: old ? { key: item.key, state: old.restoredAt ? 'restored' : 'dismissed' } : null,
    next: { key: item.key, state: 'dismissed' } })) {
    if (old) Object.assign(item, old); else analystState.clusterSuggestionDismissals.pop();
    return false;
  }
  return true;
}

function restoreClusterSuggestionDismissal(key) {
  const item = analystState.clusterSuggestionDismissals.find(record => record.key === key && record.restoredAt === null);
  if (!item) return false;
  item.restoredAt = new Date().toISOString();
  if (!recordAnalystAction({ type: 'cluster_suggestion_restore', field: 'next_probe',
    prev: { key, state: 'dismissed' }, next: { key, state: 'restored' } })) {
    item.restoredAt = null;
    return false;
  }
  return true;
}

function setPinHandling(pin, codeOrNull, note = '', reason = '') {
  if (!pin || (codeOrNull !== null && !ANALYST_HANDLING.includes(codeOrNull))) return false;
  const previous = sanitiseHandlingPair(pin.analystHandling
    ? { code: pin.analystHandling, note: pin.analystHandlingNote } : null);
  const next = codeOrNull ? sanitiseHandlingPair({ code: codeOrNull, note }) : null;
  if (JSON.stringify(previous) === JSON.stringify(next)) return false;
  const cleanReason = stripControls(reason, 1000).trim();
  if ((codeOrNull === 'local_only' || codeOrNull === 'share_with_conditions'
      || (previous && (!next || handlingRank(next.code) < handlingRank(previous.code)))) && !cleanReason) return false;
  pin.analystHandling = next?.code || null;
  pin.analystHandlingNote = next?.note || '';
  if (!recordAnalystAction({ type: 'handling', pin, reason: cleanReason, field: 'handling', prev: previous, next })) {
    pin.analystHandling = previous?.code || null;
    pin.analystHandlingNote = previous?.note || '';
    return false;
  }
  pinStore.putPin(pin);
  return true;
}

function setCaseHandling(codeOrNull, note = '', reason = '') {
  if (codeOrNull !== null && !ANALYST_HANDLING.includes(codeOrNull)) return false;
  const previous = sanitiseHandlingPair(analystState.caseHandling
    ? { code: analystState.caseHandling, note: analystState.caseHandlingNote } : null);
  const next = codeOrNull ? sanitiseHandlingPair({ code: codeOrNull, note }) : null;
  if (JSON.stringify(previous) === JSON.stringify(next)) return false;
  const cleanReason = stripControls(reason, 1000).trim();
  if ((codeOrNull === 'local_only' || codeOrNull === 'share_with_conditions'
      || (previous && (!next || handlingRank(next.code) < handlingRank(previous.code)))) && !cleanReason) return false;
  analystState.caseHandling = next?.code || null;
  analystState.caseHandlingNote = next?.note || '';
  if (!recordAnalystAction({ type: 'case_handling', reason: cleanReason,
    field: 'case_handling', prev: previous, next })) {
    analystState.caseHandling = previous?.code || null;
    analystState.caseHandlingNote = previous?.note || '';
    return false;
  }
  return true;
}

function exportEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  const out = {};
  for (const key of ['schemaVersion', 'classifierVersion', 'catalogueHash', 'evidenceHash']) {
    if (typeof evidence[key] === 'string') out[key] = stripControls(evidence[key], 1000);
    else if (typeof evidence[key] === 'number') out[key] = evidence[key];
  }
  if (typeof evidence.checkedAt === 'string') out.checkedAt = stripControls(evidence.checkedAt, 100);
  if (typeof evidence.method === 'string') out.method = stripControls(evidence.method, 100);
  if (typeof evidence.statusCode === 'number') out.statusCode = evidence.statusCode;
  return Object.keys(out).length ? out : null;
}

function exportProfile(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return null;
  const out = {};
  for (const key of PROFILE_FIELD_NAMES) {
    const meta = PROFILE_FIELDS[key];
    const present = Object.prototype.hasOwnProperty.call(profile, key);
    const value = profile[key];
    if (meta.kind === 'url') {
      out[key] = typeof value === 'string' && safeCaseUrl(value) !== '#' ? safeCaseUrl(value) : null;
    } else if (meta.kind === 'urls') {
      out[key] = Array.isArray(value)
        ? value.filter(item => typeof item === 'string').map(item => safeCaseUrl(item)).filter(item => item !== '#').slice(0, 100)
        : [];
    } else if (!present) {
      continue;
    } else if (meta.kind === 'calendarDate') {
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
          typeof validEnrichmentDate === 'function' &&
          validEnrichmentDate(`${value}T00:00:00Z`)) out[key] = value;
    } else if (meta.kind === 'count' && meta.integer) {
      if (Number.isSafeInteger(value) && value >= meta.min &&
          (meta.max === undefined || value <= meta.max)) out[key] = value;
    } else if (meta.kind === 'textList') {
      if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
        out[key] = [...new Set(value.map(item =>
          (meta.stripControls ? stripControls(item) : item).trim().slice(0, meta.maxLength)).filter(Boolean))]
          .slice(0, meta.maxItems);
      }
    } else if (meta.kind === 'profileFields' || meta.kind === 'keybaseProofs') {
      out[key] = normaliseProfileField(key, value);
    } else if (meta.kind === 'text' && meta.stripControls) {
      if (typeof value === 'string') out[key] = stripControls(value).trim().slice(0, meta.maxLength);
    } else if (meta.kind === 'boolean') {
      if (typeof value === 'boolean') out[key] = value;
    } else if (meta.kind === 'accountId') {
      const id = normaliseProfileField(key, value);
      if (id !== null) out[key] = id;
    } else if (typeof value === 'string') {
      out[key] = stripControls(value, key === 'bio' ? 10000 : 1000);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    }
  }
  out.linkedAccounts = Array.isArray(profile.linkedAccounts)
    ? profile.linkedAccounts.filter(v => v && typeof v === 'object').slice(0, 100).map(v => ({
        site: typeof v.site === 'string' ? stripControls(v.site, 200) : '',
        username: typeof v.username === 'string' ? stripControls(v.username, 200) : '',
        url: typeof v.url === 'string' ? (safeCaseUrl(v.url) === '#' ? null : safeCaseUrl(v.url)) : null,
      }))
    : [];
  return out;
}

// Legacy records are graded by the same reason-code mapping as new results.
function exportEvidenceBridge(value, fallback, measured = false, historicalContext = null) {
  const source = value && value.evidenceStrengthBucket ? value : fallback || value || {};
  const status = value?.status || fallback?.status;
  const codes = value?.reasonCodes || fallback?.reasonCodes || [];
  const valid = ['strong', 'moderate', 'weak', 'none'].includes(source.evidenceStrengthBucket) &&
    typeof source.evidenceStrengthReason === 'string' && source.evidenceStrengthReason.trim();
  const historical = historicalContext && globalThis.ProbeEvidenceGrade
    ? globalThis.ProbeEvidenceGrade.evidenceGradeForDecision(historicalContext, value) : null;
  const inferred = !valid && !historicalContext && globalThis.ProbeEvidenceGrade
    ? globalThis.ProbeEvidenceGrade.evidenceGrade({ ...fallback, ...value, status, reasonCodes: codes }) : null;
  if (historicalContext) return {
    ...(historical || { evidenceStrengthBucket: ['found', 'not_found'].includes(status) ? 'weak' : 'none',
      evidenceStrengthReason: 'Historical decision: source-specific evidence unavailable; specific grade unavailable' }),
    calibrationState: 'uncalibrated',
  };
  return {
    evidenceStrengthBucket: valid ? source.evidenceStrengthBucket
      : inferred?.evidenceStrengthBucket || (['found', 'not_found'].includes(status) ? 'weak' : 'none'),
    evidenceStrengthReason: valid ? stripControls(source.evidenceStrengthReason, 1000)
      : inferred?.evidenceStrengthReason || `Legacy record: ${codes[0] ? stripControls(String(codes[0]).replace(/_/g, ' '), 500) : 'deciding evidence unavailable'}; specific grade unavailable`,
    calibrationState: measured ? 'measured' : 'uncalibrated',
  };
}

function exportProvenance(provenance, result, measured = false) {
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return null;
  const out = {};
  for (const key of ['schemaVersion', 'classifierVersion', 'catalogueHash', 'evidenceHash', 'observedAt', 'captureId', 'caseId', 'handle', 'metadataHintsHash']) {
    if (typeof provenance[key] === 'string') out[key] = stripControls(provenance[key], 1000);
    else if (typeof provenance[key] === 'number') out[key] = provenance[key];
    else if (provenance[key] === null) out[key] = null;
  }
  if (provenance.source && typeof provenance.source === 'object' && !Array.isArray(provenance.source)) {
    out.source = {
      sourceId: typeof provenance.source.sourceId === 'string' ? stripControls(provenance.source.sourceId, 500) : null,
      name: typeof provenance.source.name === 'string' ? stripControls(provenance.source.name, 500) : null,
      // Additive url/host: omitted when absent so v1 pins round-trip exactly.
      ...(typeof provenance.source.url === 'string' && safeCaseUrl(provenance.source.url) !== '#'
        ? { url: stripControls(provenance.source.url, 2000) } : {}),
      ...(typeof provenance.source.host === 'string' && provenance.source.host
        ? { host: stripControls(provenance.source.host, 500) } : {}),
    };
  }
  if (provenance.decision && typeof provenance.decision === 'object' && !Array.isArray(provenance.decision)) {
    out.decision = {};
    if (typeof provenance.decision.status === 'string') out.decision.status = stripControls(provenance.decision.status, 100);
    if (typeof provenance.decision.confidence === 'number') {
      out.decision.confidence = provenance.decision.confidence;
      out.decision.confidenceKind = 'uncalibrated_evidence_strength_bucket';
      const sameDecision = provenance.decision.status === result?.status &&
        provenance.decision.reasonCodes?.[0] === result?.reasonCodes?.[0];
      Object.assign(out.decision, exportEvidenceBridge(provenance.decision, sameDecision ? result : null,
        measured && sameDecision, sameDecision ? null : { ...result, provenance }));
    }
    if (Array.isArray(provenance.decision.reasonCodes)) {
      out.decision.reasonCodes = provenance.decision.reasonCodes.filter(v => typeof v === 'string').slice(0, 200).map(v => stripControls(v, 500));
    }
  }
  return Object.keys(out).length ? out : null;
}

function sanitiseAuthoredActivity(value, pin = null) {
  const ACTIVITY_TYPES = ['post', 'topic', 'reply', 'comment', 'issue', 'pull_request', 'issue_comment',
    'review', 'review_comment', 'commit_comment'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 ||
      typeof value.sourceId !== 'string' || value.sourceId.length > 100 ||
      typeof value.handle !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(value.handle) ||
      !isIsoTimestamp(value.observedAt) || !value.coverage || typeof value.coverage !== 'object' ||
      value.coverage.label !== 'Public/indexed only, never all' ||
      !Number.isSafeInteger(value.coverage.returned) || value.coverage.returned < 0 ||
      value.coverage.returned > 25 ||
      !(value.coverage.total === null ||
        (Number.isSafeInteger(value.coverage.total) && value.coverage.total >= 0)) ||
      !['unknown', 'endpoint total'].includes(value.coverage.denominator) ||
      (value.coverage.total === null) !== (value.coverage.denominator === 'unknown') ||
      !Array.isArray(value.items) || value.items.length > 25) return null;
  if (pin && (value.handle.toLowerCase() !== String(pin.username || '').toLowerCase() ||
      value.sourceId !== (pin.sourceId || pin.name))) return null;
  const cleanUrl = raw => typeof raw === 'string' && safeCaseUrl(raw) !== '#'
    ? stripControls(raw, 2000) : null;
  const items = [];
  for (const item of value.items) {
    const clue = item && item.clue;
    const target = clue && clue.target;
    const payload = clue && clue.payload;
    const provenance = clue && clue.provenance;
    const permalink = cleanUrl(item && item.permalink);
    const sourceUrl = cleanUrl(provenance && provenance.sourceUrl);
    const timestamp = payload && isIsoTimestamp(payload.timestamp) ? payload.timestamp : null;
    const legacyDiscourse = provenance?.extractionMethod === 'discourse_user_actions' &&
      item?.acquisitionClass === undefined && item?.provenance?.acquisitionClass === undefined;
    const acquisitionClass = legacyDiscourse ? 'first-party' : item?.acquisitionClass;
    if (!clue || clue.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(clue.id || '') ||
        clue.kind !== 'activity_trace' || clue.epistemicState !== 'extracted' ||
        clue.vettingState !== 'unvetted' || item.tier !== 'B' ||
        clue.verdictContribution !== 'none' || !target || target.handle !== value.handle ||
        target.sourceId !== value.sourceId || !payload || payload.activity !== 'authored' ||
        payload.authorMarker !== value.handle || !timestamp ||
        cleanUrl(payload.corroborationUrl) !== permalink || !sourceUrl ||
        !isIsoTimestamp(provenance.observedAt) ||
        !(['discourse_user_actions', 'reddit_public_overview'].includes(provenance.extractionMethod) ||
          (value.sourceId === 'GitHub' && provenance.extractionMethod === 'github_public_events') ||
          (value.sourceId === 'Hacker News' && provenance.extractionMethod === 'hacker_news_firebase_submitted_item') ||
          (['Stack Overflow', 'StackOverflow'].includes(value.sourceId) &&
            ['stack_exchange_user_posts', 'stack_exchange_user_comments'].includes(provenance.extractionMethod))) ||
        acquisitionClass !== 'first-party' ||
        typeof item.source !== 'string' || !item.source.trim() ||
        !timestamp || !isIsoTimestamp(item.timestamp) || item.timestamp !== timestamp ||
        !item.provenance || item.provenance.tier !== 'B' ||
        item.provenance.epistemicState !== 'extracted' ||
        (!legacyDiscourse && item.provenance.acquisitionClass !== acquisitionClass) ||
        cleanUrl(item.provenance.url) !== permalink) continue;
    items.push({
      clue: {
        schemaVersion: 1, id: clue.id, kind: 'activity_trace', epistemicState: 'extracted',
        vettingState: 'unvetted', verdictContribution: 'none',
        target: { handle: value.handle, sourceId: value.sourceId },
        payload: { activity: 'authored', authorMarker: value.handle, timestamp,
          corroborationUrl: permalink },
        provenance: { sourceUrl, observedAt: provenance.observedAt,
          extractionMethod: provenance.extractionMethod, evidenceHash: null,
          classifierVersion: null, catalogueHash: null, validFrom: null, validTo: null },
      },
      ...(ACTIVITY_TYPES.includes(item.type) ? { type: item.type } : {}),
      ...(Number.isSafeInteger(item.score) ? { score: item.score } : {}),
      tier: 'B', source: stripControls(item.source, 120), permalink, acquisitionClass,
      context: typeof item.context === 'string' ? stripControls(item.context, 160) : '',
      excerpt: typeof item.excerpt === 'string' ? stripControls(item.excerpt, 280) : '',
      timestamp,
      provenance: { source: stripControls(item.source, 120), url: permalink,
        observedAt: provenance.observedAt, tier: 'B', epistemicState: 'extracted', acquisitionClass,
        coverage: { label: value.coverage.label, returned: value.coverage.returned,
          total: value.coverage.total, denominator: value.coverage.denominator } },
    });
  }
  return { schemaVersion: 1, sourceId: value.sourceId, handle: value.handle,
    observedAt: value.observedAt, coverage: { ...value.coverage },
    ...(['Stack Overflow', 'StackOverflow'].includes(value.sourceId) && value.quota && typeof value.quota === 'object'
      ? { quota: {
        remaining: Number.isSafeInteger(value.quota.remaining) && value.quota.remaining >= 0 ? value.quota.remaining : null,
        state: ['available', 'backoff', 'exhausted', 'unknown'].includes(value.quota.state) ? value.quota.state : 'unknown',
        backoffUntil: isIsoTimestamp(value.quota.backoffUntil) ? value.quota.backoffUntil : null,
      } } : {}), items };
}

function safeTraceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || safeCaseUrl(value) === '#') return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        !host.includes('.') || host === 'localhost' || host.endsWith('.localhost') ||
        host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa') ||
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return null;
    return url.href;
  } catch (_) { return null; }
}

function indexedTraceMatchesProfile(clue, profileUrl) {
  const source = clue?.payload?.source;
  const handle = clue?.target?.handle;
  if (!/^[A-Za-z0-9._-]{1,50}$/.test(handle || '') || !safeTraceUrl(profileUrl)) return false;
  const matches = value => {
    if (!safeTraceUrl(value)) return false;
    const url = new URL(value);
    if (url.search) return false;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const path = url.pathname.replace(/\/+$/, '').toLowerCase();
    const username = handle.toLowerCase();
    if (source === 'X') return ['x.com', 'twitter.com'].includes(host) && path === `/${username}`;
    if (source === 'Instagram') return host === 'instagram.com' && path === `/${username}`;
    if (source === 'Reddit') return host === 'reddit.com' && path === `/user/${username}`;
    return false;
  };
  return matches(profileUrl) && (!clue.payload.originalUrl || matches(clue.payload.originalUrl));
}

function sanitiseTraceClues(value, pinUrl) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).flatMap(clue => {
    const p = clue?.payload;
    const provenance = clue?.provenance;
    if (clue?.schemaVersion !== 1 || !['archived_snapshot', 'indexed_authored', 'indexed_mention'].includes(clue.kind) ||
        clue.verdictContribution !== 'none' || !['observed', 'extracted'].includes(clue.epistemicState) ||
        !/^[a-f0-9]{64}$/.test(clue.id || '') || !p || !isIsoTimestamp(provenance?.observedAt) ||
        !/^[A-Za-z0-9._-]{1,50}$/.test(clue.target?.handle || '') ||
        typeof clue.target?.sourceId !== 'string' || !clue.target.sourceId.trim() || clue.target.sourceId.length > 100) return [];
    const target = { handle: clue.target.handle, sourceId: stripControls(clue.target.sourceId, 100) };
    const cleanProvenance = { observedAt: new Date(provenance.observedAt).toISOString(),
      sourceUrl: safeTraceUrl(provenance.sourceUrl), extractionMethod: provenance.extractionMethod };
    if (!cleanProvenance.sourceUrl) return [];
    if (clue.kind === 'archived_snapshot') {
      if (clue.epistemicState !== 'observed' || p.originalUrl !== pinUrl || !isIsoTimestamp(p.timestamp) ||
          p.source !== 'Wayback CDX' || p.tier !== 'archive_capture' ||
          cleanProvenance.sourceUrl !== 'https://web.archive.org/cdx/search/cdx' ||
          cleanProvenance.extractionMethod !== 'wayback_cdx') return [];
      const timestamp = new Date(p.timestamp).toISOString();
      const stamp = timestamp.replace(/[-:T]/g, '').slice(0, 14);
      if (p.archivedUrl !== `https://web.archive.org/web/${stamp}id_/${pinUrl}` ||
          safeTraceUrl(pinUrl) !== pinUrl) return [];
      return [{
        schemaVersion: 1, id: clue.id, kind: clue.kind, epistemicState: clue.epistemicState,
        vettingState: 'unvetted', verdictContribution: 'none', target,
        payload: { originalUrl: pinUrl, archivedUrl: p.archivedUrl, timestamp, source: p.source,
          tier: p.tier, coverage: 'denominator unknown',
          label: `archived public capture — page as archived on ${timestamp}, not current state; deleted/archived state is not established${/\; session-only sensitive-host override: (?:forum\.breastcancernow\.org|www\.sextfun\.com)$/.test(p.label || '') && new URL(pinUrl).hostname === p.label.slice(p.label.lastIndexOf(': ') + 2) ? p.label.slice(p.label.lastIndexOf('; ')) : ''}`,
          ...(/^[1-5]\d\d$/.test(p.captureStatus || '') ? { captureStatus: p.captureStatus } : {}) },
        provenance: { ...cleanProvenance,
        extractionMethod: 'wayback_cdx', evidenceHash: null, classifierVersion: null, catalogueHash: null,
        validFrom: timestamp, validTo: null },
      }];
    }
    const resultUrl = safeTraceUrl(p.url) ? p.url : null;
    const hasIndexedTier = clue.tier != null || clue.acquisitionClass != null;
    if (hasIndexedTier && (clue.tier !== 'B' || clue.acquisitionClass !== 'indexed')) return [];
    const indexedSource = ['Instagram', 'X', 'Reddit'].includes(p.source);
    const validTier = clue.kind === 'indexed_authored' ? p.tier === 'explicit_author' : p.tier === 'mention';
    const coverage = typeof p.coverage === 'string' && p.coverage.length <= 180 &&
      /results returned; (?:index total \d+|denominator unknown); public\/indexed only, never all/.test(p.coverage)
      ? stripControls(p.coverage, 180) : null;
    if (clue.epistemicState !== 'extracted' || !resultUrl || !indexedSource || !validTier ||
        (p.originalUrl && (safeTraceUrl(p.originalUrl) !== p.originalUrl ||
          pinUrl && !indexedTraceMatchesProfile(clue, pinUrl))) ||
        !coverage || cleanProvenance.extractionMethod !== 'public_index' ||
        (p.timestamp != null && !isIsoTimestamp(p.timestamp))) return [];
    return [{
      schemaVersion: 1, id: clue.id, kind: clue.kind, epistemicState: clue.epistemicState,
      vettingState: 'unvetted', verdictContribution: 'none', target,
      ...(hasIndexedTier ? { tier: 'B', acquisitionClass: 'indexed' } : {}),
      payload: { url: resultUrl, source: p.source, tier: p.tier,
        ...(typeof p.engine === 'string' && ['bing', 'google', 'ddg', 'duckduckgo', 'yandex', 'yahoo', 'brave', 'exa'].includes(p.engine.toLowerCase()) ? { engine: p.engine.toLowerCase() } : {}),
        ...(p.originalUrl ? { originalUrl: p.originalUrl } : {}),
        ...(isIsoTimestamp(p.captureDate) ? { captureDate: new Date(p.captureDate).toISOString() } : {}),
        label: `index-only, incomplete — ${p.tier === 'explicit_author' ? 'explicit author attribution' : 'mention'}; excerpt, not full text`,
        coverage, ...(p.timestamp ? { timestamp: new Date(p.timestamp).toISOString() } : {}),
        ...(typeof p.excerpt === 'string' ? { excerpt: stripControls(p.excerpt, 280) } : {}) },
      provenance: { ...cleanProvenance, extractionMethod: 'public_index',
        evidenceHash: null, classifierVersion: null, catalogueHash: null, validFrom: null, validTo: null },
    }];
  }).map(clue => {
    if (typeof TracePresentation !== 'undefined' &&
        (clue.kind === 'archived_snapshot' || indexedTraceMatchesProfile(clue, pinUrl))) {
      clue.payload.presentation = TracePresentation.traceFields(clue, pinUrl);
    }
    return clue;
  });
}

function sanitiseArchiveClues(value, pinUrl) {
  return sanitiseTraceClues(value, pinUrl).filter(clue => clue.kind === 'archived_snapshot');
}

function sanitiseFormerUsernameClues(value, result) {
  if (!Array.isArray(value)) return [];
  const validDate = date => typeof date === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(date) &&
    Number.isFinite(Date.parse(date)) ? date : 'unknown';
  return value.slice(0, 100).flatMap(clue => {
    const payload = clue?.payload;
    const provenance = clue?.provenance;
    const formerHandle = typeof payload?.formerHandle === 'string'
      ? stripControls(payload.formerHandle, 253).trim() : '';
    const sourceUrl = safeCaseUrl(provenance?.sourceUrl);
    if (clue?.kind !== 'former_username' || !formerHandle || sourceUrl === '#') return [];
    const sourceName = stripControls(payload.sourceName || result.name || 'Source', 100);
    const profileUrl = safeCaseUrl(payload.profileUrl || result.url);
    const fieldPath = stripControls(payload.fieldPath || provenance.extractionMethod || 'unknown', 200);
    const dateValues = payload.dates && typeof payload.dates === 'object' ? payload.dates : payload;
    const dates = {
      firstSeen: validDate(dateValues.firstSeen),
      superseded: validDate(dateValues.superseded),
      changedAt: validDate(dateValues.changedAt),
    };
    const observedAt = validDate(provenance.observedAt);
    const warning = 'The source records this account previously used this name; it may now belong to someone else — lead only, not identity proof.';
    return [{
      ...(typeof clue.id === 'string' && /^[a-f0-9]{64}$/.test(clue.id) ? { id: clue.id } : {}),
      schemaVersion: 1,
      kind: 'former_username',
      epistemicState: 'observed',
      verdictContribution: 'none',
      target: {
        handle: stripControls(clue.target?.handle || result.username || '', 50),
        sourceId: stripControls(clue.target?.sourceId || result.sourceId || result.name || 'unknown', 100),
      },
      payload: {
        formerHandle,
        sourceName,
        fieldPath,
        profileUrl: profileUrl === '#' ? 'unknown' : profileUrl,
        dates,
        currentHolderWarning: warning,
      },
      provenance: {
        sourceUrl,
        observedAt,
        extractionMethod: stripControls(provenance.extractionMethod || 'unknown', 100),
      },
    }];
  });
}

function captureHonestyFields(result, captureRecord = false) {
  if (typeof CaptureHonesty === 'undefined' || typeof TracePresentation === 'undefined' ||
      !(typeof captureHonestyEnabled !== 'undefined' && captureHonestyEnabled ||
        result.captureEmptyReason || result.archiveTrace || result.archiveClues?.length || result.traceClues?.length)) return {};
  const storedReason = CaptureHonesty.sanitizeCaptureEmptyReason(result.captureEmptyReason);
  const reason = storedReason
    ? CaptureHonesty.captureEmptyReason({ profile: result.profile, captureEmptyReason: storedReason })
    : captureRecord ? undefined : CaptureHonesty.captureEmptyReason(result);
  const rawHandle = result.indexedHandle || result.username || result.archiveTrace?.handle;
  const handle = typeof rawHandle === 'string' ? rawHandle : '';
  const storedClues = Array.isArray(result.archiveTrace?.clues) ? result.archiveTrace.clues.slice(0, 40) : [];
  const candidates = [
    ...sanitiseTraceClues(result.archiveClues, result.url),
    ...sanitiseTraceClues(result.traceClues, result.url),
    ...sanitiseTraceClues(storedClues.slice(0, 20), result.url),
    ...sanitiseTraceClues(storedClues.slice(20), result.url),
  ].filter(clue => clue.kind === 'archived_snapshot' ||
      (clue.target.handle.toLowerCase() === handle.toLowerCase() &&
        indexedTraceMatchesProfile(clue, result.url)));
  const clues = [...new Map(candidates.map(clue => [clue.id, clue])).values()];
  const items = clues.map(clue => TracePresentation.traceFields(clue, result.url));
  const checks = (Array.isArray(result.archiveTrace?.checks) ? result.archiveTrace.checks : [])
    .slice(0, 20).flatMap(check => {
      if (!['Wayback CDX', 'google', 'bing', 'ddg', 'duckduckgo', 'brave', 'exa', 'yahoo', 'yandex'].includes(check?.source) ||
          !['complete', 'unavailable'].includes(check.status) || !isIsoTimestamp(check.queryDate)) return [];
      return [{ source: check.source, status: check.status, queryDate: new Date(check.queryDate).toISOString() }];
    });
  const message = TracePresentation.traceCheckMessage(checks, items.length > 0);
  return { ...(reason ? { captureEmptyReason: reason } : {}),
    archiveTrace: { items, checks, message,
      clues: clues.map(clue => {
        const { presentation, ...payload } = clue.payload;
        return { ...clue, payload };
      }),
      handle: /^[A-Za-z0-9._-]{1,50}$/.test(handle) ? handle : '' } };
}

// Only a complete, current, internally consistent calibration object survives
// pins, exports and imports; anything else leaves the plain grade alone.
function exportCalibration(value, status, now = Date.now()) {
  if (!['found', 'not_found'].includes(status) || !value || typeof value !== 'object' ||
      value.basis !== 'nightly_controls' || !['source_reason', 'reason_pooled'].includes(value.scope)) return null;
  const [minN, maxWidth] = value.scope === 'source_reason' ? [30, 0.25] : [100, 0.2];
  const { correct, n, intervalLow, intervalHigh, sentence } = value;
  const prefix = `This kind of ${status === 'found' ? 'Found' : 'Not found'} was right in ${correct} of ${n} nightly control checks` +
    `${value.scope === 'reason_pooled' ? ' pooled across sources for this evidence type, not this source' : ''} (95% interval `;
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(correct) || n < minN || correct < 0 || correct > n ||
      ![value.value, intervalLow, intervalHigh].every(Number.isFinite) ||
      !(Math.abs(value.value - correct / n) <= 0.0001) ||
      !(intervalLow >= 0 && intervalLow <= value.value && value.value <= intervalHigh && intervalHigh <= 1) ||
      !(intervalHigh - intervalLow <= maxWidth + 0.0001) ||
      ![value.windowStart, value.windowEnd, value.expiresAt].every(date => isIsoTimestamp(date)) ||
      !(now <= Date.parse(value.expiresAt)) || typeof value.classifierVersion !== 'string' ||
      typeof sentence !== 'string' || !sentence.startsWith(prefix) ||
      !/^\d{1,3}–\d{1,3}%\), measured to \d{4}-\d{2}-\d{2}\.$/.test(sentence.slice(prefix.length))) return null;
  return {
    value: value.value, intervalLow, intervalHigh, correct, n, scope: value.scope,
    windowStart: value.windowStart, windowEnd: value.windowEnd, expiresAt: value.expiresAt,
    classifierVersion: stripControls(value.classifierVersion, 100), basis: 'nightly_controls', sentence,
  };
}

function exportResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const out = {};
  for (const key of ['name', 'category', 'sourceId', 'status', 'statusCode', 'pinOrigin',
    'evidenceStrengthBucket', 'evidenceStrengthReason', 'reasonCodes', 'username', 'detectionMethod', 'localId', 'captureId',
    'lane', 'outcome', 'attempted', 'attemptedAt', 'reason', 'sourceNeedsFix', 'marker', 'identityMarker', 'evidenceSignal']) {
    if (!Object.prototype.hasOwnProperty.call(result, key)) continue;
    const value = result[key];
    if (typeof value === 'string') out[key] = stripControls(value, key === 'name' ? 300 : 1000);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (key === 'reasonCodes' && Array.isArray(value)) {
      out.reasonCodes = value.filter(v => typeof v === 'string').slice(0, 200).map(v => stripControls(v, 500));
    }
  }
  const calibration = typeof exportCalibration === 'function'
    ? exportCalibration(result.calibration, result.status) : null;
  if (calibration) out.calibration = calibration;
  if (typeof result.confidence === 'number') {
    out.confidence = result.confidence;
    out.confidenceKind = 'uncalibrated_evidence_strength_bucket';
  }
  if (typeof result.confidence === 'number' || result.evidenceStrengthBucket) {
    Object.assign(out, exportEvidenceBridge(result, null, Boolean(calibration)));
  }
  out.url = typeof result.url === 'string' && safeCaseUrl(result.url) !== '#' ? stripControls(result.url, 2048) : null;
  if (Object.prototype.hasOwnProperty.call(result, 'finalUrl')) {
    out.finalUrl = typeof result.finalUrl === 'string' && safeCaseUrl(result.finalUrl) !== '#'
      ? stripControls(result.finalUrl, 2000) : null;
  }
  const archiveClues = typeof sanitiseArchiveClues === 'function' ? sanitiseArchiveClues(result.archiveClues, out.url) : [];
  if (archiveClues.length) out.archiveClues = archiveClues;
  const traceClues = typeof sanitiseTraceClues === 'function' ? sanitiseTraceClues(result.traceClues, out.url) : [];
  if (traceClues.length) out.traceClues = traceClues;
  const formerUsernameClues = typeof sanitiseFormerUsernameClues === 'function'
    ? sanitiseFormerUsernameClues(result.clues, result) : [];
  if (formerUsernameClues.length) out.clues = formerUsernameClues;
  if (typeof result.indexedHandle === 'string' && /^[A-Za-z0-9._-]{1,50}$/.test(result.indexedHandle)) out.indexedHandle = result.indexedHandle;
  out.profile = exportProfile(result.profile);
  Object.assign(out, captureHonestyFields(result));
  const authoredActivity = typeof sanitiseAuthoredActivity === 'function'
    ? sanitiseAuthoredActivity(result.authoredActivity, result) : null;
  if (authoredActivity) out.authoredActivity = authoredActivity;
  for (const clue of [...archiveClues, ...traceClues]) {
    const clueProvenance = clue?.provenance && typeof clue.provenance === 'object' ? clue.provenance : {};
    const payload = clue?.payload && typeof clue.payload === 'object' ? clue.payload : {};
    clue.historicalPresentation = {
      date: payload.timestamp || 'unknown',
      dateType: clue.kind === 'archived_snapshot' ? 'capture' : 'index',
      observedAt: clueProvenance.observedAt || 'unknown',
      source: payload.source || 'unknown', sourceUrl: clueProvenance.sourceUrl || 'unavailable',
      coverage: payload.coverage || 'denominator unknown', epistemicState: clue.epistemicState || 'unknown',
      liveState: 'Live state not rechecked for this historical clue.',
      ...(clue.kind === 'archived_snapshot' ? { currentHolder: 'The handle may now belong to someone else.' } : {}),
    };
  }
  if (authoredActivity) for (const item of authoredActivity.items) {
    const itemProvenance = item?.provenance && typeof item.provenance === 'object' ? item.provenance : {};
    const clueProvenance = item?.clue?.provenance && typeof item.clue.provenance === 'object'
      ? item.clue.provenance : {};
    item.historicalPresentation = {
      date: item.timestamp || 'unknown', dateType: 'post',
      observedAt: itemProvenance.observedAt || 'unknown', source: item.source || 'unknown',
      sourceUrl: clueProvenance.sourceUrl || 'unavailable', coverage: authoredActivity.coverage,
      epistemicState: itemProvenance.epistemicState || 'unknown',
      liveState: 'Live state not rechecked for this historical clue.',
    };
  }
  const view = typeof profileView === 'function'
    ? profileView({ profile: out.profile, enrichment: result.enrichment }) : null;
  const profile = view?.profile || result.profile;
  out.evidence = exportEvidence(result.evidence);
  out.provenance = exportProvenance(result.provenance, result, Boolean(calibration));
  if (result.avatarHash && (!result.avatarHash.status || result.avatarHash.status === 'ok')
      && /^[0-9a-f]{16}$/.test(result.avatarHash.hash)
      && isIsoTimestamp(result.avatarHash.observedAt)
      && (!result.avatarHash.pictureReference || (typeof contentPictureReference === 'function'
        && result.avatarHash.pictureReference === contentPictureReference(profile?.picture)))) {
    out.avatarHash = { hash: result.avatarHash.hash, observedAt: result.avatarHash.observedAt };
  }
  if (out.profile && view && typeof normaliseEnrichment === 'function') {
    out.enrichment = view.enrichment;
  }
  if (typeof ANALYST_DISPOSITIONS !== 'undefined'
    && ANALYST_DISPOSITIONS.includes(result.analystDisposition)
    && result.analystDisposition !== 'unreviewed') {
    out.analystDisposition = result.analystDisposition;
  }
  if (typeof sanitiseAnalystGrade === 'function') {
    const grade = sanitiseAnalystGrade(result.analystGrade);
    if (grade) out.analystGrade = grade;
  }
  if (typeof sanitiseAnalystClusterRef === 'function') {
    const cluster = sanitiseAnalystClusterRef(result.analystCluster);
    if (cluster) out.analystCluster = cluster;
  }
  if (typeof sanitiseAnalystHandling === 'function') {
    const handling = sanitiseAnalystHandling(result.analystHandling);
    if (handling) out.analystHandling = handling;
    if (handling === 'share_with_conditions' && typeof result.analystHandlingNote === 'string') {
      out.analystHandlingNote = stripControls(result.analystHandlingNote, 500).trim().slice(0, 500);
    }
  }
  return out;
}

function exportCapture(capture, url) {
  if (!capture || typeof capture !== 'object') return null;
  const metadata = capture.metadata && typeof capture.metadata === 'object' ? exportMetadata(capture.metadata) : {};
  const pin = typeof pinnedItems !== 'undefined' ? pinnedItems.find(item => item.url === url) : null;
  const captureTime = typeof capture.capturedAt === 'number' && Number.isFinite(capture.capturedAt)
    ? capture.capturedAt
    : (typeof capture.capturedAt === 'string' && isIsoTimestamp(capture.capturedAt)
      ? Date.parse(capture.capturedAt)
      : (typeof metadata.capturedAt === 'string' && isIsoTimestamp(metadata.capturedAt)
        ? Date.parse(metadata.capturedAt) : null));
  return {
    url: typeof url === 'string' && safeCaseUrl(url) !== '#' ? stripControls(url, 2000) : null,
    captureId: typeof capture.captureId === 'string' ? stripControls(capture.captureId, 200) : localId('capture'),
    capturedAt: captureTime,
    mimeType: safeImageMime(capture.mimeType),
    metadata,
    ...captureHonestyFields(pin || { ...capture, url }, !pin),
    screenshotOmitted: true,
  };
}

function exportMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const out = {};
  for (const key of ['title', 'description', 'ogTitle', 'ogSiteName', 'author',
    'keywords', 'publishedTime', 'twitterCard', 'capturedAt']) {
    if (typeof metadata[key] === 'string'
      && (key !== 'capturedAt' || isIsoTimestamp(metadata[key]))) {
      out[key] = stripControls(metadata[key], key === 'description' ? 10000 : 1000);
    }
  }
  for (const key of ['url', 'ogImage', 'canonical']) {
    out[key] = typeof metadata[key] === 'string' && safeCaseUrl(metadata[key]) !== '#'
      ? stripControls(metadata[key], 2000) : null;
  }
  return out;
}

function buildCaseBundle(mode = 'full') {
  const screenshotOmissionNotice = 'Screenshots are omitted from case bundles.';
  const observationNote = 'This export records what a page showed at the time of the check; it does not establish who controlled the account.';
  if (!['full', 'redacted'].includes(mode)) throw new Error('Unsupported export mode.');
  const hasAnalystState = typeof analystState !== 'undefined'
    && typeof sanitiseAnalystState === 'function';
  const exportPlan = hasAnalystState && typeof planHandlingExport === 'function'
    ? planHandlingExport(pinnedItems, analystState)
    : { unmarkedCount: pinnedItems.length, redactionAvailable: false };
  if (mode === 'redacted' && !exportPlan.redactionAvailable) {
    throw new Error('Redacted export is unavailable when the whole case is marked local only.');
  }
  if (pinnedItems.length > 2000 || Object.keys(captures).length > 2000) {
    throw new Error('Case bundle contains too many pins or captures.');
  }
  const title = stripControls(($('npTitle') || {}).value || '', 200);
  const editor = $('npEditor') || {};
  const notesText = stripControls(editor.innerText || '', 100000);
  const caseId = ensureCurrentCaseId();
  const allPins = pinnedItems.slice(0, 2000).map(pin => {
    if (typeof ensurePinId === 'function') ensurePinId(pin);
    else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const exported = exportResult(pin) || {};
    exported.localId = pin.localId;
    exported.pinnedAt = typeof pin.pinnedAt === 'number' ? pin.pinnedAt : Date.now();
    return exported;
  });
  const redacted = mode === 'redacted' ? buildRedactedExport(allPins, captures, analystState) : null;
  const pins = redacted ? redacted.pins : allPins;
  const captureSource = redacted ? redacted.captures : captures;
  const captureEntries = Object.keys(captureSource).slice(0, 2000)
    .map(url => exportCapture(captureSource[url], url)).filter(Boolean);
  const exportAnalyst = redacted ? redacted.analyst
    : hasAnalystState ? sanitiseAnalystState(analystState) : null;
  if (mode === 'redacted' && exportAnalyst) {
    exportAnalyst.redaction = {
      excludedLocalOnlyCount: redacted.excludedCount,
      redactedAt: new Date().toISOString(),
    };
  }
  const bundle = {
    bundleVersion: 1,
    schemaVersion: 1,
    evidenceSchemaVersion: 2,
    caseId,
    title,
    notesText,
    generatedAt: new Date().toISOString(),
    pins,
    captures: captureEntries,
    notes: `${screenshotOmissionNotice} ${observationNote} Evidence concerns this source's status only. It does not show that accounts belong to the same person. Numeric confidence values are uncalibrated evidence-strength buckets, not probabilities.`,
  };
  const historicalOrigins = [
    pins.flatMap(pin => (pin.archiveClues || []).map(clue => clue?.provenance?.sourceUrl)),
    pins.flatMap(pin => (pin.traceClues || []).map(clue => clue?.provenance?.sourceUrl)),
    pins.flatMap(pin => (pin.authoredActivity?.items || []).map(item => item?.clue?.provenance?.sourceUrl)),
  ];
  if (historicalOrigins.some(urls => {
    const origins = urls.flatMap(url => {
      try { return [new URL(url).origin]; } catch (_) { return []; }
    });
    return origins.length >= 2 && new Set(origins).size === 1;
  })) {
    bundle.notes += ' Historical clues include single-origin returned items; volume is not independent corroboration and does not establish one person.';
  }
  if (exportAnalyst) bundle.analyst = exportAnalyst;
  return bundle;
}

function validateCaseBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('Invalid case bundle.');
  if (bundle.bundleVersion !== 1 || bundle.schemaVersion !== 1 || ![1, 2].includes(bundle.evidenceSchemaVersion)) {
    throw new Error('Unsupported case bundle version.');
  }
  if (!Array.isArray(bundle.pins) || !Array.isArray(bundle.captures)) throw new Error('Case bundle arrays are invalid.');
  if (bundle.pins.length > 2000 || bundle.captures.length > 2000) throw new Error('Case bundle contains too many entries.');
  if (Object.prototype.hasOwnProperty.call(bundle, 'analyst')) {
    if (!bundle.analyst || typeof bundle.analyst !== 'object' || Array.isArray(bundle.analyst)
      || ![1, 2, 3].includes(bundle.analyst.analystVersion)) throw new Error('Unsupported analyst workspace version.');
    if (Object.prototype.hasOwnProperty.call(bundle.analyst, 'actions')
      && (!Array.isArray(bundle.analyst.actions)
        || bundle.analyst.actions.length > (typeof ANALYST_MAX_ACTIONS === 'undefined' ? 1000 : ANALYST_MAX_ACTIONS))) {
      throw new Error('Analyst action log is invalid or contains too many entries.');
    }
    const arrayLimits = {
      clusters: 100, nextProbeTasks: 200, nextProbeDismissals: 200,
      clusterSuggestionDismissals: 200, pivotLeadReviews: 200,
    };
    for (const [key, limit] of Object.entries(arrayLimits)) {
      if (Object.prototype.hasOwnProperty.call(bundle.analyst, key)
          && (!Array.isArray(bundle.analyst[key]) || bundle.analyst[key].length > limit)) {
        throw new Error(`Analyst ${key} is invalid or exceeds its limit.`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(bundle.analyst, 'caseHandling')
        && bundle.analyst.caseHandling !== null
        && !ANALYST_HANDLING.includes(bundle.analyst.caseHandling)) {
      throw new Error('Analyst case handling is invalid.');
    }
  }
  const validIso = value => typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
    && Number.isFinite(new Date(value).getTime());
  const redaction = bundle.analyst?.redaction;
  if (redaction !== undefined
      && (!redaction || typeof redaction !== 'object' || Array.isArray(redaction)
        || !Number.isInteger(redaction.excludedLocalOnlyCount)
        || redaction.excludedLocalOnlyCount < 0
        || redaction.excludedLocalOnlyCount > 2000
        || !validIso(redaction.redactedAt))) {
    throw new Error('Case bundle redaction marker is invalid.');
  }
  if (typeof bundle.generatedAt === 'string' && !validIso(bundle.generatedAt)) throw new Error('Case bundle timestamp is invalid.');
  for (const pin of bundle.pins) {
    if (pin.pinnedAt != null && (typeof pin.pinnedAt !== 'number' || !Number.isFinite(pin.pinnedAt))) throw new Error('Pin timestamp is invalid.');
  }
  for (const capture of bundle.captures) {
    if (capture.capturedAt != null
      && !((typeof capture.capturedAt === 'number' && Number.isFinite(capture.capturedAt))
        || validIso(capture.capturedAt))) throw new Error('Capture timestamp is invalid.');
    if (capture.metadata && typeof capture.metadata === 'object' && typeof capture.metadata.capturedAt === 'string'
      && !validIso(capture.metadata.capturedAt)) throw new Error('Capture metadata timestamp is invalid.');
  }
  const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
  const stack = [{ value: bundle, depth: 0 }];
  const visited = new WeakSet();
  while (stack.length) {
    const { value } = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if (visited.has(value)) continue;
    visited.add(value);
    for (const key of Object.keys(value)) {
      if (forbidden.has(key)) throw new Error('Case bundle contains a forbidden key.');
      if (value[key] && typeof value[key] === 'object') stack.push({ value: value[key] });
    }
  }
  return true;
}

function parseCaseBundle(text) {
  if (typeof text !== 'string') throw new Error('Case bundle must be text.');
  if (new Blob([text]).size > CASE_BUNDLE_MAX_BYTES) throw new Error('Case bundle exceeds 10 MiB.');
  let bundle;
  try { bundle = JSON.parse(text); } catch (_) { throw new Error('Case bundle is not valid JSON.'); }
  validateCaseBundle(bundle);
  const notesText = typeof bundle.notesText === 'string' ? stripControls(bundle.notesText, 100000) : '';
  const pinIds = new Map();
  const out = {
    bundleVersion: 1,
    schemaVersion: 1,
    evidenceSchemaVersion: bundle.evidenceSchemaVersion,
    caseId: typeof bundle.caseId === 'string' ? stripControls(bundle.caseId, 200) : null,
    title: typeof bundle.title === 'string' ? stripControls(bundle.title, 200) : '',
    notesText,
    redaction: bundle.analyst?.redaction ? {
      excludedLocalOnlyCount: bundle.analyst.redaction.excludedLocalOnlyCount,
      redactedAt: stripControls(bundle.analyst.redaction.redactedAt, 100),
    } : null,
    generatedAt: typeof bundle.generatedAt === 'string' ? stripControls(bundle.generatedAt, 100) : new Date().toISOString(),
    pins: bundle.pins.map(pin => {
        const exported = exportResult(pin) || {};
        exported.localId = localId('pin');
        const oldId = typeof pin.localId === 'string' ? stripControls(pin.localId, 200) : '';
        if (oldId && !pinIds.has(oldId)) {
          pinIds.set(oldId, exported.localId);
        }
        exported.pinnedAt = typeof pin.pinnedAt === 'number' ? pin.pinnedAt : Date.now();
        return exported;
      }),
    captures: bundle.captures.map(capture => ({
      url: typeof capture.url === 'string' && safeCaseUrl(capture.url) !== '#'
        ? stripControls(capture.url, 2000) : null,
      captureId: typeof capture.captureId === 'string' ? stripControls(capture.captureId, 200) : localId('capture'),
      capturedAt: typeof capture.capturedAt === 'number' ? capture.capturedAt
        : (isIsoTimestamp(capture.capturedAt) ? Date.parse(capture.capturedAt) : null),
      mimeType: typeof capture.mimeType === 'string' ? safeImageMime(capture.mimeType) : null,
      metadata: exportMetadata(capture.metadata),
      ...captureHonestyFields(capture, true),
      screenshotOmitted: true,
    })),
    notes: 'Screenshots are omitted from case bundles.',
  };
  if (typeof sanitiseAnalystState === 'function') {
    out.analyst = sanitiseAnalystState(bundle.analyst);
    for (const review of out.analyst.pivotLeadReviews) {
      review.sourcePinIds = review.sourcePinIds.map(id => pinIds.get(id)).filter(Boolean);
    }
    for (const action of out.analyst.actions) {
      action.targetPinId = pinIds.get(action.targetPinId) || null;
      for (const review of [action.beforeReview, action.afterReview]) {
        if (review) review.sourcePinIds = review.sourcePinIds.map(id => pinIds.get(id)).filter(Boolean);
      }
      if (action.type === 'ach_cleared' && action.before && typeof action.before === 'object') {
        const clearedBefore = action.before;
        const ratings = {};
        for (const [oldId, cells] of Object.entries(clearedBefore.ratings || {})) {
          const newId = pinIds.get(oldId);
          if (newId) ratings[newId] = cells;
        }
        clearedBefore.ratings = ratings;
        const diagnosticity = {};
        for (const [oldId, value] of Object.entries(clearedBefore.diagnosticity || {})) {
          const newId = pinIds.get(oldId);
          if (newId) diagnosticity[newId] = value;
        }
        clearedBefore.diagnosticity = diagnosticity;
        clearedBefore.assumptions = (clearedBefore.assumptions || []).map(item => ({
          ...item,
          basisPinIds: (item.basisPinIds || []).map(id => pinIds.get(id)).filter(Boolean),
        }));
        clearedBefore.sensitivity = (clearedBefore.sensitivity || []).map(item => ({
          ...item,
          targetPinId: item.targetPinId ? (pinIds.get(item.targetPinId) || null) : null,
        }));
      }
      if (action.before && typeof action.before === 'object') {
        if (action.type === 'ach_assumption_added' || action.type === 'ach_assumption_updated'
            || action.type === 'ach_assumption_removed') {
          action.before = action.before.basisPinIds
            ? { ...action.before, basisPinIds: action.before.basisPinIds.map(id => pinIds.get(id)).filter(Boolean) }
            : action.before;
        }
        if (action.type === 'ach_sensitivity_added' || action.type === 'ach_sensitivity_updated'
            || action.type === 'ach_sensitivity_removed') {
          action.before = { ...action.before,
            targetPinId: action.before.targetPinId ? (pinIds.get(action.before.targetPinId) || null) : null };
        }
      }
      if (action.after && typeof action.after === 'object') {
        if (action.after.basisPinIds) action.after.basisPinIds =
          action.after.basisPinIds.map(id => pinIds.get(id)).filter(Boolean);
        if (Object.prototype.hasOwnProperty.call(action.after, 'targetPinId')) {
          action.after.targetPinId = action.after.targetPinId ? (pinIds.get(action.after.targetPinId) || null) : null;
        }
      }
    }
    const ach = out.analyst.ach;
    const remappedRatings = {};
    for (const [oldId, cells] of Object.entries(ach.ratings)) {
      const newId = pinIds.get(oldId);
      if (newId) remappedRatings[newId] = cells;
    }
    ach.ratings = remappedRatings;
    const remappedDiagnosticity = {};
    for (const [oldId, value] of Object.entries(ach.diagnosticity)) {
      const newId = pinIds.get(oldId);
      if (newId) remappedDiagnosticity[newId] = value;
    }
    ach.diagnosticity = remappedDiagnosticity;
    ach.assumptions = ach.assumptions.map(item => ({
      ...item,
      basisPinIds: item.basisPinIds.map(id => pinIds.get(id)).filter(Boolean),
    }));
    ach.sensitivity = ach.sensitivity.map(item => ({
      ...item,
      targetPinId: item.targetPinId ? (pinIds.get(item.targetPinId) || null) : null,
    }));
  }
  return out;
}

function mergeDatedRecordLists(existing, incoming, keyName) {
  const records = new Map((existing || []).map(item => [item[keyName], item]));
  const timestamp = item => Math.max(Date.parse(item.dismissedAt || '') || 0,
    Date.parse(item.restoredAt || '') || 0);
  for (const item of incoming || []) {
    const old = records.get(item[keyName]);
    if (!old || timestamp(item) > timestamp(old)) records.set(item[keyName], item);
  }
  return [...records.values()];
}

function mergeHandlingPairs(existing, incoming) {
  const a = sanitiseHandlingPair(existing);
  const b = sanitiseHandlingPair(incoming);
  const rankA = handlingRank(a?.code);
  const rankB = handlingRank(b?.code);
  const code = rankA >= rankB ? a?.code || null : b?.code || null;
  let note = '';
  if (code === 'share_with_conditions') {
    if (a?.code === code && b?.code === code && a.note && b.note && a.note !== b.note) {
      note = `${a.note} | ${b.note}`;
    } else note = rankA >= rankB ? a?.note || '' : b?.note || '';
  }
  return { code, note: note.slice(0, 500),
    raised: rankB > rankA, noteTruncated: note.length > 500 };
}

function prepareSlice3Import(existingValue, importedValue) {
  const existing = sanitiseAnalystState(existingValue);
  const incoming = sanitiseAnalystState(importedValue);
  const reviews = new Map(existing.pivotLeadReviews.map(item => [item.key, item]));
  for (const review of incoming.pivotLeadReviews) {
    const old = reviews.get(review.key);
    if (!old || Date.parse(review.reviewedAt) > Date.parse(old.reviewedAt)) reviews.set(review.key, review);
  }
  const clusters = existing.clusters.slice();
  const clusterIdMap = new Map();
  for (const cluster of incoming.clusters) {
    const collision = clusters.find(item => item.id === cluster.id);
    if (!collision) {
      clusters.push(cluster);
      clusterIdMap.set(cluster.id, cluster.id);
    } else if (collision.label === cluster.label) {
      clusterIdMap.set(cluster.id, collision.id);
    } else {
      const newId = localId('cluster');
      clusterIdMap.set(cluster.id, newId);
      clusters.push({ ...cluster, id: newId });
    }
  }
  const tasks = new Map(existing.nextProbeTasks.map(item => [item.id, item]));
  for (const task of incoming.nextProbeTasks) {
    const old = tasks.get(task.id);
    if (!old || Date.parse(task.updatedAt || task.createdAt) > Date.parse(old.updatedAt || old.createdAt)) {
      tasks.set(task.id, task);
    }
  }
  const caseHandling = mergeHandlingPairs(
    existing.caseHandling ? { code: existing.caseHandling, note: existing.caseHandlingNote } : null,
    incoming.caseHandling ? { code: incoming.caseHandling, note: incoming.caseHandlingNote } : null);
  const merged = {
    clusters,
    pivotLeadReviews: [...reviews.values()],
    nextProbeTasks: [...tasks.values()],
    nextProbeDismissals: mergeDatedRecordLists(existing.nextProbeDismissals,
      incoming.nextProbeDismissals, 'key'),
    clusterSuggestionDismissals: mergeDatedRecordLists(existing.clusterSuggestionDismissals,
      incoming.clusterSuggestionDismissals, 'key'),
    caseHandling: caseHandling.code,
    caseHandlingNote: caseHandling.note,
    handlingRaised: caseHandling.raised,
    handlingNoteTruncated: caseHandling.noteTruncated,
    clusterIdMap,
  };
  if (merged.clusters.length > ANALYST_CLUSTER_LIMIT || merged.nextProbeTasks.length > NEXT_PROBE_TASK_LIMIT
      || merged.nextProbeDismissals.length > NEXT_PROBE_DISMISSAL_LIMIT
      || merged.pivotLeadReviews.length > PIVOT_LEAD_REVIEW_LIMIT
      || merged.clusterSuggestionDismissals.length > CLUSTER_SUGGESTION_DISMISSAL_LIMIT) {
    throw new Error('Import would exceed an analyst workspace list limit.');
  }
  return merged;
}

