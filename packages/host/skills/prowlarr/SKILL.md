---
name: prowlarr
description: Find out which indexer is failing and why. Load when Sonarr or Radarr reports indexer problems, a release search lists nothing, or grabs fail at the indexer.
---

# Prowlarr

All Prowlarr tools are reads. No tool tests, enables, edits, or adds an indexer: name the cause and leave the fix to the operator. Prowlarr indexer IDs are its own; match an Arr's indexer by name, never by ID.

## Finding the cause

1. Read `prowlarr_indexers` (includes Prowlarr's `health` checks). `heldBack: true` means Prowlarr stopped asking that indexer after failures until `disabledTill`; `initialFailure` dates the outage. Only `usenet` indexers feed SABnzbd.
2. Read `prowlarr_logs` with `indexerId` for the failure reason. Identical messages collapse with `count` and `firstTime`. Rate or grab limits clear on their own (usually at `disabledTill`); credentials, API keys, and Cloudflare errors need the operator. When `items: []`, check `oldestScanned` (`scanned: 0` means the log DB is empty or off).
3. Use `prowlarr_stats` when needed to separate a new failure from a chronic one. Unanswered connections leave no history row and are not counted there, so low failure counts never clear an indexer the logs blame.

## Reading a missing release

- `prowlarr_history` shows what an indexer was asked and how many results came back (`query`, `tvdbId`/`tmdbId`/`imdbId`, `season`, `episode`, `queryResults`, `source`). Follow `next` with the same filters.
- `queryResults: "0"` on a successful query means that indexer returned nothing for that search; results returned but not grabbed were rejected by the Arr (check `*_releases`).
- No entry from Sonarr or Radarr means the search never reached that indexer. Each Arr also holds indexers back on its own, so check `sonarr_health` or `radarr_health` even when Prowlarr looks clean.
- Healthy indexers returning nothing prove the release was not found there, not that it was never published.
