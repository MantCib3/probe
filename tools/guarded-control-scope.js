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
const VERIFICATION_CANDIDATES = new Set([
  'BuzzFeed', 'darudar', 'Discord (User)', 'Eyeem', 'freesound', 'Gitea',
  'Iconfinder', 'InsaneJournal', 'Kwai', 'LeetCode', 'medyczka.pl',
  'Minecraft List', 'Myspreadshop', 'Topcoder', 'Ubisoft', 'uwu.ai',
  'VIP-blog', 'wego', 'Чатовка.net', 'Myspace',
]);
const JSON_IDENTITY_CANDIDATES = new Set(['Gitea', 'Topcoder']);

function isGuardedControlSource(site) {
  if (!site || site.name === 'Figma') return false;
  if (site.defunct === true) return VERIFICATION_CANDIDATES.has(site.name);
  return site.undetectable === true || AUTOMATIC_SOURCES.has(site.name) ||
    VERIFICATION_CANDIDATES.has(site.name);
}

module.exports = {
  isGuardedControlSource,
  isRecheckSource: name => RECHECK_SOURCES.has(name),
  isVerificationCandidate: name => VERIFICATION_CANDIDATES.has(name),
  isJsonIdentityCandidate: name => JSON_IDENTITY_CANDIDATES.has(name),
};
