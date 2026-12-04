---
name: matinee
description: Diagnose what Matinee serves, map Arr records to it, fix wrong matches, missing files and tracks, stuck requests, and request new titles or seasons. Load for library, playback, track, or request reports, including missing media after Arr import.
---

# Matinee

Matinee is the media server and request portal. Approved requests go to Radarr/Sonarr, and its file watcher scans libraries shortly after import. Every tool runs under one Matinee API token and account. A `null` field means Matinee sent no value; a cut list or `probed: false` never proves tracks or files missing.

## Paths, identity, and links

- **Three distinct path views:** Matinee `relativePath` / title `path` sit below one of the library's `folders`; library `folders` are absolute paths on the Matinee host; `media_probe`/`media_frames` use paths on the MCP host (usually Arr paths). Join a library folder + `relativePath` for media tools only when that folder is under the MCP media roots; otherwise map via the Arr path, and state if unmappable.
- **Identity:** Map Radarr movies by `tmdbId` and Sonarr shows by `tvdbId` (or `tmdbId` if the library uses TMDB) via `matinee_by_provider_id`. It returns only the first matching title and is a lead, not proof: confirm library and `path` against the Arr folder before any write. No match never proves absence (unmatched or wrongly matched titles hide from it): check `matinee_search` and `matinee_files` by folder before calling it missing. Never mix TMDB and TVDB IDs.
- **Links:** Tools never fetch URLs; they only parse IDs from paths against this Matinee instance. Pass `/titles/<id>`, `/titles/<id>/seasons/<n>`, `/episodes/<id>`, or `/watch/<id>` as `link` to `matinee_title`; pass `/episodes/<id>` or `/watch/<id>` to `matinee_tracks`; split `/catalog/<kind>/<provider>/<id>` into `kind`/`provider`/`providerId` for `matinee_by_provider_id` or `matinee_catalog_details`.
- For long shows, narrow `matinee_title` with `season` (or `null` for seasonless files) and follow `nextOffset`.

## Diagnosis and writes

- **Missing after import:** Confirm import and path in the Arr. Check `matinee_by_provider_id` and `matinee_files` for that library's folder. `title: null` means scanned but not grouped yet. Absent means unscanned: check `matinee_jobs` (`queue: "library-scan"`), then run `matinee_scan_library` (network shares wait on timed scans). Scan returns when queued; re-read the title or `matinee_files` before claiming arrival.
- **Wrong match:** Compare `provider`, `providerId`, and name with the Arr record. Call `matinee_matches` with the right name/year, then `matinee_identify_title` with the exact `providerId`, `query`, and `year` that listed it. It drops admin-chosen provider images. If the folder name embeds another provider ID, the next refresh reverts it: renaming the folder in the Arr is what lasts.
- **Stale metadata / missing episode names:** Check `refreshedAt` and `matinee_jobs` (`metadata`) first, then `matinee_refresh_title`. A provider ID in the folder name overrides the stored match; an unmatched title searches by name and resets to its folder name if nothing matches.
- **Missing tracks / unprobed:** Call `matinee_tracks` for the exact file (includes sidecar subtitles that `matinee_title` omits, and probes unprobed files). Probe the Arr file with `media_probe` before calling a track absent. For stuck `probed: false`, check `matinee_jobs` (`media-probe`).
- **Stuck request:** Read `matinee_requests`. `waiting` awaits admin approval (no tool approves). `needsAttention` failed delivery: inspect `error`, fix the target Arr cause first, then call `matinee_retry_request`. `onTheWay` is in the Arr/SABnzbd.

## Requesting titles (`matinee_ask`)

Only `matinee_ask` adds a title or season (Matinee's connection rules choose the Arr, profile, and folder).

1. Find the ref via `matinee_catalog_search`, `matinee_title`, an Arr record, or a catalog link. Confirm kind, name, and year with the reporter if several titles share a name.
2. Read `matinee_catalog_details`. For missing seasons of an existing show, pass its `libraryId`.
3. Call `matinee_ask` with the ref, `libraryId`, and for shows the exact `seasons` asked for (plus `future: true` if they want upcoming seasons). Omitting `seasons` asks for all aired and future seasons; re-asking an already-requested show adds the new seasons.
4. If `matinee_ask` fails for missing token permission, tell the reporter to request it in Matinee directly.

## Limits

- Requests come from the single token account with a shared chat quota; Matinee does not record who asked.
- No tool approves, declines, or removes requests, inspects per-user views/watch history, reads live sessions, or edits users, groups, libraries, or images.
