'use strict';

function advertisingLibraries(domain) {
  const meta = new URL('https://www.facebook.com/ads/library/');
  meta.searchParams.set('active_status', 'all');
  meta.searchParams.set('ad_type', 'all');
  meta.searchParams.set('country', 'ALL');
  meta.searchParams.set('q', domain);
  meta.searchParams.set('search_type', 'keyword_unordered');
  const limit = 'Coverage varies by platform, region and time; absence does not mean no ads ran.';
  return [
    { platform: 'Meta', url: meta.href, guidance: `Search for ${domain}.`, coverage: limit },
    { platform: 'Google', url: 'https://adstransparency.google.com/', guidance: `Search for ${domain}.`, coverage: limit },
    { platform: 'TikTok', url: 'https://library.tiktok.com/ads', guidance: `Search for ${domain} where available.`, coverage: limit },
    { platform: 'LinkedIn', url: 'https://www.linkedin.com/ad-library/home', guidance: `Search for ${domain} where available.`, coverage: limit },
  ];
}

module.exports = { advertisingLibraries };
