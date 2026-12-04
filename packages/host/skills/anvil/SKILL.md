---
name: anvil
description: Recognize Anvil, the encoder between SABnzbd and Sonarr/Radarr that also re-encodes library files in place. Load when an import waits after SAB completes, a file changed codec, size, name, or HDR format after import, or tracks are missing after conversion.
---

# Anvil

Anvil re-encodes video with ffmpeg (AV1 at a VMAF target by default). No tool reads or controls it; only the operator can inspect, retry, or edit flows in its web UI. Never claim you checked, retried, or stopped an Anvil job.

`media_probe` sets `anvilProcessed: true` on the video stream of every file Anvil published. Anvil skips tagged files. The tag means Anvil processed the file, not necessarily that it re-encoded video: when no CRF hits target, it copies video and still applies audio/subtitle rules.

## Pipeline and paths

- **Downloads:** SAB finishes into its completed folder; Anvil encodes each video into the matching category in the converted tree and normally deletes SAB's copy. Arrs import from the converted tree via a remote path mapping, so a queue item's `outputPath` is Anvil's destination, not SAB's `storage`. Confirm the mapping with `sonarr_download_clients` / `radarr_download_clients` before assuming Anvil is in the path.
- **Libraries:** Movie, show, and anime folders also replace imported files in place. Anvil always outputs `.mkv`: replacing `.mp4`/`.avi` leaves the old Arr file path gone until `RescanSeries`/`RescanMovie` finds the `.mkv`. Season packs publish one episode at a time, never half-written.

## Import waits

An import waits on Anvil when SAB history shows `Completed`, while the Arr queue item is completed/blocked because `outputPath` is missing or has no eligible video. Probe SAB `storage` and Arr `outputPath` together:

- `storage` has video, `outputPath` missing: queued or encoding (normal handoff, not a mapping/permission/space fault). Same for a season pack with some episodes imported and others pending.
- `outputPath` has an `anvilProcessed` file: published; Arr imports on next check (if rejected, follow Arr import rules).
- Both missing: check Arr history (usually already imported).

Anvil shares workers with library re-encodes and CRF search can take hours. A wait over a day, or later downloads in the same category importing past it, points to a failed/skipped job: report it as a likely stuck conversion for the operator (never state as proven).

While waiting on Anvil, **never** manually import from SAB `storage` (skips conversion and orphans Anvil's output), delete SAB files (deletes Anvil's input), remove the queue item, retry, change category, refresh, or search. Tell the reporter it is converting and to check back later.

## Changed files and dropped tracks

Check `anvilProcessed` before blaming a release:

- **Lower bitrate/size:** Expected for AV1 encodes. Compare bitrate only across files with the same codec and `anvilProcessed` state.
- **Cropped height:** Cropping black bars (e.g. 1920x800) is still 1080p.
- **Dolby Vision / HDR10+:** Re-encoding drops DV RPU and keeps the base layer (profiles 7/8.1 -> HDR10, 8.4 -> HLG, 8.2 -> SDR; HDR10+ -> HDR10). Do not replace for lost DV; the next copy will lose it too.
- **Track titles / `und` tags:** Default flow strips track titles (no defect; commentary cannot be identified by title). All tracks `und` on an Anvil file can be an older Anvil metadata bug: do not replace for that alone; tell the operator.
- **`MissingFromDisk` events:** One or several followed by same-name `.mkv` files is Anvil replacing in place, not lost media. Verify the `.mkv` exists before calling media lost.
- **Missing tracks:** Present in SAB `storage` but absent after import means Anvil's flow dropped it; re-grabbing the same release will not help, so report the drop to the operator. If SAB `storage` is already deleted, state that the pre-conversion source is unchecked.
