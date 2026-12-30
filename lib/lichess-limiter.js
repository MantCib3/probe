'use strict';

const MAX_QUEUE = 64;
const INTERVAL_MS = 250;
const MAX_TIMER_MS = 2147483647;
let active = false;
let nextAt = 0;
let timer = null;
let consecutiveLimits = 0;
const queue = [];

function isLichess(site) {
  return site?.name === 'Lichess' && site.url === 'https://lichess.org/@/{}' &&
    site.checkUrl === 'https://lichess.org/api/user/{}' && !site.apiUrl;
}

function pump() {
  if (active || !queue.length) return;
  const wait = nextAt - Date.now();
  if (wait > 0) {
    timer = setTimeout(() => { timer = null; pump(); }, Math.min(wait, MAX_TIMER_MS));
    return;
  }
  const item = queue.shift();
  item.signal?.removeEventListener('abort', item.abort);
  active = true;
  nextAt = Math.max(nextAt, Date.now() + INTERVAL_MS);
  Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => {
    active = false;
    pump();
  });
}

function schedule(task, signal) {
  if (signal?.aborted || queue.length >= MAX_QUEUE) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const item = { task, signal, resolve, reject };
    item.abort = () => {
      const index = queue.indexOf(item);
      if (index < 0) return;
      queue.splice(index, 1);
      signal.removeEventListener('abort', item.abort);
      resolve(null);
      if (!queue.length && timer) { clearTimeout(timer); timer = null; }
    };
    signal?.addEventListener('abort', item.abort, { once: true });
    queue.push(item);
    pump();
  });
}

function observe(status, retryAfterMs) {
  if (retryAfterMs > 0) nextAt = Math.max(nextAt, Date.now() + retryAfterMs);
  if (status === 429) {
    consecutiveLimits = Math.min(consecutiveLimits + 1, 6);
    const backoff = Math.min(30000, 1000 * (2 ** (consecutiveLimits - 1)));
    nextAt = Math.max(nextAt, Date.now() + Math.max(retryAfterMs, backoff + Math.floor(Math.random() * 250)));
  } else if (status >= 200 && status < 400) {
    consecutiveLimits = 0;
  }
}

module.exports = { isLichess, schedule, observe };
