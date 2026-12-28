'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { FIELD_REGISTRY, FIELDS, COUNT_FIELDS, FIELD_ALLOWLIST } = require('../lib/enrichment');
const metadata = require('../profile-metadata');

test('profile field lists and count fields derive from the shared registry', () => {
  assert.deepEqual(FIELDS, Object.keys(FIELD_REGISTRY));
  assert.equal(metadata.FIELDS, FIELDS);
  assert.deepEqual([...FIELD_ALLOWLIST], FIELDS);
  assert.deepEqual([...COUNT_FIELDS], [
    'followers', 'following', 'posts', 'trustLevel', 'badgeCount', 'profileViews', 'timeRead',
  ]);
  for (const [field, spec] of Object.entries(FIELD_REGISTRY)) {
    assert.ok(spec.label && spec.kind, `${field} needs a label and kind`);
    assert.equal(COUNT_FIELDS.has(field), spec.kind === 'count');
  }
});

test('registry records the client bounds for widened fields', () => {
  assert.deepEqual(FIELD_REGISTRY.trustLevel, {
    label: 'Trust level', kind: 'count', integer: true, min: 0, max: 10,
  });
  assert.deepEqual(FIELD_REGISTRY.groups, {
    label: 'Groups', kind: 'textList', maxItems: 10, maxLength: 40, stripControls: true,
  });
  assert.equal(FIELD_REGISTRY.bio.maxLength, 1000);
  assert.equal(FIELD_REGISTRY.links.maxItems, 12);
  assert.equal(FIELD_REGISTRY.title.maxLength, 80);
  assert.deepEqual(FIELD_REGISTRY.keybaseProofs, {
    label: 'Keybase proofs (public claims)', kind: 'keybaseProofs', maxItems: 12, maxLength: 80,
  });
});
