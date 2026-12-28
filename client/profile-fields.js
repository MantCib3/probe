// Generated from lib/enrichment.js FIELD_REGISTRY; run npm run build:assets to refresh.
const PROFILE_FIELDS = Object.freeze({
  "picture": {
    "label": "Picture",
    "kind": "url",
    "maxLength": 2048
  },
  "name": {
    "label": "Name",
    "kind": "text",
    "maxLength": 80
  },
  "bio": {
    "label": "Bio",
    "kind": "text",
    "maxLength": 1000
  },
  "location": {
    "label": "Location",
    "kind": "text",
    "maxLength": 80
  },
  "links": {
    "label": "Links",
    "kind": "urls",
    "maxItems": 12,
    "maxLength": 2048
  },
  "joined": {
    "label": "Joined",
    "kind": "date"
  },
  "followers": {
    "label": "Followers",
    "kind": "count",
    "integer": false,
    "min": 0
  },
  "following": {
    "label": "Following",
    "kind": "count",
    "integer": false,
    "min": 0
  },
  "posts": {
    "label": "Posts",
    "kind": "count",
    "integer": false,
    "min": 0
  },
  "verified": {
    "label": "Verified",
    "kind": "verified"
  },
  "accountId": {
    "label": "Account ID",
    "kind": "accountId",
    "maxLength": 64
  },
  "lastActive": {
    "label": "Last active",
    "kind": "date"
  },
  "contactEmail": {
    "label": "Public email",
    "kind": "email",
    "maxLocalLength": 64,
    "maxDomainLength": 190
  },
  "lastPosted": {
    "label": "Last posted",
    "kind": "calendarDate"
  },
  "trustLevel": {
    "label": "Trust level",
    "kind": "count",
    "integer": true,
    "min": 0,
    "max": 10
  },
  "badgeCount": {
    "label": "Badge count",
    "kind": "count",
    "integer": true,
    "min": 0
  },
  "groups": {
    "label": "Groups",
    "kind": "textList",
    "maxItems": 10,
    "maxLength": 40,
    "stripControls": true
  },
  "pronouns": {
    "label": "Pronouns",
    "kind": "text",
    "maxLength": 40,
    "stripControls": true
  },
  "timezone": {
    "label": "Timezone",
    "kind": "text",
    "maxLength": 64,
    "stripControls": true
  },
  "title": {
    "label": "Title",
    "kind": "text",
    "maxLength": 80,
    "stripControls": true
  },
  "profileViews": {
    "label": "Profile views",
    "kind": "count",
    "integer": true,
    "min": 0
  },
  "timeRead": {
    "label": "Time read",
    "kind": "count",
    "integer": true,
    "min": 0
  },
  "isAdmin": {
    "label": "Admin",
    "kind": "boolean"
  },
  "isModerator": {
    "label": "Moderator",
    "kind": "boolean"
  },
  "twitterUsername": {
    "label": "Twitter username",
    "kind": "text",
    "maxLength": 50,
    "stripControls": true
  },
  "githubUsername": {
    "label": "GitHub username",
    "kind": "text",
    "maxLength": 50,
    "stripControls": true
  },
  "mastodonFields": {
    "label": "Mastodon profile fields",
    "kind": "profileFields",
    "maxItems": 10
  },
  "keybaseProofs": {
    "label": "Keybase proofs (public claims)",
    "kind": "keybaseProofs",
    "maxItems": 12,
    "maxLength": 80
  }
});
const PROFILE_FIELD_NAMES = Object.freeze(Object.keys(PROFILE_FIELDS));
