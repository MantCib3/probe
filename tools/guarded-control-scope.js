'use strict';

const AUTOMATIC_SOURCES = new Set([
  'PyPI', 'CodePen', 'PSN Profiles', 'Rumble', 'Behance', 'ArtStation', 'Slashdot',
  'MyAnimeList', 'Gamespot', 'SteamGifts', 'JSFiddle', 'TryHackMe', '7cup', 'ACF',
  'diigo', 'Greasy Fork', 'shutterstock', 'theguardian', 'toyhou.se', 'Twitch',
  'VirusTotal', 'Voices.com', 'youpic', 'Zillow', 'forum.mx5oc.co.uk forum',
  'www.sextfun.com forum', 'www.uscardforum.com forum',
  'Trakt.tv', 'Patreon', 'DeviantArt', 'Geocaching',
]);
const RECHECK_SOURCES = new Set(['Trakt.tv', 'Patreon', 'DeviantArt', 'Geocaching']);

function isGuardedControlSource(site) {
  return Boolean(site && !site.defunct && site.name !== 'Figma' &&
    (site.undetectable === true || AUTOMATIC_SOURCES.has(site.name)));
}

module.exports = { isGuardedControlSource, isRecheckSource: name => RECHECK_SOURCES.has(name) };
