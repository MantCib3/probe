'use strict';

function unavailableOutsideStaging(res) {
  if (process.env.PROBE_STAGING === '1') return false;
  res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'Unavailable.' }));
  return true;
}

module.exports = { unavailableOutsideStaging };
