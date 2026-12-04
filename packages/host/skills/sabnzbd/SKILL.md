---
name: sabnzbd
description: Diagnose SABnzbd downloads, post-processing, and Arr handoff. Load for stalled or failed jobs, missing downloads, and import waits.
---

# SABnzbd

Arr owns release suitability, blocklisting, replacement, import, and rename. Prefer Arr remediation for tracked releases. SAB completion proves neither Arr import nor Matinee playback. Anvil converts completed Arr downloads before import and usually deletes SAB's copy on publish: load `anvil` when an Arr waits on a completed job or `storage` is gone.

## Diagnosis

- Correlate Arr `downloadId` to SAB `nzo_id` (`nzoIds`). Compare release name and category; titles are weaker. Check status, progress/ETA, age, priority, global/job pause, `storage`, and fail messages.
- Distinguish downloading, verification, repair, extraction, moving, completion, and failure. Compare reads before calling CPU/disk-heavy stages stalled. Check `sabnzbd_warnings` for disk-full or news-server errors.
- For language checks, probe exact `storage` paths. If Arr says files are not ready, correlate `storage` with Arr `outputPath` by `downloadId` and check category, path mappings, permissions, and unfinished post-processing. Never infer paths from titles or redownload valid processing data.

## Remediation

Use SAB writes only for accidental pauses, failures whose cause is fixed, or confirmed orphans. Never delete a job Arr awaits without handling Arr first.

- `sabnzbd_retry_job`: only after fixing the cause (space, permissions) on a viable payload. Retrying cannot fix missing articles, PAR/CRC, password, or broken archive errors; keep failed history so Arr can observe and blocklist it.
- `sabnzbd_delete_job`: confirmed orphans only (`from: "queue"|"history"`). Verify IDs, category, title, and submitter. Set `deleteFiles: true` only for justified data destruction, and never on a completed job Anvil may still be converting.
- `sabnzbd_pause_job` / `sabnzbd_resume_job`: require concrete downloader reason and consistent Arr state; respect global pauses and schedules.
- `sabnzbd_change_category` / `sabnzbd_set_priority`: for wrong category or jobs stuck behind unrelated work. Arrs track only their own category, so read `sabnzbd_categories` and other Arr jobs first before moving one.

While repair, unpack, post-processing, or Anvil conversion is active, wait: do not manual-import, remove, blocklist, retry, search, or refresh.
