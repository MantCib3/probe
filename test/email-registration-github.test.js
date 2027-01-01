'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { githubEmailCandidates, classifyGithubEmail } = require('../lib/email-registration-github');

const search = (login = 'fixture-user') => ({ status: 'ok', data: {
  incomplete_results: false, total_count: 1, items: [{ login }],
} });

for (const [login, email] of [
  ['fixture-user', 'positive-one@example.test'],
  ['second-fixture', 'positive-two@example.test'],
]) {
  test(`synthetic paired public association: ${login}; unused control remains Unknown`, () => {
    const profile = { status: 'ok', data: { login, email: email.toUpperCase() } };
    const positive = classifyGithubEmail(email, search(login), [profile]);
    assert.equal(positive.status, 'found');
    assert.deepEqual(positive.data.profiles, [{ login, url: `https://github.com/${login}` }]);
    assert.match(positive.reason, /does not establish ownership/);
    const unused = classifyGithubEmail('unused-control@example.test', search(login), [profile]);
    assert.equal(unused.status, 'unknown');
    assert.deepEqual(unused.data, {});
    assert.doesNotMatch(JSON.stringify(positive) + JSON.stringify(unused), /@example\.test/i);
  });
}

test('private email, malformed profiles and wrong returned user never prove absence or association', () => {
  for (const profile of [null, {}, { login: 'fixture-user', email: null },
    { login: 'different-user', email: 'positive-one@example.test' },
    { login: 'fixture-user', email: {} }]) {
    const result = classifyGithubEmail('positive-one@example.test', search(), [{ status: 'ok', data: profile }]);
    assert.equal(result.status, 'unknown');
    assert.deepEqual(result.data, {});
  }
});

test('blocked search and profile verification take precedence over any partial positive', () => {
  const email = 'positive-one@example.test';
  const profile = { status: 'ok', data: { login: 'fixture-user', email } };
  assert.equal(classifyGithubEmail(email, { status: 'blocked' }, []).status, 'blocked');
  const two = search();
  two.data.items.push({ login: 'other-fixture' });
  two.data.total_count = 2;
  const result = classifyGithubEmail(email, two, [profile, { status: 'blocked' }]);
  assert.equal(result.status, 'blocked');
  assert.equal(result.truncated, true);
  assert.equal(result.data.profiles.length, 1);
});

test('timeout, rate-limited transport, incomplete and malformed search are not negative results', () => {
  for (const response of [
    { status: 'unknown' }, { status: 'blocked' },
    { status: 'ok', data: {} },
    { status: 'ok', data: { ...search().data, incomplete_results: true } },
    { status: 'ok', data: { ...search().data, total_count: -1 } },
  ]) {
    assert.equal(githubEmailCandidates(response).length, 0);
    assert.ok(['unknown', 'blocked'].includes(classifyGithubEmail('fixture@example.test', response, []).status));
  }
  const empty = { status: 'ok', data: { incomplete_results: false, total_count: 0, items: [] } };
  assert.equal(classifyGithubEmail('unused@example.test', empty, []).status, 'unknown');
});

test('candidate parsing bounds profile requests and rejects injected handles', () => {
  const response = search();
  response.data.items = [{ login: '../admin' }, ...Array.from({ length: 20 }, (_, i) => ({ login: `fixture-${i}` }))];
  assert.equal(githubEmailCandidates(response).length, 4);
  assert.equal(githubEmailCandidates(response).some(item => item.login === '../admin'), false);
});
