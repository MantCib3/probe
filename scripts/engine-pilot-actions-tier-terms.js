'use strict';

const { closeSetup } = require('../lib/engine-pilot-tier-classify');
const { loadTermsSetup, runTermsReview } = require('../lib/engine-pilot-tier-terms');

async function main(phase = process.argv[2], env = process.env) {
  if (!['prepare', 'run'].includes(phase)) throw new Error('Invalid terms review phase');
  const setup = loadTermsSetup(env, phase === 'prepare');
  try {
    if (phase === 'prepare') {
      console.log('Offline terms review preparation completed.');
    } else {
      const result = await runTermsReview(setup);
      console.log(`Terms evidence collected for ${result.results.length} candidates; all require review.`);
    }
  } finally {
    closeSetup(setup);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-actions-tier-terms] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
