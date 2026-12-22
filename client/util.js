/* ── Security helpers ────────────────────────────────────────────────── */
function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(url) {
  try {
    const text = String(url == null ? '' : url);
    if (!text || /[\s\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(text)) return '#';
    const u = new URL(text);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '#';
    if (u.username || u.password) return '#';
    return u.href;
  } catch (_) { return '#'; }
}

function sanitizeRichHtml(html) {
  const maxBytes = 100 * 1024;
  const raw = String(html == null ? '' : html);
  if (new Blob([raw]).size > maxBytes) return null;
  const text = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  if (!text) return '';
  const template = document.createElement('template');
  template.innerHTML = text;
  const allowed = new Set(['B', 'STRONG', 'U', 'UL', 'OL', 'LI', 'BR', 'DIV', 'P']);
  const blocked = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED']);
  [...template.content.querySelectorAll('*')].forEach(element => {
    if (blocked.has(element.tagName)) {
      element.remove();
      return;
    }
    if (!allowed.has(element.tagName)) {
      element.replaceWith(...element.childNodes);
      return;
    }
    [...element.attributes].forEach(attribute => element.removeAttribute(attribute.name));
  });

  const output = template.innerHTML;
  return new Blob([output]).size <= maxBytes ? output : null;
}

function mdText(value) {
  return stripControls(value, 10000).replace(/\r\n?|\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/[*_{}\[\]()#+\-.!|<>&]/g, match => `\\${match}`);
}

function mdUrl(value) {
  const safe = safeUrl(value);
  return safe === '#' ? '[url withheld]' : safe;
}

function stripControls(value, limit = 1000) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\r\n?/g, '\n')
    .slice(0, limit);
}

function encodePlainText(value) {
  return escHtml(stripControls(value, 100000));
}

function decodePlainText(value) {
  try {
    const textarea = document.createElement('textarea');
    textarea.innerHTML = String(value || '');
    return stripControls(textarea.value, 100000);
  } catch (_) {
    return stripControls(String(value || '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'").replace(/&amp;/g, '&'), 100000);
  }
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime());
}

function safeImageMime(mimeType) {
  return mimeType === 'image/png' || mimeType === 'image/jpeg' ? mimeType : null;
}

function validBase64(value, maxBytes = 2 * 1024 * 1024) {
  if (typeof value !== 'string' || !value) return false;
  if (value.length > Math.ceil(maxBytes * 4 / 3) + 4) return false;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
  return value.length % 4 === 0;
}

function safeFilenameSlug(value, fallback = 'export') {
  const slug = String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || fallback;
}

/* ── Validation ──────────────────────────────────────────────────────── */
function validateUsername(val) {
  if (!val)                   return 'Please enter a username.';
  if (val.length > 50)        return 'Username must be 50 characters or fewer.';
  if (!/^[a-zA-Z0-9._\-]+$/.test(val)) return 'Username may only contain letters, numbers, dots, hyphens, and underscores.';
  return null;
}
function validateName(val) {
  if (!val || val.trim().length < 2) return 'Please enter a full name.';
  if (val.trim().length > 80)        return 'Name must be 80 characters or fewer.';
  if (!/^[a-zA-Z][a-zA-Z '\-.]+$/.test(val.trim())) return 'Name may only contain letters, spaces, hyphens, apostrophes, and dots.';
  return null;
}

function validateEmail(val) {
  if (!val) return 'Please enter an email address.';
  if (val.length > 254) return 'Email must be 254 characters or fewer.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim())) return 'Please enter a valid email address.';
  return null;
}

function validatePhone(val) {
  if (!val) return 'Please enter a phone number.';
  const normalized = String(val).replace(/[\s().-]/g, '');
  if (!/^\+?[0-9]{7,15}$/.test(normalized)) {
    return 'Use a valid phone format (7-15 digits, optional leading +).';
  }
  return null;
}

function validateDomain(val) {
  if (!val) return 'Please enter a domain.';
  const cleaned = String(val).trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  if (cleaned.length > 253) return 'Domain must be 253 characters or fewer.';
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(cleaned)) {
    return 'Use a valid domain like example.com.';
  }
  return null;
}
