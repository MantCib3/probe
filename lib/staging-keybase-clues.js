'use strict';

const { createClue } = require('./clues');

function keybaseClues({ result, site, username, capture }) {
  const expected = `https://keybase.io/_/api/1.0/user/lookup.json?usernames=${encodeURIComponent(username)}&fields=basics,proofs_summary`;
  if (result?.status !== 'found' || site?.name !== 'Keybase' ||
      site.url !== 'https://keybase.io/{}' ||
      site.apiUrl !== 'https://keybase.io/_/api/1.0/user/lookup.json?usernames={}&fields=basics,proofs_summary' ||
      !/^[A-Za-z0-9_]{1,16}$/.test(username) ||
      result.enrichment?.source?.fetchedUrl !== expected ||
      !capture?.complete || capture.truncated || !Buffer.isBuffer(capture.body)) return [];
  try {
    const body = JSON.parse(capture.body.toString('utf8'));
    if (!Array.isArray(body.them) || body.them.length !== 1 ||
        typeof body.them[0]?.basics?.username !== 'string' ||
        body.them[0].basics.username.toLowerCase() !== username.toLowerCase()) return [];
    const proofs = body.them[0]?.proofs_summary?.all;
    if (!Array.isArray(proofs)) return [];
    const { profileCaptureDeniedHost } = require('./probe-engine');
    const clues = [], seen = new Set(), observedAt = new Date().toISOString();
    for (const proof of proofs.slice(0, 100)) {
      if (typeof proof?.proof_type !== 'string' || typeof proof?.nametag !== 'string' ||
          !/^[A-Za-z0-9._-]{1,50}$/.test(proof.nametag)) continue;
      try { if (profileCaptureDeniedHost(new URL(proof.service_url).hostname)) continue; }
      catch (_) { continue; }
      const clue = createClue({
        kind: 'public_account_claim', epistemicState: 'observed',
        target: { handle: username, sourceId: site.sourceId || site.id || 'Keybase' },
        payload: { service: proof.proof_type.toLowerCase(), linkUrl: proof.service_url,
          linkedHandle: proof.nametag, assertion: 'self_asserted' },
        provenance: { sourceUrl: expected, observedAt, extractionMethod: 'keybase_proofs_summary', sourceTier: 'first_party_public' },
      });
      if (!clue || seen.has(clue.id)) continue;
      seen.add(clue.id);
      clues.push(clue);
      if (clues.length === 12) break;
    }
    return clues;
  } catch (_) { return []; }
}

module.exports = { keybaseClues };
