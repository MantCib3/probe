#!/usr/bin/env node
'use strict';

// Source intake CLI. Run from the repo root:
//   node tools/source-intake/cli.js propose --file .local/source-intake/candidate.json
//   node tools/source-intake/cli.js test --id <id>                 (one run; repeat >= 1 hour apart, 3 runs)
//   node tools/source-intake/cli.js edit --id <id> --file fields.json
//   node tools/source-intake/cli.js rotate-controls --id <id> --file .local/source-intake/controls.json
//   node tools/source-intake/cli.js migrate-private-controls
//   node tools/source-intake/cli.js manual-only --id <id> --reason "..."
//   node tools/source-intake/cli.js show [--id <id>]                (the approval screen)
//   node tools/source-intake/cli.js approve --id <id> --approver <name> --confirm <hash12>   (humans only)
//   node tools/source-intake/cli.js reject  --id <id> --approver <name> --confirm <hash12> --reason "..."
//   node tools/source-intake/cli.js add --id <id>
// Every command accepts --root <dir> to operate on a copy of the repo (gate tests).

const fs = require('node:fs');
const path = require('node:path');
const intake = require('./intake');

const [command, ...rest] = process.argv.slice(2);
const opt = name => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const root = opt('root') ? path.resolve(opt('root')) : undefined;
const readFile = file => JSON.parse(fs.readFileSync(path.resolve(file), 'utf8').replace(/^\uFEFF/, ''));
const print = value => console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));

function readPrivateInput(file) {
  if (!file) throw new intake.IntakeError('--file is required.');
  const resolvedRoot = path.resolve(root || path.join(__dirname, '..', '..'));
  const privateDirectory = path.join(resolvedRoot, '.local', 'source-intake');
  const resolvedFile = path.resolve(file);
  const relative = path.relative(privateDirectory, resolvedFile);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
      path.dirname(relative) !== '.') {
    throw new intake.IntakeError('Control input files must be stored under the gitignored .local/source-intake directory.');
  }
  try {
    const directoryStat = fs.statSync(privateDirectory);
    const fileStat = fs.lstatSync(resolvedFile);
    if (fs.realpathSync(privateDirectory) !== privateDirectory || fs.realpathSync(resolvedFile) !== resolvedFile ||
        !directoryStat.isDirectory() || !fileStat.isFile() || fileStat.nlink !== 1 ||
        (process.platform !== 'win32' && ((directoryStat.mode & 0o077) || (fileStat.mode & 0o077))) ||
        (process.getuid && (directoryStat.uid !== process.getuid() || fileStat.uid !== process.getuid()))) {
      throw new intake.IntakeError('Control input and its directory must be private, regular files owned by this user.');
    }
  } catch (error) {
    if (error instanceof intake.IntakeError) throw error;
    throw new intake.IntakeError('Control input must exist inside the private .local/source-intake directory.');
  }
  return readFile(file);
}

async function main() {
  const id = opt('id');
  switch (command) {
    case 'propose': {
      const candidate = intake.propose({ root, input: readPrivateInput(opt('file')) });
      return print({ proposed: candidate.id, hash: candidate.hash,
        controls: { positiveCount: candidate.controls.positive.length, negativeCount: candidate.controls.negative.length },
        duplicateKey: candidate.duplicateCheck.key });
    }
    case 'edit': {
      const candidate = intake.edit({ root, id, fields: readFile(opt('file')) });
      return print({ edited: candidate.id, hash: candidate.hash, status: intake.status(candidate) });
    }
    case 'test': {
      const { candidate, run } = await intake.test({ root, id, egress: opt('egress') });
      const outcomes = {};
      for (const check of run.checks) {
        const key = `${check.role}:${check.verdict}:${check.pass ? 'pass' : 'fail'}`;
        outcomes[key] = (outcomes[key] || 0) + 1;
      }
      return print({ id: candidate.id, run: run.number, pass: run.pass, egress: run.egress, status: intake.status(candidate),
        checkCount: run.checks.length, outcomes });
    }
    case 'rotate-controls': {
      const input = readPrivateInput(opt('file'));
      const candidate = intake.rotateControls({ root, id, positiveControls: input.positiveControls });
      return print({ rotated: candidate.id, controls: {
        positiveCount: candidate.controls.positive.length,
        negativeCount: candidate.controls.negative.length,
      } });
    }
    case 'migrate-private-controls': {
      const result = intake.migratePrivateControls({ root });
      return print({ migrated: true, ...result });
    }
    case 'manual-only': {
      const candidate = intake.markManualOnly({ root, id, reason: opt('reason') });
      return print({ id: candidate.id, status: intake.status(candidate), hash: candidate.hash });
    }
    case 'show': {
      const queue = intake.loadQueue(intake.paths(root));
      const items = id ? queue.candidates.filter(item => item.id === id) : queue.candidates;
      return print(id ? items.map(intake.approvalScreen) : items.map(item => ({ id: item.id, status: intake.status(item), hash: item.hash.slice(0, 12) })));
    }
    case 'approve':
    case 'reject': {
      const candidate = intake.decide({ root, id, decision: command === 'approve' ? 'approved' : 'rejected',
        approver: opt('approver'), confirm: opt('confirm'), reason: opt('reason') });
      return print({ id: candidate.id, decision: intake.approvalScreen(candidate).decision });
    }
    case 'add': {
      const { candidate, entry, counts } = intake.add({ root, id });
      print({ added: candidate.id, entry, counts });
      return print(`Commit sites.json, the count files, and the sanitized source-intake queue: "Add source: ${entry.name}"`);
    }
    default:
      print('Usage: node tools/source-intake/cli.js <propose|test|edit|rotate-controls|migrate-private-controls|manual-only|show|approve|reject|add> [options]');
      process.exitCode = 2;
  }
}

main().catch(error => {
  console.error(error instanceof intake.IntakeError ? `REFUSED: ${error.message}` : error.stack);
  process.exitCode = 1;
});
