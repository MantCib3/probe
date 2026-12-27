'use strict';

const { isStagingDeployment } = require('../config');

function unavailableOutsideStaging(res) {
  if (isStagingDeployment()) return false;
  res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'Unavailable.' }));
  return true;
}

module.exports = { unavailableOutsideStaging };
