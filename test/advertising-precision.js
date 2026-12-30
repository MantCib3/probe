'use strict';

const fixture = require('./fixtures/advertising/precision.json');
const { buildAdvertisingGraph } = require('../lib/advertising');

const pairKey = domains => JSON.stringify([...domains].sort());

function evaluate(data = fixture) {
  const graph = buildAdvertisingGraph(data);
  const score = pairs => {
    const predictions = new Set(pairs.map(item => pairKey(item.domains)));
    let tp = 0, fp = 0, fn = 0, tn = 0;
    for (const item of data.truth) {
      const predicted = predictions.has(pairKey(item.domains));
      if (predicted && item.sameOwner) tp++;
      else if (predicted) fp++;
      else if (item.sameOwner) fn++;
      else tn++;
    }
    return { tp, fp, fn, tn, evaluatedPairs: data.truth.length, predictedPositive: tp + fp,
      actualPositive: tp + fn, precision: tp + fp ? tp / (tp + fp) : null,
      recall: tp + fn ? tp / (tp + fn) : null };
  };
  const baseline = data.baselineStub || [];
  const baselinePairs = new Set(baseline.map(item => pairKey(item.domains)));
  const truth = new Map(data.truth.map(item => [pairKey(item.domains), item.sameOwner]));
  const newlyFoundTrueLinks = graph.ownership.filter(item => !baselinePairs.has(pairKey(item.domains)) &&
    truth.get(pairKey(item.domains)) === true).map(item => item.domains);
  const signalGroups = {
    'shared-seller-account': graph.associations.filter(item => item.key.startsWith('seller:')),
    'shared-tracker': graph.associations.filter(item => item.key.startsWith('tracker:')),
    'corporate-registry': (data.strongSignals || []).filter(item => item.type === 'corporate-registry'),
    'audited-acquisition': (data.strongSignals || []).filter(item => item.type === 'audited-acquisition')
  };
  for (const type of ['dns', 'whois', 'certificate', 'content']) {
    signalGroups[`baseline-${type}`] = baseline.filter(item => item.type === type);
  }
  const conservative = score(graph.ownership);
  return {
    caveat: data.description,
    warning: 'Hand-authored synthetic signals and labels are not independent validation or production precision estimates.',
    baseline: { method: 'synthetic DNS/WHOIS/certificate/content-only baseline stub, not a measured implementation', ...score(baseline) },
    conservative: { method: 'only graph L3 ownership assertions', ...conservative },
    perSignal: Object.fromEntries(Object.entries(signalGroups).map(([name, pairs]) => [name, score(pairs)])),
    comparison: { newlyFoundTrueLinks, newlyFoundTrueLinkCount: newlyFoundTrueLinks.length,
      falseMergeCount: conservative.fp },
    denominators: graph.denominators,
    artifactStates: graph.artifacts.reduce((counts, item) => {
      counts[item.state] = (counts[item.state] || 0) + 1;
      return counts;
    }, {})
  };
}

if (require.main === module) console.log(JSON.stringify(evaluate(), null, 2));
module.exports = { evaluate };
