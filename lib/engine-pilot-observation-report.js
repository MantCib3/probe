'use strict';

const { DETECTION_RULES, FIELD_ALIASES, SENSITIVE_FIELDS } = require('./engine-pilot-observation');

const DIAGNOSES = Object.freeze({
  rate_limit: { causes: ['host_rate_limit', 'shared_ip_reputation'], remedies: ['slow_down', 'spread_schedule', 'host_cap'] },
  waf_block: { causes: ['datacenter_ip_reputation', 'automated_agent_rule', 'other_public_endpoint'],
    remedies: ['documented_public_endpoint', 'hold', 'paid_assisted_operator_approval'] },
  ip_or_region_block: { causes: ['ip_or_region_restriction'], remedies: ['hold', 'operator_decision'] },
  challenge: { causes: ['bot_protection'], remedies: ['hold', 'paid_assisted_operator_approval'] },
  captcha: { causes: ['bot_protection'], remedies: ['hold', 'paid_assisted_operator_approval'] },
  login_wall: { causes: ['authentication_required'], remedies: ['hold', 'found_only'] },
  guest_hidden_profile: { causes: ['guest_visibility_restricted'], remedies: ['hold', 'found_only'] },
  redirect_to_login: { causes: ['authentication_required'], remedies: ['hold', 'found_only'] },
  soft_404: { causes: ['custom_not_found_page'], remedies: ['stricter_identity_marker', 'hold'] },
  identical_200: { causes: ['wildcard_response'], remedies: ['stricter_identity_marker', 'hold'] },
  off_host_redirect: { causes: ['moved_or_parked'], remedies: ['drop', 'hold'] },
  parked_or_wildcard: { causes: ['moved_or_parked'], remedies: ['drop', 'hold'] },
  timeout: { causes: ['dead_or_overloaded'], remedies: ['retire', 'reschedule'] },
  maintenance_or_5xx: { causes: ['dead_or_overloaded'], remedies: ['retire', 'reschedule'] },
  tls_or_dns_failure: { causes: ['tls_or_dns_failure'], remedies: ['hold', 'reschedule'] },
  robots_disallowed: { causes: ['robots_policy'], remedies: ['hold'] },
  robots_unavailable: { causes: ['robots_policy_unavailable'], remedies: ['hold'] },
  json_error: { causes: ['api_error'], remedies: ['review', 'hold'] },
  empty_or_truncated: { causes: ['empty_or_incomplete_response'], remedies: ['review', 'hold'] },
  unclassified: { causes: ['unclassified'], remedies: ['review', 'hold'] },
});
const DIAGNOSTICS = new Set([
  'robots_refresh', 'rate_limit_retry', 'documented_alternate_endpoint',
  'egress_comparison', 'normalization_variant', 'public_stats_endpoint',
]);
const VALUE_TYPES = new Set(['string', 'number', 'boolean', 'object', 'array', 'null', 'html']);
const BLOCKED = new Set(['rate_limit', 'waf_block', 'ip_or_region_block', 'challenge', 'captcha']);
const POSITIVE_REASON_CODES = new Set(['engine_json_identity_missing', 'engine_identity_unproven', 'username_format_incompatible']);
const USERNAME_SIGNALS = new Set([
  'case_sensitive', 'case_insensitive', 'dash_accepted', 'dot_accepted',
  'unicode_accepted', 'short_accepted', 'long_accepted',
]);

function increment(object, key) {
  object[key] = (object[key] || 0) + 1;
}

function summarizeObservations(observations, ledgerEvents) {
  if (!Array.isArray(observations) || !Array.isArray(ledgerEvents)) {
    throw new TypeError('Observations and ledger events must be arrays');
  }
  const attempts = new Map(ledgerEvents.filter(event => event.eventType === 'attempt')
    .map(event => [event.attemptId, event]));
  const outcomes = new Map(ledgerEvents.filter(event => event.eventType === 'outcome')
    .map(event => [event.attemptId, event]));
  const seen = new Set();
  const groups = new Map();
  const metadata = new Map();
  const facts = new Map();
  const purposeCounts = {};
  const diagnosticReasons = {};
  for (const observation of observations) {
    const attempt = observation && attempts.get(observation.attemptId);
    const classification = observation && observation.classification;
    if (!attempt || !outcomes.has(observation.attemptId) || seen.has(observation.attemptId) ||
        !['discourse-json', 'xenforo'].includes(attempt.engineId) || attempt.egressPath !== 'free' ||
        !['local', 'production', 'github-actions', 'unknown'].includes(observation.networkPath) ||
        !['primary', 'alternate', 'other'].includes(observation.pageKind) ||
        !classification || !Object.hasOwn(DETECTION_RULES, classification.type) ||
        !DETECTION_RULES[classification.type].includes(classification.rule) ||
        (observation.positiveReason !== undefined &&
          (attempt.operation !== 'positive' || !POSITIVE_REASON_CODES.has(observation.positiveReason))) ||
        (observation.diagnosticReason !== undefined && !DIAGNOSTICS.has(observation.diagnosticReason)) ||
        (attempt.operation === 'diagnostic') !== (observation.diagnosticReason !== undefined) ||
        (observation.bodyComplete !== undefined && typeof observation.bodyComplete !== 'boolean') ||
        (observation.totalMs !== undefined &&
          (!Number.isFinite(observation.totalMs) || observation.totalMs < 0))) {
      throw new TypeError('Invalid or unmatched private observation');
    }
    seen.add(observation.attemptId);
    increment(purposeCounts, attempt.operation);
    if (observation.diagnosticReason) increment(diagnosticReasons, observation.diagnosticReason);
    const key = `${attempt.engineId}:${attempt.egressPath}:${observation.networkPath}`;
    if (!groups.has(key)) groups.set(key, {
      engineId: attempt.engineId, egressPath: attempt.egressPath, networkPath: observation.networkPath,
      responseTypes: {}, detectionRules: {}, checks: 0, blocked: 0, durations: [],
      positiveReasons: {},
    });
    const group = groups.get(key);
    increment(group.responseTypes, classification.type);
    increment(group.detectionRules, classification.rule);
    if (observation.positiveReason) increment(group.positiveReasons, observation.positiveReason);
    if (attempt.operation !== 'robots' && observation.diagnosticReason !== 'robots_refresh' &&
        outcomes.get(observation.attemptId).statusClass !== 'local_failure') {
      group.checks++;
      if (BLOCKED.has(classification.type)) group.blocked++;
    }
    if (observation.totalMs !== undefined) group.durations.push(observation.totalMs);

    if (observation.facts !== undefined) {
      const item = observation.facts;
      if (!item || !['discourse', 'xenforo', 'unknown'].includes(item.software) ||
          !['cloudflare', 'fastly', 'akamai', 'unknown'].includes(item.cdn) ||
          (item.version !== null && (typeof item.version !== 'string' ||
            !/^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(item.version))) ||
          (item.httpVersion !== undefined && !['1.0', '1.1', '2', '3', 'unknown'].includes(item.httpVersion)) ||
          (item.certificateValid !== undefined && item.certificateValid !== null &&
            typeof item.certificateValid !== 'boolean') ||
          (item.usernameSignals !== undefined &&
            (!Array.isArray(item.usernameSignals) || item.usernameSignals.some(signal => !USERNAME_SIGNALS.has(signal))))) {
        throw new TypeError('Invalid private instance facts');
      }
      if (!facts.has(attempt.engineId)) facts.set(attempt.engineId, {
        software: new Map(), versions: new Map(), cdn: new Map(), httpVersions: new Map(),
        certificates: new Map(), usernameSignals: new Map(),
      });
      const engineFacts = facts.get(attempt.engineId);
      const entries = [['software', item.software], ['versions', item.version], ['cdn', item.cdn],
        ['httpVersions', item.httpVersion],
        ['certificates', item.certificateValid === true ? 'valid'
          : item.certificateValid === false ? 'invalid' : undefined],
        ...(item.usernameSignals || []).map(signal => ['usernameSignals', signal])];
      for (const [kind, value] of entries) {
        if (value === null || value === undefined) continue;
        if (!engineFacts[kind].has(value)) engineFacts[kind].set(value, new Set());
        engineFacts[kind].get(value).add(attempt.instanceId);
      }
    }

    if (!metadata.has(attempt.engineId)) metadata.set(attempt.engineId, {
      instances: new Set(), primaryObserved: new Set(), alternateObserved: new Set(),
      fields: new Map(), signals: new Map(),
    });
    const engine = metadata.get(attempt.engineId);
    if (observation.inventory) engine.instances.add(attempt.instanceId);
    if (observation.pageKind === 'primary' && observation.bodyComplete === true &&
        observation.inventory && observation.inventory.parseError === null) {
      engine.primaryObserved.add(attempt.instanceId);
    }
    if (observation.pageKind === 'alternate') engine.alternateObserved.add(attempt.instanceId);
    const signals = observation.inventory && observation.inventory.signals;
    if (signals !== undefined) {
      if (!signals || typeof signals !== 'object' || Array.isArray(signals) ||
          Object.entries(signals).some(([name, value]) =>
            !['json', 'html', 'metaTags', 'title', 'structuredData', 'invalidStructuredData'].includes(name) ||
            typeof value !== 'boolean')) {
        throw new TypeError('Invalid private metadata signals');
      }
      for (const [name, value] of Object.entries(signals)) {
        if (!value) continue;
        if (!engine.signals.has(name)) engine.signals.set(name, new Set());
        engine.signals.get(name).add(attempt.instanceId);
      }
    }
    const fields = observation.inventory && observation.inventory.fields;
    if (fields !== undefined && (!fields || typeof fields !== 'object' || Array.isArray(fields))) {
      throw new TypeError('Invalid private metadata inventory');
    }
    for (const [field, details] of Object.entries(fields || {})) {
      if (!Object.hasOwn(FIELD_ALIASES, field) || !details || !Array.isArray(details.types) ||
          details.types.some(type => !VALUE_TYPES.has(type))) {
        throw new TypeError('Invalid private metadata field');
      }
      if (!engine.fields.has(field)) engine.fields.set(field, {
        instances: new Set(), primary: new Set(), alternate: new Set(), types: new Set(),
      });
      const item = engine.fields.get(field);
      item.instances.add(attempt.instanceId);
      if (observation.pageKind === 'primary') item.primary.add(attempt.instanceId);
      if (observation.pageKind === 'alternate') item.alternate.add(attempt.instanceId);
      for (const type of details.types) item.types.add(type);
    }
  }
  const byEngineEgress = [...groups.values()].map(({ durations, ...group }) => {
    durations.sort((a, b) => a - b);
    const rate = group.checks ? group.blocked / group.checks : null;
    const midpoint = Math.floor(durations.length / 2);
    const median = !durations.length ? null : durations.length % 2
      ? durations[midpoint] : (durations[midpoint - 1] + durations[midpoint]) / 2;
    return {
      ...group,
      blockRate: rate,
      degradationThreshold: 0.15,
      proposedHold: rate === null ? null : rate > 0.15,
      latencyMs: { count: durations.length, median },
      diagnoses: Object.entries(group.responseTypes).flatMap(([type, count]) => DIAGNOSES[type] ? [{
        responseType: type, count, ...DIAGNOSES[type],
        needsOperatorApproval: DIAGNOSES[type].remedies.some(item => item.includes('operator_approval') || item === 'operator_decision'),
      }] : []).concat(Object.entries(group.positiveReasons).map(([reason, count]) => ({
        responseType: 'known_positive_issue', reason, count,
        causes: reason === 'username_format_incompatible'
          ? ['username_normalization'] : ['theme_variant', 'locale_or_markup_change'],
        remedies: reason === 'username_format_incompatible'
          ? ['username_preflight_rule'] : ['marker_alternatives', 'reviewed_instance_override'],
        needsOperatorApproval: false,
      }))),
    };
  });
  const metadataByEngine = [...metadata.entries()].map(([engineId, engine]) => ({
    engineId,
    instancesObserved: engine.instances.size,
    signals: Object.fromEntries([...engine.signals.entries()].map(([name, instances]) => [name, instances.size])),
    fields: Object.fromEntries([...engine.fields.entries()].map(([field, item]) => [field, {
      instancesPresent: item.instances.size,
      types: [...item.types].sort(),
      sensitive: SENSITIVE_FIELDS.has(field),
      observedOnAlternateButNotPrimary: [...item.alternate]
        .filter(id => engine.primaryObserved.has(id) && !item.primary.has(id)).length,
    }])),
    pairedInstances: [...engine.alternateObserved].filter(id => engine.primaryObserved.has(id)).length,
    extraRequestCost: 'one_attempt_per_additional_page_when_permitted',
  }));
  return {
    observedAttempts: seen.size,
    ledgerAttemptsWithoutObservation: attempts.size - seen.size,
    purposeCounts,
    diagnosticReasons,
    byEngineEgress,
    metadataByEngine,
    instanceFactsByEngine: [...facts.entries()].map(([engineId, engine]) => ({
      engineId,
      ...Object.fromEntries(Object.entries(engine).map(([kind, entries]) => [kind,
        Object.fromEntries([...entries.entries()].map(([value, instances]) => [value, instances.size]))])),
    })),
    limitations: [
      'Counts include only supplied observations; missing observations are not inferred.',
      'Block-rate denominator is observed non-robots checks, including network failures but excluding local failures and robots refresh diagnostics.',
      'Alternate-page counts do not prove a field requires an extra request without paired primary evidence.',
      'Version and CDN hints are heuristic and may be absent or misleading.',
      'Metadata key presence does not prove that a field belongs to the requested profile.',
      'Username-rule and certificate counts require supplied observations; no rules are inferred from absent data.',
      'Full DNS, connect, TLS, and first-byte timing breakdown is not captured by this analyzer.',
      'Unknown response fingerprints remain private and are not included in this report.',
    ],
  };
}

module.exports = { summarizeObservations };
