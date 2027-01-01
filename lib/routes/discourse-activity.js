'use strict';

const { getClientIp, readBody } = require('../request');
const { reservePublicAux, verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');
const { fetchDiscourseActivity } = require('../discourse-activity');
const { fetchRedditActivity } = require('../reddit-activity');
const { fetchGithubActivity } = require('../github-activity');
const { fetchHackerNewsActivity } = require('../hackernews-activity');
const { fetchStackOverflowActivity, unknownResult: stackOverflowUnknown } = require('../stackoverflow-activity');

const PATH = '/api/discourse-activity';
const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

// Every failure shares one body: a site-specific reason would reveal, by its absence,
// which accounts are suppressed (suppression is checked before the site is contacted).
const UNAVAILABLE = 'Public activity is unavailable. The site may be blocking or limiting requests, or this profile cannot be looked up. This does not mean the account has no posts.';

function respond(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, HEADERS);
  res.end(JSON.stringify(body));
}

async function handleDiscourseActivity(req, res, {
  fetchActivity = (input, options) => {
    if (input.sourceId === 'Reddit') return fetchRedditActivity(input, options);
    if (input.sourceId === 'GitHub') return fetchGithubActivity(input, options);
    if (input.sourceId === 'Hacker News') return fetchHackerNewsActivity(input, options);
    if (['Stack Overflow', 'StackOverflow'].includes(input.sourceId)) return fetchStackOverflowActivity(input, options);
    return fetchDiscourseActivity(input, options);
  },
  reserve = reservePublicAux,
  verify = verifyTurnstile,
} = {}) {
  const ip = getClientIp(req);
  const reservation = reserve(ip, PATH);
  if (!reservation.ok) return respond(res, 429, { error: 'Request limit reached.' });
  res.once('finish', reservation.release);
  res.once('close', reservation.release);

  let body;
  try { body = JSON.parse(await readBody(req, 8192)); }
  catch (_) {
    reservation.refund();
    return respond(res, 400, { error: 'Invalid request.' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.sourceId !== 'string' || typeof body.username !== 'string' ||
      typeof body.profileUrl !== 'string' || typeof body.cfToken !== 'string') {
    reservation.refund();
    return respond(res, 400, { error: 'Invalid request.' });
  }
  let valid = false;
  try { valid = await verify(body.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true }); }
  catch (_) { /* Fail closed without exposing verification details. */ }
  if (!valid || res.destroyed || res.writableEnded) {
    reservation.refund();
    return respond(res, 403, { error: 'Security check failed.' });
  }

  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const load = () => fetchActivity({
      sourceId: body.sourceId, username: body.username, profileUrl: body.profileUrl,
    }, { signal: controller.signal });
    let result;
    try { result = await load(); }
    catch (error) {
      // The first lookup per site only caches its robots policy; continue under that policy once.
      if (error?.code !== 'ROBOTS_READY' || controller.signal.aborted) throw error;
      result = await load();
    }
    respond(res, 200, result);
  } catch (error) {
    if (['Stack Overflow', 'StackOverflow'].includes(body.sourceId)) {
      return respond(res, 200, stackOverflowUnknown(body));
    }
    if (error?.code === 'ROBOTS_READY') {
      return respond(res, 409, { error: 'Public access policy checked. Request activity again to continue.' });
    }
    respond(res, 503, { error: UNAVAILABLE });
  }
}

module.exports = { PATH, handleDiscourseActivity };
