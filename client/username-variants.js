'use strict';

(function () {
  function usernameVariants(username) {
    if (typeof username !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(username)) return [];

    const separators = '._-';
    const leading = /^[._-]/.test(username);
    const trailing = /[._-]$/.test(username);
    const consecutive = /[._-]{2}/.test(username);
    const variants = [];
    const seen = new Set([username.toLowerCase()]);
    function add(value) {
      if (variants.length >= 24 || !/^[A-Za-z0-9._-]{1,64}$/.test(value) ||
          (!leading && /^[._-]/.test(value)) || (!trailing && /[._-]$/.test(value)) ||
          (!consecutive && /[._-]{2}/.test(value)) || seen.has(value.toLowerCase())) return;
      seen.add(value.toLowerCase());
      variants.push(value);
    }

    // Swap or remove existing separators, then join all separated parts.
    for (let i = 0; i < username.length; i++) {
      if (!separators.includes(username[i])) continue;
      for (const separator of separators) {
        if (separator !== username[i]) add(username.slice(0, i) + separator + username.slice(i + 1));
      }
      add(username.slice(0, i) + username.slice(i + 1));
    }
    add(username.replace(/[._-]/g, ''));

    // Strip existing numeric prefixes or suffixes, including an adjacent separator.
    add(username.replace(/[._-]?\d+$/, ''));
    add(username.replace(/^\d+[._-]?/, ''));

    // Insert separators only between existing adjacent letters or digits.
    for (let i = 1; i < username.length; i++) {
      if (!/[A-Za-z0-9]/.test(username[i - 1]) || !/[A-Za-z0-9]/.test(username[i])) continue;
      for (const separator of separators) add(username.slice(0, i) + separator + username.slice(i));
    }
    return variants;
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { usernameVariants };
  if (typeof document === 'undefined') return;

  document.addEventListener('DOMContentLoaded', () => {
    const input = document.getElementById('usernameInput');
    const button = document.getElementById('usernameVariantsButton');
    const list = document.getElementById('usernameVariantsList');
    if (!input || !button || !list) return;

    const help = document.getElementById('usernameVariantsHelp');
    let disclosure = document.getElementById('usernameVariantsDisclosure');
    let summary = disclosure?.querySelector('summary');
    if (!disclosure) {
      disclosure = document.createElement('details');
      disclosure.id = 'usernameVariantsDisclosure';
      summary = document.createElement('summary');
      summary.textContent = 'Unprobed spelling leads';
      disclosure.append(summary);
      const container = button.parentNode;
      container.insertBefore(disclosure, button);
    }
    if (!summary) {
      summary = document.createElement('summary');
      summary.textContent = 'Unprobed spelling leads';
      disclosure.prepend(summary);
    }
    disclosure.append(button);
    if (help) disclosure.append(help);
    disclosure.append(list);
    summary.textContent = 'Unprobed spelling leads';
    disclosure.open = false;
    button.textContent = 'Generate spelling leads';
    if (help) {
      help.textContent = 'These are unprobed spelling leads only. Generate up to 24 by changing separators, joining parts, or removing existing digits. Choose each lead separately to fill the search field; it is not checked unless you start a scan.';
    }

    input.addEventListener('input', () => {
      list.replaceChildren();
    });
    button.addEventListener('click', () => {
      list.replaceChildren();
      const variants = usernameVariants(input.value).filter(value => value.length <= input.maxLength);
      if (!variants.length) {
        list.textContent = 'No variants available for this input.';
        return;
      }
      for (const variant of variants) {
        const item = document.createElement('li');
        const action = document.createElement('button');
        action.type = 'button';
        action.textContent = `Use ${variant} in search`;
        action.addEventListener('click', () => {
          input.value = variant;
          list.replaceChildren();
          input.focus();
        });
        item.append(action);
        list.append(item);
      }
    });
  });
}());
