'use strict';

const fs = require('node:fs');
const path = require('node:path');

const WINDOW_MS = 60 * 60 * 1000;
const MAX_HOURLY_REQUESTS = 800;
const MAX_HOST_REQUESTS = 6;
const MAX_CLOCK_DRIFT_MS = 2000;
const MAX_SEND_DELAY_MS = 5000;

function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function systemBootId() {
  const id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error('Invalid system boot identity');
  }
  return id;
}

function failure(code, cause) {
  return Object.assign(new Error(code, { cause }), { code });
}

function validatePath(file, mustExist) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file) {
    throw new Error('Budget path must be an absolute, normalized path');
  }
  const directory = path.dirname(file);
  if (fs.realpathSync(directory) !== directory) throw new Error('Budget directory must not contain symlinks');
  const dir = fs.statSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) || (process.getuid && dir.uid !== process.getuid())) {
    throw new Error('Budget directory must be private and owned by the service user');
  }
  if (!mustExist) return;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) ||
      (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('Budget file must be a private, singly linked regular file');
  }
  return stat;
}

function database(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = EXTRA;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function initializeBudget(file, campaignLimit) {
  if (!Number.isSafeInteger(campaignLimit) || campaignLimit < 1) {
    throw new Error('Campaign request limit must be a positive safe integer');
  }
  validatePath(file, false);
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const db = database(file);
  try {
    db.exec(`PRAGMA journal_mode = DELETE;
      BEGIN IMMEDIATE;
      CREATE TABLE budget (id INTEGER PRIMARY KEY CHECK (id = 1), campaign_limit INTEGER NOT NULL,
        last_at INTEGER NOT NULL, boot_id TEXT, anchor_at INTEGER, anchor_tick INTEGER);
      CREATE TABLE reservations (id INTEGER PRIMARY KEY, host TEXT NOT NULL, reserved_at INTEGER NOT NULL);
      CREATE INDEX reservations_time ON reservations(reserved_at);
      CREATE INDEX reservations_host_time ON reservations(host, reserved_at);
      PRAGMA user_version = 1;`);
    db.prepare('INSERT INTO budget (id, campaign_limit, last_at) VALUES (1, ?, 0)').run(campaignLimit);
    db.exec('COMMIT;');
  } finally {
    db.close();
  }
  const dirFd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}

function openBudget(file, { now = Date.now, tick = monotonicMs, bootId = systemBootId } = {}) {
  const initial = validatePath(file, true);
  const checkFile = () => {
    const current = validatePath(file, true);
    if (current.dev !== initial.dev || current.ino !== initial.ino) throw new Error('Budget file was replaced');
  };
  const reserve = host => {
    if (typeof host !== 'string' || !host || host !== host.toLowerCase() || host.endsWith('.')) {
      throw failure('staging_guard_budget_unavailable');
    }
    let db;
    let inTransaction = false;
    try {
      checkFile();
      db = database(file);
      checkFile();
      db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
          db.prepare('PRAGMA user_version').get().user_version !== 1 ||
          db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') {
        throw new Error('Invalid budget database');
      }
      const state = db.prepare('SELECT campaign_limit, last_at, boot_id, anchor_at, anchor_tick FROM budget WHERE id = 1').get();
      const current = now();
      const sendBy = current + MAX_SEND_DELAY_MS;
      const monotonic = tick();
      const boot = bootId();
      if (!state || !Number.isSafeInteger(state.campaign_limit) || state.campaign_limit < 1 ||
          !Number.isSafeInteger(state.last_at) || !Number.isSafeInteger(current) ||
          !Number.isSafeInteger(sendBy) || current <= 0 ||
          !Number.isSafeInteger(monotonic) || monotonic < 0 || typeof boot !== 'string' || !boot ||
          current < state.last_at) {
        throw new Error('Invalid budget state or clock moved backwards');
      }
      if (state.last_at === 0) {
        if (state.boot_id !== null || state.anchor_at !== null || state.anchor_tick !== null ||
            db.prepare('SELECT COUNT(*) AS count FROM reservations').get().count !== 0) {
          throw new Error('Invalid unanchored budget');
        }
      } else if (state.boot_id !== boot || !Number.isSafeInteger(state.anchor_at) ||
          !Number.isSafeInteger(state.anchor_tick) || monotonic < state.anchor_tick ||
          Math.abs((current - state.anchor_at) - (monotonic - state.anchor_tick)) > MAX_CLOCK_DRIFT_MS) {
        throw new Error('System boot changed or clock diverged');
      }
      const counts = db.prepare(`SELECT COUNT(*) AS campaign,
        COUNT(*) FILTER (WHERE reserved_at > ?) AS hourly,
        COUNT(*) FILTER (WHERE reserved_at > ? AND host = ?) AS host
        FROM reservations`).get(current - WINDOW_MS - 2 * MAX_CLOCK_DRIFT_MS,
        current - WINDOW_MS - 2 * MAX_CLOCK_DRIFT_MS, host);
      if (counts.campaign >= state.campaign_limit || counts.hourly >= MAX_HOURLY_REQUESTS ||
          counts.host >= MAX_HOST_REQUESTS) throw failure('staging_guard_request_cap');
      db.prepare('INSERT INTO reservations (host, reserved_at) VALUES (?, ?)').run(host, sendBy);
      if (state.last_at === 0) {
        db.prepare('UPDATE budget SET last_at = ?, boot_id = ?, anchor_at = ?, anchor_tick = ? WHERE id = 1')
          .run(current, boot, current, monotonic);
      } else {
        db.prepare('UPDATE budget SET last_at = ? WHERE id = 1').run(current);
      }
      checkFile();
      db.exec('COMMIT');
      inTransaction = false;
      return { reservedAt: current, sendBy };
    } catch (error) {
      let cause = error;
      if (inTransaction) {
        try { db.exec('ROLLBACK'); }
        catch (rollbackError) { cause = new AggregateError([error, rollbackError], 'Budget rollback failed'); }
      }
      if (cause === error && error.code === 'staging_guard_request_cap') throw error;
      throw failure('staging_guard_budget_unavailable', cause);
    } finally {
      if (db) db.close();
    }
  };
  const status = () => {
    let db;
    try {
      checkFile();
      db = database(file);
      checkFile();
      const state = db.prepare(`SELECT campaign_limit AS requestLimit,
        (SELECT COUNT(*) FROM reservations) AS used FROM budget WHERE id = 1`).get();
      if (!state || !Number.isSafeInteger(state.requestLimit) || state.requestLimit < 1 ||
          !Number.isSafeInteger(state.used) || state.used < 0 || state.used > state.requestLimit) {
        throw new Error('Invalid budget counters');
      }
      checkFile();
      return { ...state, remaining: state.requestLimit - state.used };
    } catch (error) {
      throw failure('staging_guard_budget_unavailable', error);
    } finally {
      if (db) db.close();
    }
  };
  return { reserve, status };
}

if (require.main === module) {
  const [action, file, limit] = process.argv.slice(2);
  try {
    if (action !== 'init' || !/^[1-9]\d*$/.test(limit || '')) {
      throw new Error('Usage: node tools/guarded-census-budget.js init /absolute/private/path REQUEST_LIMIT');
    }
    initializeBudget(file, Number(limit));
    console.log('Guarded census budget initialized.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { initializeBudget, openBudget };
