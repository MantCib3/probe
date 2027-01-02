(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TracePresentation = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function engineName(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const names = { bing: 'Bing', google: 'Google', ddg: 'DuckDuckGo',
      duckduckgo: 'DuckDuckGo', yandex: 'Yandex', yahoo: 'Yahoo', brave: 'Brave', exa: 'Exa' };
    return names[value.trim().toLowerCase()] || value.trim();
  }

  function sourceHost(value) {
    try {
      const host = new URL(value).hostname.toLowerCase().replace(/\.$/, '');
      const match = domain => host === domain || host.endsWith('.' + domain);
      if (match('bing.com')) return 'Bing';
      if (match('google.com') || match('google.co.uk')) return 'Google';
      if (match('duckduckgo.com')) return 'DuckDuckGo';
      if (match('yandex.com') || match('yandex.ru')) return 'Yandex';
      if (match('yahoo.com')) return 'Yahoo';
      if (match('search.brave.com')) return 'Brave';
      if (match('exa.ai')) return 'Exa';
    } catch (_) { /* Source is unknown. */ }
    return null;
  }

  function traceFields(clue, originalUrl) {
    clue = clue && typeof clue === 'object' ? clue : {};
    const payload = clue.payload && typeof clue.payload === 'object' ? clue.payload : {};
    const provenance = clue.provenance && typeof clue.provenance === 'object' ? clue.provenance : {};
    const indexed = clue.kind === 'indexed_authored' || clue.kind === 'indexed_mention';
    const captureDate = (indexed ? payload.captureDate : payload.timestamp) || 'capture date not stated by source';
    const coverage = indexed
      ? 'index-only, incomplete; ' + (payload.coverage || 'denominator unknown')
      : (payload.coverage || 'denominator unknown');
    return {
      kind: clue.kind,
      verdictContribution: 'none',
      source: indexed ? (engineName(payload.engine) || sourceHost(provenance.sourceUrl) || 'search engine not stated by source')
        : (payload.source || 'archive source not stated'),
      captureDate,
      sourceReportedDate: indexed ? (payload.timestamp || null) : null,
      queryDate: provenance.observedAt || 'query date not stated by source',
      queryUrl: provenance.sourceUrl || null,
      pageAge: 'page age unknown',
      originalUrl: payload.originalUrl || originalUrl || null,
      traceUrl: indexed ? (payload.url || null) : (payload.archivedUrl || null),
      label: `Archived/indexed trace — page as captured on ${captureDate}, not current state. Not proof the account exists now or who controlled it.`,
      coverage,
      ...(payload.captureStatus ? { captureStatus: payload.captureStatus } : {}),
      reuseCaveat: 'A handle may have been reused; this trace does not establish who controlled the account.',
    };
  }

  function traceCheckMessage(checks, hasItems) {
    if (!Array.isArray(checks) || !checks.length) {
      return hasItems ? 'Stored archive/index traces; query dates are shown with each item. Live state not rechecked.'
        : 'archive traces not checked';
    }
    return checks.map(check => check.status === 'unavailable'
      ? `Archive/index lookup unavailable — ${check.source}, query date ${check.queryDate}. Unavailable does not mean no trace exists.`
      : `Checked ${check.source} on ${check.queryDate}.${hasItems ? '' : ' No archived/indexed trace found for this exact URL/handle. Absence of a capture is not proof the account never existed.'}`).join(' ');
  }

  return { traceFields, traceCheckMessage };
}));
