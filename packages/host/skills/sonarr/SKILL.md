---
name: sonarr
description: Check TV availability and air dates. Diagnose and safely repair missing, corrupt, wrong, stalled, or repeatedly replaced episodes.
---

# Sonarr

## Identity and reads

- Resolve the exact series and `tvdbId` (from Silo or the report) to Sonarr's `seriesId`. Never substitute IMDb or anime metadata. Keep TVDB, series, episode, episode-file, queue, history, blocklist, and download IDs distinct. One file can cover several episodes. Correlate SAB jobs by `downloadId` (`nzo_id`).
- `sonarr_lookup` does not prove tracking; a tracked hit carries `trackedSeriesId` (use it directly as `seriesId`). All list reads (including `sonarr_history`) return `{ items }`, and `sonarr_calendar` items carry flat `seriesTitle`. A `null` field means Sonarr did not send or could not parse it, never absent or zero. An empty `sonarr_health` list means no reported check, not proof all is well.
- For `sonarr_history`, follow `next` (`page`, `pageSize`, `pageOffset`) with the same filters; pass `pageOffset` only from `next`.
- For `sonarr_calendar`, bound `start`/`end` and match IDs. Prefer `airDate`/`airDateUtc`; airing does not guarantee local availability.
- An original air date does not establish a regional premiere or a dub. When `web_search` is available, check the specific market and language and cite the source for that date.
- `sonarr_releases` grabs nothing and caches one indexer search per target for 10 minutes (`searchAgeSeconds`; dropped on any write). Counts cover every hit while the listing is filtered and capped: narrow with `publishedAfter`, `titleContains`, `approvedOnly`, or `limit` before calling a release absent. Do not re-read a listing this thread already has.
- When `sonarr_releases` lists no release, it also reads Sonarr's health: if `warnings` report indexer problems (or unreadable health), the empty list proves nothing about publication. Load `prowlarr` (when listed) to find which indexer fails and why, and name that as the blocker; no tool fixes indexers and a search command asks the same ones.
- For stream/quality reports, load `media-probe` and probe Arr file paths, queue `outputPath`, or SAB `storage`, plus `silo_tracks`. Arr `languages` (`MULTi`, `DL`, `GERMAN`) parse release names, not streams.

## Search, monitoring, and replacement

- For missing episodes, check monitoring, air dates, files, queue, history, and paths; when history shows a failed or unimported download, read SABnzbd history (or the failure message) for the exact cause before reporting. Never search unaired or unmonitored episodes or duplicate active downloads. If nothing grabs, report all concrete candidate rejections.
- Change monitoring only when requested or when a wrong flag blocks requested media. `sonarr_set_series_monitoring` keeps other fields, but changing a season flag overrides per-episode flags inside it (check them first); use `sonarr_set_episode_monitoring` for single episodes.
- `sonarr_auto_search` with `seriesId` alone searches the whole series and needs a whole-series report. Series or season searches include monitored episodes that already have files a grab may replace, so read `sonarr_episodes` and pass `episodeIds` to match scope. Probe existing files before language-based replacement; missing episodes need no probe.
- Let Sonarr choose the release. When this thread already read one episode's candidates, re-read the episode and queue, then grab the first approved release from that listing via `sonarr_grab_release` (no extra indexer hit). Pick another listed release only when the fix needs one specific release a search would not pick. Sonarr drops cached search results after ~30 minutes (the MCP server keeps listings 1 hour): use `sonarr_auto_search` if expired, when no candidates were read, or for a season/multi-episode search.
- A full-season pack downloads the whole season regardless of what Sonarr imports: grab one only when the report covers that season.
- For an admin's request to remove/unmonitor healthy episodes, check every episode sharing each `episodeFileId`, then report episode count and total size removed.
- For verified defective files (broken, wrong content, missing required language/subtitles), repair the whole verified set at once without asking:
  1. Find the bad release's finished `grabbed` record in `sonarr_history`. Check `sonarr_queue` for its `downloadId` first so you do not blocklist an active download.
  2. Call `sonarr_mark_history_failed` before searching/grabbing, or Sonarr upgrades back to a higher-scored bad release. Read the result: a `search` effect means Sonarr auto-searched (`autoRedownloadFailed`), a warning means it did not or could not tell. Because Usenet blocklisting matches one posting, check `sonarr_releases` with `titleContains` for re-posts of the same bad release first.
  3. Queue the replacement before deleting a playable file: grab via `sonarr_grab_release` (works even when rejected as no upgrade) or `sonarr_auto_search` only if no search started. To drop and blocklist a wrong active download right before a specific grab, use `sonarr_remove_queue_item` with `skipRedownload: true`.
  4. After the grab/search succeeds and `sonarr_queue` shows the replacement, read `sonarr_episodes` to confirm every episode sharing that `episodeFileId` (one file can cover several), then call `sonarr_delete_episode_file` (Sonarr rejects equal/lower-scored imports while the old file exists). Unplayable files may be deleted first.
  5. Verify the blocklist entry and a different queued release; stop if none appears. Call `watch` (`arr_download`, or `arr_command` after `sonarr_auto_search`) when you want to verify the imported file or recover if the replacement fails.
- Only call `sonarr_delete_blocklist_entry` with a clear identity match.

## Stalls, upgrade loops, and manual import

- For stalls, check `sonarr_download_clients` (category, remote path mappings), `sonarr_disk_space`, and `sonarr_health`. Let download, repair, and unpack finish. When a completed download's `outputPath` is missing, compare it with SAB `storage` for the same `downloadId`: a different folder points to a wrong remote path mapping or category, the operator's to fix.
- Use `sonarr_run_command` (`RefreshSeries`, `RescanSeries`, `RefreshMonitoredDownloads`) to re-read disk or downloader state.
- For upgrade loops, compare grab vs import `customFormats`/`customFormatScore` in `sonarr_history` against `sonarr_episode_files` and `sonarr_quality_profiles` (`profileId`). A format earned on the release name and lost on import is a common cause; report the loop (with repeat count/dates) and propose the rule or group fix instead of calling `sonarr_mark_history_failed` (which can trigger another grab of a re-post and pile up blocklist entries).
- `sonarr_scan_import_folder` imports every file Sonarr accepts in a folder; prefer `sonarr_manual_import` when only specific files belong.
- Before `sonarr_manual_import` (`importMode: "move"`): read `sonarr_manual_import_candidates` (`folder`/`downloadId`) and inspect every `rejections` array. Only `[]` means accepted (`null` is unknown and fails). Import only candidates matching the queued episodes/download with acceptable quality/language; never import during post-processing. After submission, poll `sonarr_command_status`, then re-read queue, episodes, and files (command completion is not import; import is not Silo playback).
- For queue cleanup, `sonarr_remove_queue_item` with `removeFromClient: true` deletes client files; `blocklist: true` marks the download failed and may trigger auto-redownload unless `skipRedownload: true`.
