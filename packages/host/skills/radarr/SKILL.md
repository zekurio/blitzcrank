---
name: radarr
description: Check movie availability and release dates. Diagnose and safely repair missing, corrupt, wrong, stalled, or repeatedly replaced movies.
---

# Radarr

## Identity and reads

- Resolve title/year and `tmdbId` (from Silo or the report) to Radarr's `movieId`. Keep TMDB, movie, movie-file, queue, history, blocklist, and download IDs distinct. Correlate SAB jobs by `downloadId` (`nzo_id`).
- `radarr_lookup` does not prove tracking; a tracked hit carries `trackedMovieId` (use it directly as `movieId`). All list reads (including `radarr_history`) return `{ items }`. A `null` field means Radarr did not send or could not parse it, never absent or zero. An empty `radarr_health` list means no reported check, not proof all is well.
- For `radarr_history`, follow `next` (`page`, `pageSize`, `pageOffset`) with the same filters; pass `pageOffset` only from `next`.
- For `radarr_calendar`, bound `start`/`end` and match `movieId`. Distinguish `inCinemas`, `digitalRelease`, and `physicalRelease`; state uncertainty.
- A cinema date does not establish a home release or a particular dub. When `web_search` is available, check the specific market and language and cite the source for that date.
- `radarr_releases` grabs nothing and caches one indexer search per movie for 10 minutes (`searchAgeSeconds`; dropped on any write). Counts cover every hit while the listing is filtered and capped: narrow with `publishedAfter`, `titleContains`, `approvedOnly`, or `limit` before calling a release absent. Do not re-read a listing this thread already has.
- When `radarr_releases` lists no release, it also reads Radarr's health: if `warnings` report indexer problems (or unreadable health), the empty list proves nothing about publication. Load `prowlarr` (when listed) to find which indexer fails and why, and name that as the blocker; no tool fixes indexers and a search command asks the same ones.
- For stream/quality reports, load `media-probe` and probe Arr file paths, queue `outputPath`, SAB `storage`, or history paths, plus `silo_tracks`. Arr `languages` (`MULTi`, `DL`, `GERMAN`) parse release names, not streams.

## Repair and replacement

- For missing movies, check monitoring, `minimumAvailability`, files, queue, history, and SAB handoff (read SABnzbd history for the exact fail cause on failed or unimported downloads). Call `radarr_auto_search` once only when missing, after clearing a failed release that started no search, or for an explicit fix/replacement. Never duplicate active downloads.
- Let Radarr choose the release. When this thread already read the movie's candidates, re-read the movie and queue, then grab the first approved release via `radarr_grab_release` (no extra indexer hit). Pick another listed release only when the fix needs one specific release a search would not pick. Radarr drops cached search results after ~30 minutes (the MCP server keeps listings 1 hour): use `radarr_auto_search` if expired or when no candidates were read.
- Change monitoring (`radarr_set_movie_monitoring`) only when requested or when a wrong flag blocks the requested movie.
- For an admin's request to remove/unmonitor a healthy movie, read `radarr_movie_files` first and state the file count and size removed.
- Deleting a movie file removes the only disk copy. For a verified defective movie (broken, wrong content, missing required language/subtitles), require reporter details plus item-specific probe, `silo_tracks`, or `mediaInfo` anomaly evidence, confirm multi-version selection and originating release, then replace without asking:
  1. Find the bad release's finished `grabbed` record in `radarr_history`. Check `radarr_queue` for its `downloadId` first so you do not blocklist an active download.
  2. Call `radarr_mark_history_failed` before searching/grabbing, or Radarr upgrades back to a higher-scored bad release. Read the result (`search` effect vs warning for `autoRedownloadFailed`). Because Usenet blocklisting matches one posting, check `radarr_releases` with `titleContains` for re-posts of the same bad release first.
  3. Queue the replacement before deleting a playable file: grab via `radarr_grab_release` (works even when rejected as no upgrade) or `radarr_auto_search` only if no search started. To drop and blocklist a wrong active download right before a specific grab, use `radarr_remove_queue_item` with `skipRedownload: true`.
  4. After the grab/search succeeds and `radarr_queue` shows the replacement, read `radarr_movie_files` to confirm path and size, then call `radarr_delete_movie_file` (Radarr rejects equal/lower-scored imports while the old file exists). Unplayable files may be deleted first.
  5. Verify the blocklist entry and a different queued release; stop if none appears. Call `watch` (`arr_download`, or `arr_command` after `radarr_auto_search`) when you want to verify the imported file or recover if the replacement fails.
- If files disappeared, read `radarr_history` with `pageSize: 100` and `eventType: "movieFileDeleted"` (event name, not number). Clustered `MissingFromDisk` events mean infrastructure.
- Only call `radarr_delete_blocklist_entry` with a clear identity match.

## Stalls, upgrade loops, and manual import

- For stalls, check `radarr_download_clients` (category, remote path mappings), `radarr_disk_space`, and `radarr_health`. Let download, verification, repair, and unpack finish. When a completed download's `outputPath` is missing, compare it with SAB `storage` for the same `downloadId`: a different folder points to a wrong remote path mapping or category, the operator's to fix.
- Use `radarr_run_command` (`RefreshMovie`, `RescanMovie`, `RefreshMonitoredDownloads`) to re-read disk or downloader state.
- For upgrade loops, compare grab vs import `customFormats`/`customFormatScore` in `radarr_history` against `radarr_movie_files` and `radarr_quality_profiles` (`profileId`), plus language, edition, and naming. Fix the rule/parser cause before searching.
- `radarr_scan_import_folder` imports every file Radarr accepts in a folder; prefer `radarr_manual_import` when only specific files belong.
- Before `radarr_manual_import` (`importMode: "auto"`): read `radarr_manual_import_candidates` (`folder`/`downloadId`) and inspect every `rejections` array. Only `[]` means accepted (`null` is unknown and fails). Import only candidates matching the queued movie/download with acceptable quality/language; never import during post-processing. After submission, poll `radarr_command_status`, then re-read queue and movie files.
- For queue cleanup, `radarr_remove_queue_item` with `removeFromClient: true` deletes client files; `blocklist: true` marks the download failed and may trigger auto-redownload unless `skipRedownload: true`.
