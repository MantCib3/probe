'use strict';

const { registry, registryCoverage } = require('../email-registration');
const { unavailableOutsideStaging } = require('./staging-gate');

function handleEmailRegistration(req, res, url) {
  if (unavailableOutsideStaging(res)) return;
  if (req.method !== 'GET' || url.search) {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ error: 'Invalid request.' }));
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });
  const send = payload => res.write(`data: ${JSON.stringify(payload)}\n\n`);
  send({ type: 'coverage', ...registryCoverage() });
  for (const module of registry) send({ type: 'module', ...module });
  send({ type: 'done' });
  res.end();
}

module.exports = { handleEmailRegistration };
