'use strict';

const { getClientIp, readBody } = require('../request');
const { reservePublicAux, verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');
const { fetchDiscourseActivity } = require('../discourse-activity');
const { fetchRedditActivity } = require('../reddit-activity');
const { eliteSurfaceEnabled } = require('./elite-access');
const { MAX_ACTIONS, MAX_CLUES, HOST_REQUESTS_PER_HOUR } = require('../discourse-activity');
const { MAX_ITEMS, HOST_REQUESTS_PER_HOUR: REDDIT_HOST_REQUESTS_PER_HOUR } = require('../reddit-activity');

const PATH = '/api/discourse-activity';
const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const LANE = 'discourse-activity';
function capsFor(sourceId) {
  return String(sourceId || '') === 'Reddit'
    ? { requests: 2, hostRequestsPerHour: REDDIT_HOST_REQUESTS_PER_HOUR, items: MAX_ITEMS }
    : { requests: 2, hostRequestsPerHour: HOST_REQUESTS_PER_HOUR, actions: MAX_ACTIONS, clues: MAX_CLUES };
}

function respond(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, HEADERS);
  res.end(JSON.stringify(body));
}

async function handleDiscourseActivity(req, res, {
  fetchActivity = (input, options) => input.sourceId === 'Reddit'
    ? fetchRedditActivity(input, options) : fetchDiscourseActivity(input, options),
  reserve = reservePublicAux,
  verify = verifyTurnstile,
  eliteAccess = null,
} = {}) {
  if (!eliteSurfaceEnabled()) return respond(res, 404, { error: 'Unavailable.' });

  let body = null, invalidBody = false;
  const ip = getClientIp(req);
  const reservation = reserve(ip, PATH);
  const token = req.headers?.['x-probe-elite-token'];
  const begin = async (target, caps) => {
    try { return await eliteAccess?.beginAttempt({ token, lane: LANE, target, caps }); }
    catch (_) { return { unavailable: true }; }
  };
  if (!reservation.ok) {
    const attempt = await begin(null, {});
    if (!attempt || attempt.unavailable) return respond(res, 503, { error: 'Elite access is unavailable.' });
    if (attempt.denied) return respond(res, 403, { error: 'Elite access required.' });
    let recorded;
    try { recorded = await attempt.finish('denied', 'rate_limited', null, {}); }
    catch (_) { recorded = { unavailable: true }; }
    return respond(res, recorded?.unavailable ? 503 : recorded?.denied ? 403 : 429,
      { error: recorded?.unavailable ? 'Elite access is unavailable.'
        : recorded?.denied ? 'Elite access required.' : 'Request limit reached.' });
  }
  res.once('finish', reservation.release);
  res.once('close', reservation.release);
  try { body = JSON.parse(await readBody(req, 8192)); }
  catch (_) { invalidBody = true; }
  const target = typeof body?.username === 'string' ? body.username : null;
  const caps = capsFor(body?.sourceId);
  const attempt = await begin(target, caps);
  if (!attempt || attempt.unavailable) {
    reservation.refund();
    return respond(res, 503, { error: 'Elite access is unavailable.' });
  }
  if (attempt.denied) {
    reservation.refund();
    return respond(res, 403, { error: 'Elite access required.' });
  }
  const finish = async (outcome, reason, target = typeof body?.username === 'string' ? body.username : null,
    caps = capsFor(body?.sourceId)) => {
    try { return await attempt.finish(outcome, reason, target, caps); }
    catch (_) { return { unavailable: true }; }
  };
  const deny = async (status, error, reason, refund = false) => {
    const recorded = await finish('denied', reason);
    if (refund) reservation?.refund();
    return respond(res, recorded?.unavailable ? 503 : recorded?.denied ? 403 : status,
      { error: recorded?.unavailable ? 'Elite access is unavailable.'
        : recorded?.denied ? 'Elite access required.' : error });
  };

  if (invalidBody) return deny(400, 'Invalid request.', 'invalid_request', true);
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.sourceId !== 'string' || typeof body.username !== 'string' ||
      typeof body.profileUrl !== 'string' || typeof body.cfToken !== 'string') {
    return deny(400, 'Invalid request.', 'invalid_request', true);
  }
  let valid = false;
  try { valid = await verify(body.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true }); }
  catch (_) { /* Fail closed without exposing verification details. */ }
  if (!valid || res.destroyed || res.writableEnded) {
    return deny(403, 'Security check failed.', 'turnstile_denied', true);
  }
  const audited = await finish('allowed', 'approved');
  if (audited?.unavailable) {
    reservation.refund();
    return respond(res, 503, { error: 'Elite access is unavailable.' });
  }
  if (audited?.denied) {
    reservation.refund();
    return respond(res, 403, { error: 'Elite access required.' });
  }

  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const result = await fetchActivity({
      sourceId: body.sourceId, username: body.username, profileUrl: body.profileUrl,
    }, { signal: controller.signal });
    respond(res, 200, result);
  } catch (error) {
    if (error?.code === 'ROBOTS_READY') {
      return respond(res, 409, { error: 'Public access policy checked. Request activity again to continue.' });
    }
    respond(res, 503, { error: 'Public activity is unavailable for this profile.' });
  }
}

module.exports = { PATH, handleDiscourseActivity };
