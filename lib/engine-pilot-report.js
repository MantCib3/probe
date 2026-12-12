'use strict';

const fs = require('node:fs');
const {
  blockRateSummary,
  readLedger,
  reconcileLedger,
} = require('./engine-ledger');
const { summarizeObservations } = require('./engine-pilot-observation-report');

const ENGINES = new Set(['discourse-json', 'xenforo']);
const LEDGER_ENGINES = new Set([...ENGINES, 'legacy']);
const FAILURE_CLASSES = new Set([
  'robots', 'dead', 'parked', 'wildcard', 'login_wall', 'insufficient_positives',
  'marker_failure', 'blocked', 'rate_limited', 'challenge', 'network_error',
  'round_spacing', 'fixture_failure', 'other',
]);
const PASSED_STATUSES = new Set(['pass', 'passed']);
const FAILED_STATUSES = new Set(['fail', 'failed']);
const HELD_STATUSES = new Set(['held', 'ineligible']);
const NOT_REACHED_STATUSES = new Set(['not_reached', 'pending', 'skipped']);

function logGamma(value) {
  const coefficients = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (value < 0.5) {
    return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * value)) - logGamma(1 - value);
  }
  const shifted = value - 1;
  let sum = 0.99999999999980993;
  for (let index = 0; index < coefficients.length; index++) {
    sum += coefficients[index] / (shifted + index + 1);
  }
  const t = shifted + coefficients.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(sum);
}

function betaContinuedFraction(a, b, x) {
  const maxIterations = 200;
  const epsilon = 3e-14;
  const minimum = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - qab * x / qap;
  if (Math.abs(d) < minimum) d = minimum;
  d = 1 / d;
  let result = d;

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    const even = 2 * iteration;
    let coefficient = iteration * (b - iteration) * x /
      ((qam + even) * (a + even));
    d = 1 + coefficient * d;
    if (Math.abs(d) < minimum) d = minimum;
    c = 1 + coefficient / c;
    if (Math.abs(c) < minimum) c = minimum;
    d = 1 / d;
    result *= d * c;

    coefficient = -(a + iteration) * (qab + iteration) * x /
      ((a + even) * (qap + even));
    d = 1 + coefficient * d;
    if (Math.abs(d) < minimum) d = minimum;
    c = 1 + coefficient / c;
    if (Math.abs(c) < minimum) c = minimum;
    d = 1 / d;
    const delta = d * c;
    result *= delta;
    if (Math.abs(delta - 1) < epsilon) return result;
  }
  throw new Error('Confidence interval calculation did not converge');
}

function regularizedBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const factor = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) +
    a * Math.log(x) + b * Math.log1p(-x));
  if (x < (a + 1) / (a + b + 2)) {
    return factor * betaContinuedFraction(a, b, x) / a;
  }
  return 1 - factor * betaContinuedFraction(b, a, 1 - x) / b;
}

function betaQuantile(probability, a, b) {
  let low = 0;
  let high = 1;
  for (let iteration = 0; iteration < 100; iteration++) {
    const middle = (low + high) / 2;
    if (regularizedBeta(middle, a, b) < probability) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

function exactBinomialInterval(successes, trials, confidence = 0.95) {
  if (!Number.isInteger(successes) || !Number.isInteger(trials) ||
      successes < 0 || trials < 0 || successes > trials ||
      !(confidence > 0 && confidence < 1)) {
    throw new TypeError('Invalid exact-binomial interval inputs');
  }
  if (trials === 0) return null;
  const tail = (1 - confidence) / 2;
  return {
    method: 'Clopper-Pearson exact binomial',
    confidence,
    lower: successes === 0 ? 0 : betaQuantile(tail, successes, trials - successes + 1),
    upper: successes === trials ? 1 : betaQuantile(1 - tail, successes + 1, trials - successes),
  };
}

function readJsonLines(filePath) {
  if (!filePath) return [];
  return fs.readFileSync(filePath, 'utf8').split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; }
    catch (error) {
      throw new Error(`Invalid JSONL at line ${index + 1}: ${error.message}`);
    }
  });
}

function classifyCandidate(record) {
  const status = String(record.status || record.result || '').toLowerCase();
  if (PASSED_STATUSES.has(status)) return 'passed';
  if (FAILED_STATUSES.has(status)) return 'failed';
  if (HELD_STATUSES.has(status)) return 'held';
  if (NOT_REACHED_STATUSES.has(status)) return 'notReached';
  throw new TypeError('Candidate has an unsupported status');
}

function summarizeCandidates(results) {
  if (results === null) return null;
  const records = Array.isArray(results)
    ? results
    : Array.isArray(results && results.instances) ? results.instances
      : Array.isArray(results && results.candidates) ? results.candidates : null;
  if (!records) throw new TypeError('Candidate results must be an array or have an instances or candidates array');
  const engines = new Map();
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError('Candidate result must be an object');
    }
    const rawEngine = record.engineId || record.engine;
    const engine = rawEngine === 'DiscourseJson' ? 'discourse-json'
      : rawEngine === 'XenForo' ? 'xenforo' : rawEngine;
    if (!ENGINES.has(engine)) throw new TypeError('Candidate has an unsupported engine');
    if (!engines.has(engine)) {
      engines.set(engine, {
        engine,
        drawn: 0,
        passed: 0,
        failed: 0,
        held: 0,
        notReached: 0,
        failureClasses: {},
      });
    }
    const summary = engines.get(engine);
    summary.drawn++;
    const classification = classifyCandidate(record);
    summary[classification]++;
    if (classification === 'failed' || classification === 'held') {
      const failureClass = record.failureClass;
      if (!FAILURE_CLASSES.has(failureClass)) {
        throw new TypeError('Failed or held candidate needs a recognized failureClass');
      }
      summary.failureClasses[failureClass] = (summary.failureClasses[failureClass] || 0) + 1;
    }
  }

  return [...engines.values()].map(summary => {
    const tested = summary.passed + summary.failed;
    const classified = tested + summary.held;
    const rate = (successes, trials) => trials ? successes / trials : null;
    const forecasts = [226, 950].map(target => ({
      admittedTarget: target,
      candidatesNeededAtObservedYield: summary.passed && summary.notReached === 0
        ? Math.ceil(target * classified / summary.passed) : null,
    }));
    return {
      ...summary,
      tested,
      classified,
      passRateAmongTested: rate(summary.passed, tested),
      exactIntervalAmongTested: exactBinomialInterval(summary.passed, tested),
      screeningInclusiveYield: summary.notReached ? null : rate(summary.passed, classified),
      exactIntervalScreeningInclusive: summary.notReached
        ? null : exactBinomialInterval(summary.passed, classified),
      forecast: forecasts,
    };
  });
}

function summarizeHosts(events, hostLimit, now) {
  const perHost = new Map();
  let attemptsWithoutHostKey = 0;
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  for (const event of events) {
    if (event.eventType !== 'attempt') continue;
    if (!event.hostKey) {
      attemptsWithoutHostKey++;
      continue;
    }
    if (!perHost.has(event.hostKey)) perHost.set(event.hostKey, { total: 0, times: [] });
    const host = perHost.get(event.hostKey);
    host.total++;
    const timestamp = Date.parse(event.timestamp);
    if (timestamp <= now && timestamp > cutoff) host.times.push(timestamp);
  }
  const histogram = new Map();
  const hosts = [...perHost.values()];
  for (const host of hosts) histogram.set(host.total, (histogram.get(host.total) || 0) + 1);
  const rollingLoads = hosts.map(host => host.times.length);
  return {
    distinctHosts: perHost.size,
    attemptsWithoutHostKey,
    maxAttemptsOnOneHost: hosts.length ? Math.max(...hosts.map(host => host.total)) : 0,
    currentRolling30DayMax: rollingLoads.length ? Math.max(...rollingLoads) : 0,
    hostsOverCurrentRollingLimit: rollingLoads.filter(count => count > hostLimit).length,
    loadHistogram: [...histogram.entries()]
      .sort(([left], [right]) => left - right)
      .map(([attempts, hosts]) => ({ attempts, hosts })),
  };
}

function additionalChargedAttempts(events, ledgerEvents) {
  const ledgerIds = new Set(ledgerEvents
    .filter(event => event.eventType === 'attempt')
    .map(event => event.attemptId));
  const externalIds = new Set();
  let charged = 0;
  for (const event of events) {
    if (!event || typeof event !== 'object' ||
        !['attempt', 'outcome', 'local_failure'].includes(event.eventType)) {
      throw new TypeError('Additional attempts log contains an unsupported event');
    }
    if (['attempt', 'outcome'].includes(event.eventType) &&
        (typeof event.attemptId !== 'string' || !event.attemptId)) {
      throw new TypeError('Additional attempt or outcome is missing its attemptId');
    }
    if (event.eventType === 'outcome') continue;
    if (event.attemptId && ledgerIds.has(event.attemptId)) continue;
    if (event.attemptId && externalIds.has(event.attemptId)) continue;
    if (event.attemptId) externalIds.add(event.attemptId);
    if (event.eventType === 'local_failure') {
      const amount = Number(event.attemptsCharged);
      if (!Number.isSafeInteger(amount) || amount < 1) {
        throw new TypeError('Local failure requires a positive attemptsCharged count');
      }
      charged += amount;
    } else if (event.eventType === 'attempt' && event.attemptId) {
      charged++;
    }
  }
  return charged;
}

function statusCounts(events) {
  const grouped = new Map();
  for (const event of events) {
    if (event.eventType !== 'outcome') continue;
    const key = `${event.engineId}:${event.egressPath}`;
    if (!grouped.has(key)) grouped.set(key, {
      engineId: event.engineId,
      egressPath: event.egressPath,
      http200: 0,
      http404: 0,
      http403: 0,
      http429: 0,
      challenge: 0,
      networkError: 0,
      localFailure: 0,
      timeout: 0,
    });
    const row = grouped.get(key);
    if (event.statusCode === 200) row.http200++;
    if (event.statusCode === 404) row.http404++;
    if (event.statusCode === 403) row.http403++;
    if (event.statusCode === 429) row.http429++;
    if (event.statusClass === 'challenge') row.challenge++;
    if (event.statusClass === 'network_error') row.networkError++;
    if (event.statusClass === 'local_failure') row.localFailure++;
    if (event.statusClass === 'timeout') row.timeout++;
  }
  return [...grouped.values()];
}

function analyzePilot({ ledgerPath, resultsPath, eventsPath, observationsPath, cap, batchId, hostLimit = 100, now = Date.now() }) {
  if (typeof ledgerPath !== 'string' || !ledgerPath) {
    throw new TypeError('A private ledger path is required');
  }
  if (!Number.isSafeInteger(cap) || cap < 1) throw new TypeError('A positive attempt cap is required');
  if (!Number.isSafeInteger(hostLimit) || hostLimit < 1) throw new TypeError('A positive host limit is required');
  if (batchId !== undefined && (typeof batchId !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(batchId))) {
    throw new TypeError('Invalid batch identifier');
  }

  const ledgerEvents = readLedger(ledgerPath);
  if (ledgerEvents.some(event => !LEDGER_ENGINES.has(event.engineId))) {
    throw new TypeError('Ledger contains an unsupported engine');
  }
  const reconciliation = reconcileLedger(ledgerEvents);
  const stepEvents = batchId ? ledgerEvents.filter(event => event.batchId === batchId) : ledgerEvents;
  const batchAttempts = stepEvents.filter(event => event.eventType === 'attempt');
  if (batchId && (!batchAttempts.length || batchAttempts.some(event =>
    event.batchCap !== cap || event.batchPriorAttempts !== batchAttempts[0].batchPriorAttempts ||
      (event.batchDiagnosticReserve || 0) !== (batchAttempts[0].batchDiagnosticReserve || 0)))) {
    throw new Error('Batch is missing or its recorded cap and prior attempts do not match');
  }
  const priorAttempts = batchId ? batchAttempts[0].batchPriorAttempts : 0;
  const requestEvents = readJsonLines(eventsPath);
  const reportedExternalAttempts = additionalChargedAttempts(requestEvents, stepEvents);
  const chargedOutsideLedger = Math.max(priorAttempts, reportedExternalAttempts);
  const ledgerAttempts = batchAttempts.length;
  const attempts = ledgerAttempts + chargedOutsideLedger;
  const accountingComplete = Boolean(eventsPath) && reconciliation.reconciled && priorAttempts === 0;
  const purposes = {};
  for (const event of batchAttempts) purposes[event.operation] = (purposes[event.operation] || 0) + 1;
  const results = resultsPath ? JSON.parse(fs.readFileSync(resultsPath, 'utf8')) : null;
  const outcomes = stepEvents.filter(event => event.eventType === 'outcome');
  let observations = null;
  if (observationsPath) {
    const records = readJsonLines(observationsPath);
    if (batchId) {
      summarizeObservations(records, ledgerEvents);
      const stepIds = new Set(batchAttempts.map(event => event.attemptId));
      observations = summarizeObservations(records.filter(record => stepIds.has(record.attemptId)), stepEvents);
    } else {
      observations = summarizeObservations(records, stepEvents);
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date(now).toISOString(),
    privacy: {
      identifiersOmitted: true,
      hostIdentifiersOmitted: true,
      handleFieldsOmitted: true,
    },
    attemptAccounting: {
      cap,
      ledgerAttempts,
      chargedOutsideLedger,
      totalCharged: attempts,
      totalIsLowerBound: !accountingComplete,
      remaining: attempts >= cap ? 0 : accountingComplete ? cap - attempts : null,
      overBy: Math.max(0, attempts - cap),
      withinCap: attempts > cap ? false
        : accountingComplete ? true : null,
      externalAttemptsLogProvided: Boolean(eventsPath),
      purposes,
      diagnosticReserve: batchId ? batchAttempts[0].batchDiagnosticReserve || 0 : null,
      ...(batchId ? { reservedPriorAttempts: priorAttempts, reportedExternalAttempts } : {}),
      reconciliation,
    },
    hostLoad: summarizeHosts(ledgerEvents, hostLimit, now),
    blockRates: blockRateSummary(outcomes),
    statusCounts: statusCounts(outcomes),
    observations,
    candidates: summarizeCandidates(results),
    limitations: [
      'Counts cover only supplied records; absent historical attempts and local failures cannot be inferred.',
      batchId
        ? 'Batch cap and outcome counts cover matching ledger records and supplied external attempts; host load covers the full ledger.'
        : 'The cap comparison covers the entire supplied ledger; isolate the step records for step-specific reporting.',
      'A within-cap result does not verify that all relevant attempts were supplied.',
      'Candidate outcomes must be supplied separately; ledger HTTP statuses do not prove battery passes.',
      'Host loads, status counts, and block rates include only supplied ledger records.',
      'Forecasts are descriptive and may be biased by selected or non-random candidates.',
      'HTTP status and challenge counts can overlap.',
    ],
  };
}

module.exports = {
  analyzePilot,
  exactBinomialInterval,
};
