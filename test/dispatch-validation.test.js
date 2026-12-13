'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

for (const [workflow, confirmation] of [['census', 'RUN-CENSUS'], ['controls', 'RUN-CONTROLS']]) {
  const file = path.join(__dirname, '..', '.github', 'workflows', `guarded-${workflow}.yml`);
  const yaml = fs.readFileSync(file, 'utf8');
  const scripts = [...yaml.matchAll(/node -e '([^']+)'/g)].map(match => match[1]);
  const validator = scripts[0];
  const audit = scripts.at(-1);
  const sha = 'a'.repeat(40);

  test(`${workflow} validates dispatch before checkout or secrets`, () => {
    assert.ok(yaml.indexOf('- name: Validate dispatch') < yaml.indexOf('- uses: actions/checkout'));
    assert.ok(yaml.indexOf('- name: Validate dispatch') < yaml.indexOf('${{ secrets.'));
    assert.match(yaml, /workflow_dispatch:/);
    assert.doesNotMatch(yaml, /branches: \['(?:census|guarded-controls)\/run-\*'\]/);
    for (const [expected, actual, confirm, succeeds] of [
      [sha, sha, confirmation, true],
      [sha.slice(1), sha, confirmation, false],
      [sha.toUpperCase(), sha, confirmation, false],
      ['g'.repeat(40), sha, confirmation, false],
      [sha, 'b'.repeat(40), confirmation, false],
      [sha, sha, 'wrong', false],
      [`${sha}; echo injected`, sha, confirmation, false],
    ]) {
      const child = spawnSync(process.execPath, ['-e', validator], {
        env: { ...process.env, EXPECTED_COMMIT: expected, GITHUB_SHA: actual,
          CONFIRM: confirm, REQUIRED_CONFIRM: confirmation }, encoding: 'utf8',
      });
      assert.equal(child.status === 0, succeeds, `${expected} ${confirm}`);
      assert.doesNotMatch(child.stdout + child.stderr, /injected/);
    }
  });

  test(`${workflow} audit excludes raw invalid inputs`, t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-dispatch-audit-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const child = spawnSync(process.execPath, ['-e', audit], {
      env: { ...process.env, RUNNER_TEMP: directory, EXPECTED_COMMIT: 'private-input',
        CONFIRM: 'private-input', REQUIRED_CONFIRM: confirmation, JOB_OUTCOME: 'failure',
        GITHUB_ACTOR_ID: '123', GITHUB_WORKFLOW: 'fixture', GITHUB_RUN_ID: '42',
        GITHUB_API_URL: 'https://api.github.com', GITHUB_REPOSITORY_ID: '99',
        GITHUB_REPOSITORY: 'owner/repo' },
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const text = fs.readFileSync(path.join(directory, 'dispatch-audit.json'), 'utf8');
    assert.doesNotMatch(text, /private-input/);
    const record = JSON.parse(text);
    assert.equal(record.actorId, '123');
    assert.equal(record.expectedCommit, null);
    assert.equal(record.confirmed, false);
    assert.equal(record.outcome, 'failure');
    assert.equal(record.runUrl, 'https://api.github.com/repositories/99/actions/runs/42');
    assert.doesNotMatch(text, /owner/);
    assert.match(yaml, /retention-days: 7/);
  });
}
