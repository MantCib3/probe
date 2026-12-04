'use strict';

const TWO_LEVEL_TLDS = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'ne', 'or']);

function registrableDomain(hostname) {
  const labels = String(hostname).toLowerCase().split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const second = labels[labels.length - 2];
  const shortTld = labels[labels.length - 1].length === 2;
  return labels.slice(shortTld && TWO_LEVEL_TLDS.has(second) ? -3 : -2).join('.');
}

module.exports = { registrableDomain };
