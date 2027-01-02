'use strict';

(() => {
  const form = document.getElementById('advertising-form');
  const status = document.getElementById('request-status');
  const results = document.getElementById('results');
  const submit = document.getElementById('submit-evidence');

  function safeLink(value) {
    if (typeof value !== 'string') return null;
    try {
      const url = new URL(value);
      return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }

  function renderValue(parent, value) {
    if (value !== null && typeof value === 'object') {
      const entries = Array.isArray(value) ? value.map((item, index) => [String(index + 1), item]) : Object.entries(value);
      if (!entries.length) {
        parent.appendChild(document.createTextNode(Array.isArray(value) ? 'None supplied.' : 'No details supplied.'));
        return;
      }
      const list = document.createElement('ul');
      entries.forEach(([key, item]) => {
        const li = document.createElement('li');
        const label = document.createElement('strong');
        label.textContent = `${key}: `;
        li.appendChild(label);
        renderValue(li, item);
        list.appendChild(li);
      });
      parent.appendChild(list);
      return;
    }
    const text = value === null ? 'null' : String(value);
    const href = safeLink(value);
    if (href) {
      const link = document.createElement('a');
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = text;
      parent.appendChild(link);
    } else {
      parent.appendChild(document.createTextNode(text));
    }
  }

  function selectFields(data, names) {
    const found = {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) return found;
    const sources = [data];
    for (const key of ['data', 'result', 'results']) {
      if (data[key] && typeof data[key] === 'object' && !Array.isArray(data[key])) sources.push(data[key]);
    }
    for (const source of sources) {
      for (const [key, value] of Object.entries(source)) {
        if (names.test(key) && !Object.hasOwn(found, key)) found[key] = value;
      }
    }
    return found;
  }

  function showFields(id, data, names) {
    const container = document.getElementById(id);
    container.replaceChildren();
    const selected = selectFields(data, names);
    if (Object.keys(selected).length) renderValue(container, selected);
    else container.textContent = 'Not supplied in the response.';
  }

  function showResponse(data, raw) {
    showFields('denominator', data, /denominator/i);
    showFields('artefacts', data, /artefact|artifact/i);
    showFields('evidence-levels', data, /evidence|level|^(graph|findings|associations|ownership)$/i);
    showFields('unresolved', data, /unresolved|^resolutions$/i);
    showFields('limits', data, /limit/i);
    showFields('coverage', data, /coverage|caveat|platform|^(libraries|meta|google|tiktok|linkedin)$/i);
    document.getElementById('response-json').textContent = raw;
    results.hidden = false;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const domain = document.getElementById('domain').value.trim();
    const developerDomain = document.getElementById('developer-domain').value.trim();
    if (!domain) {
      results.hidden = true;
      status.textContent = 'Enter a domain.';
      return;
    }
    const body = { domain };
    if (developerDomain) body.developerDomain = developerDomain;
    submit.disabled = true;
    results.hidden = true;
    status.textContent = 'Requesting evidence…';
    try {
      const response = await fetch('/api/staging-advertising', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const raw = await response.text();
      let data;
      let validJson = true;
      try {
        data = JSON.parse(raw);
      } catch {
        validJson = false;
        data = null;
      }
      showResponse(data, raw || '(Empty response)');
      status.textContent = response.ok
        ? (validJson ? 'Response received.' : 'Response received, but it is not valid JSON.')
        : `Request failed (HTTP ${response.status}). The response is shown below.`;
    } catch {
      status.textContent = 'Request failed. Check your connection and try again.';
    } finally {
      submit.disabled = false;
    }
  });
})();
