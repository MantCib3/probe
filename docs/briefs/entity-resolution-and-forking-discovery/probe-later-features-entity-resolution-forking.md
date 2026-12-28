# PROBE later features: entity resolution and dorking / forking

**A vision note from No's messages on 4 Dec 2026. Not a brief for Copilot — a plan for No to react to and refine.**

## The two features

### Entity resolution

Determining whether accounts by the same name belong to the same individual, and identifying accounts as the same person even when the account names differ. By analysing:

- Content (bio, posts, profile text)
- Stylometry (writing style)
- Geographic behaviour
- Images (profile photos, posted images)
- And the like

This is what turns PROBE from a username search into a real intelligence tool.

### Dorking / forking

- **Dorking** is the search/discovery technique.
- **Forking** is the automated feature — where it does all the auto stuff (automatic scan correlations) or at least reveals those connections to the user.

How it works: metadata reveals a friend list, so fork out to scan and query those names and find whether they have other accounts, and whether the same person (matching the metadata analysis) appears in their friends across platforms. Or an account reveals an old username, so fork to run through that name too.

**Forked results need way more vetting than PROBE's normal results**, because they can return anything potentially related, not just exact username matches. False positives are a much bigger risk. Forked results are "possibly related" until vetted — they are not confirmed matches.

## How they fit together

Forking is the discovery step; entity resolution is the matching step. Forking finds candidate related accounts. Entity resolution determines whether they are the same person.

## What has to exist first

The work already underway builds the raw material these features need:

| Later feature needs | Supplied by | Status |
|---|---|---|
| Content (bio, posts, profile text) for stylometry and content analysis | Full-page storage | Brief ready, not implemented |
| Images for image analysis | Screenshots | Paid feature; cost measured ~$0.004 each |
| Metadata (friend lists, old usernames, locations) to fork from | Enrichment / extraction | Follow-up to full-page storage |
| More accounts to resolve, more places to fork from | Source coverage | Found-only sweep, paid expansion, intake |
| Accounts from sources that can only say "found" | Found-only pattern | Threads proved it; sweep brief ready |

## Decisions for later

These are open questions, not decisions — they are here so they are not lost:

- How forked results are presented and vetted, and what confidence level makes a result worth showing.
- Confidence does not show that accounts belong to the same person; no person-linking confidence threshold is in scope.
- Whether forking is a paid feature (it uses more searches) or free.
- How the features are sequenced against the current work (flagged sources, full hard-source check, full-page storage, adding sources).
