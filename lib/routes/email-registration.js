'use strict';

const { registry } = require('../email-registration');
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
  send({ type: 'coverage', registered: registry.length, enabled: 0, verified: 0,
    attempted: 0, completed: 0, blocked: 0, notWired: registry.length });
  for (const module of registry) send({ type: 'module', ...module });
  send({ type: 'done' });
  res.end();
}

module.exports = { handleEmailRegistration };
