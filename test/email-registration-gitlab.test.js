'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { classifyGitlabEmail } = require('../lib/email-registration-gitlab');
const { registry } = require('../lib/email-registration');

const response = (username, email) => ({ status: 'ok', data: [{ username, public_email: email }] });

for (const [username, email] of [
  ['fixture-user', 'positive-one@example.test'],
  ['second_fixture', 'positive-two@example.test'],
]) {
  test(`invented GitLab pair: ${username}; unused control remains Unknown and adapter stays held`, () => {
    const fixture = response(username, email.toUpperCase());
    const positive = classifyGitlabEmail(email, fixture);
    assert.equal(positive.status, 'found');
    assert.deepEqual(positive.data.profiles, [{ username, url: `https://gitlab.com/${username}` }]);
    const unused = classifyGitlabEmail('unused-control@example.test', fixture);
    assert.equal(unused.status, 'unknown');
    assert.equal(classifyGitlabEmail('unused-control@example.test', { status: 'ok', data: [] }).status, 'unknown');
    assert.doesNotMatch(JSON.stringify(positive) + JSON.stringify(unused), /@example\.test/i);
    assert.match(positive.reason, /not account-registration verification/);
    assert.equal(registry.find(item => item.service === 'GitLab').status, 'not_wired');
  });
}

test('GitLab blocked, rate-limited and timed-out fixtures never prove absence', () => {
  for (const httpStatus of [401, 403, 429]) {
    const result = classifyGitlabEmail('fixture@example.test', { status: 'blocked', httpStatus });
    assert.equal(result.status, 'blocked');
    assert.deepEqual(result.data, {});
  }
  assert.equal(classifyGitlabEmail('fixture@example.test', { status: 'unknown' }).status, 'unknown');
});

test('GitLab query alone, omitted email, malformed and ambiguous responses cannot prove association', () => {
  const email = 'fixture@example.test';
  for (const fixture of [
    null, { status: 'ok', data: {} }, { status: 'ok', data: [null] },
    response('fixture-user', undefined), response('fixture-user', null),
    response('fixture-user', ''), response('fixture-user', {}),
    response('fixture-user', 'different@example.test'),
    { status: 'ok', data: [{ username: 'fixture-user', public_email: email },
      { username: 'other-user', public_email: email }] },
    { status: 'unknown', data: [{ username: 'fixture-user', public_email: email }] },
  ]) {
    const result = classifyGitlabEmail(email, fixture);
    assert.equal(result.status, 'unknown');
    assert.deepEqual(result.data, {});
    assert.doesNotMatch(JSON.stringify(result), /@example\.test/);
  }
});

test('GitLab candidate validation rejects unsafe usernames and never trusts an upstream profile URL', () => {
  const email = 'fixture@example.test';
  for (const username of ['../admin', 'a/b', '-fixture', 'fixture..user', 'fixture.',
    'fixture.git', 'fixture.atom', 'a', 'a'.repeat(256), {}, null]) {
    assert.equal(classifyGitlabEmail(email, response(username, email)).status, 'unknown');
  }
  const fixture = response('fixture-user', email);
  fixture.data[0].web_url = 'https://evil.example/fixture-user';
  assert.deepEqual(classifyGitlabEmail(email, fixture).data.profiles,
    [{ username: 'fixture-user', url: 'https://gitlab.com/fixture-user' }]);
});
