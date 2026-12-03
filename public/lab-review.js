'use strict';

const $ = id => document.getElementById(id);
const FIELD_LABELS = { picture: 'Picture', name: 'Name', bio: 'Bio', location: 'Location', links: 'Links', joined: 'Joined', followers: 'Followers',
  following: 'Following', posts: 'Posts / activity', verified: 'Verified', accountId: 'Account ID', lastActive: 'Last active', contactEmail: 'Public email' };
const STATUS_TEXT = { found: 'Exists', not_found: "Doesn't exist", unsure: "Can't tell" };
let items = [];
let index = 0;
let fieldVerdicts = {};
let shownId = null;
const history = [];

// Draft marks (field toggles + note) kept in localStorage so a browser-back
// reload never loses in-progress work. Keyed per candidate id. The server
// review, when present, is the source of truth; the draft only fills in
// what the server does not already have, so a reloaded page shows the
// saved marks instead of forgetting them.
const DRAFT_PREFIX = 'probe-review-draft:';
function draftKey(id) { return DRAFT_PREFIX + id; }
function loadDraft(id) {
  try { return JSON.parse(localStorage.getItem(draftKey(id)) || 'null'); } catch (_) { return null; }
}
function saveDraft() {
  const item = items[index];
  if (!item) return;
  const draft = { fields: fieldVerdicts, note: $('note').value };
  try {
    if (Object.keys(draft.fields).length || draft.note) localStorage.setItem(draftKey(item.id), JSON.stringify(draft));
    else localStorage.removeItem(draftKey(item.id));
  } catch (_) { /* storage unavailable; in-memory state still works */ }
}
function clearDraft(id) { try { localStorage.removeItem(draftKey(id)); } catch (_) {} }
function hasUnsavedDraft() {
  const item = items[index];
  if (!item) return false;
  const draft = loadDraft(item.id);
  return Boolean(draft && (Object.keys(draft.fields || {}).length || draft.note));
}

function text(node, value) { node.textContent = value == null ? '' : String(value); }

function safeHttpUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null; } catch (_) { return null; }
}

function renderValue(cell, field, value) {
  if (field === 'picture' && safeHttpUrl(value)) {
    const img = document.createElement('img');
    img.src = safeHttpUrl(value);
    img.alt = 'Extracted picture';
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    cell.append(img);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(link => {
      const href = safeHttpUrl(link);
      const a = document.createElement(href ? 'a' : 'span');
      if (href) { a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      text(a, link);
      cell.append(a, document.createElement('br'));
    });
    return;
  }
  text(cell, value);
}

function render() {
  const item = items[index];
  $('card').hidden = !item;
  $('empty').hidden = Boolean(item);
  $('back').disabled = history.length === 0;
  if (!item) return;
  if (item.id !== shownId) {
    const draft = loadDraft(item.id);
    fieldVerdicts = { ...(item.review?.fields || {}), ...(draft?.fields || {}) };
    shownId = item.id;
    $('note').value = draft?.note ?? item.review?.note ?? '';
  }
  text($('site'), item.site);
  text($('username'), item.username);
  const href = safeHttpUrl(item.profileUrl);
  $('open').hidden = !href;
  if (href) $('open').href = href;
  $('why').classList.toggle('done', Boolean(item.review));
  text($('why'), item.review
    ? `Already reviewed: ${STATUS_TEXT[item.review.label]}${item.review.note ? ' — ' + item.review.note : ''}. Choose again to change it.`
    : item.priority.reason);
  const others = item.otherReviews || [];
  $('also').hidden = others.length === 0;
  text($('also'), others.length ? `Same username already reviewed on ${others.map(o => `${o.site} (${STATUS_TEXT[o.label]})`).join(', ')} — this is a different site.` : '');
  text($('proposed'), STATUS_TEXT[item.proposedLabel] || item.proposedLabel);
  const latest = item.latest;
  text($('probe'), latest ? `${latest.status}${latest.reasons?.length ? ' (' + latest.reasons.join(', ') + ')' : ''} · ${latest.network || ''} · ${latest.checkedAt?.slice(0, 10) || ''}` : 'Not checked yet');
  text($('origins'), (item.origins || []).join(', ') + (item.evidence?.length ? ' — ' + item.evidence[item.evidence.length - 1] : ''));
  const table = $('fields');
  table.replaceChildren();
  const profile = latest?.profile || {};
  const fields = Object.keys(FIELD_LABELS).filter(field => profile[field] !== undefined);
  $('fields-wrap').hidden = fields.length === 0;
  for (const field of fields) {
    const row = table.insertRow();
    const k = row.insertCell(); k.className = 'k'; text(k, FIELD_LABELS[field]);
    const v = row.insertCell(); v.className = 'v'; renderValue(v, field, profile[field]);
    const c = row.insertCell(); c.className = 'c';
    for (const verdict of ['ok', 'wrong']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `toggle ${verdict}${fieldVerdicts[field] === verdict ? ' on' : ''}`;
      text(button, verdict === 'ok' ? '✓ right' : '✗ wrong');
      button.addEventListener('click', () => {
        fieldVerdicts[field] = fieldVerdicts[field] === verdict ? undefined : verdict;
        if (!fieldVerdicts[field]) delete fieldVerdicts[field];
        saveDraft();
        render();
      });
      c.append(button, ' ');
    }
  }
  text($('position'), `${index + 1} of ${items.length}`);
}

async function load() {
  $('error').hidden = true;
  const params = new URLSearchParams({ status: $('status').value });
  if ($('origin').value) params.set('origin', $('origin').value);
  const response = await fetch(`/lab/api/review?${params}`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Could not load reviews (HTTP ${response.status}).`);
  items = data.items;
  index = 0;
  text($('counts'), `${data.counts.pending} need review · ${data.counts.reviewed} reviewed · ${data.counts.total} total${data.counts.fields ? ` · ${data.counts.fields} with new details` : ''}`);
  if ($('origin').options.length === 1) {
    for (const origin of data.origins) $('origin').add(new Option(origin, origin));
  }
  render();
}

async function decide(label) {
  const item = items[index];
  if (!item) return;
  $('error').hidden = true;
  let response;
  let data = {};
  try {
    response = await fetch(`/lab/api/review/${encodeURIComponent(item.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, fields: fieldVerdicts, note: $('note').value }),
    });
    data = await response.json().catch(() => ({}));
  } catch (error) {
    data = { error: `Could not reach the review server (${error.message}).` };
  }
  if (!response || !response.ok) {
    $('error').hidden = false;
    text($('error'), data.error || `Could not save (HTTP ${response ? response.status : 'error'}).`);
    return;
  }
  const wasPending = !item.review;
  const updated = { ...item, review: data.candidate.review };
  clearDraft(item.id);
  history.push(updated);
  if ($('status').value === 'pending' || $('status').value === 'fields') items.splice(index, 1);
  else { items[index] = updated; index++; }
  if (index >= items.length) index = Math.max(0, items.length - 1);
  shownId = null;
  render();
  const counts = $('counts').textContent.match(/^(\d+) need review · (\d+) reviewed · (\d+)/);
  if (counts && wasPending) text($('counts'), `${counts[1] - 1} need review · ${Number(counts[2]) + 1} reviewed · ${counts[3]} total`);
}

function skip() {
  if (!items[index]) return;
  history.push(items[index]);
  index = (index + 1) % Math.max(items.length, 1);
  shownId = null;
  render();
}

function back() {
  const previous = history.pop();
  if (!previous) return;
  const existing = items.findIndex(item => item.id === previous.id);
  if (existing !== -1) { index = existing; items[existing] = previous; }
  else items.splice(index, 0, previous);
  shownId = null;
  render();
}

document.querySelectorAll('.actions [data-label]').forEach(button => button.addEventListener('click', () => decide(button.dataset.label)));
$('skip').addEventListener('click', skip);
$('back').addEventListener('click', back);
$('note').addEventListener('input', saveDraft);
$('status').addEventListener('change', () => { history.length = 0; load().catch(showError); });
$('origin').addEventListener('change', () => { history.length = 0; load().catch(showError); });
window.addEventListener('beforeunload', event => { if (hasUnsavedDraft()) event.preventDefault(); });
document.addEventListener('keydown', event => {
  if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'A'].includes(event.target.tagName)) {
    if (event.key === 'Escape') event.target.blur();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === '1') decide('found');
  else if (key === '2') decide('not_found');
  else if (key === '3') decide('unsure');
  else if (key === 's') skip();
  else if (key === 'b' || key === 'arrowleft') back();
  else if (key === 'o' && !$('open').hidden) window.open($('open').href, '_blank', 'noopener');
});

function showError(error) { $('error').hidden = false; text($('error'), error.message); }
load().catch(showError);
