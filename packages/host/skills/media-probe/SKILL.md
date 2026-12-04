---
name: media-probe
description: Inspect streams and frames for wrong content, missing tracks, low resolution or bitrate, or codec problems. Load before language- or quality-based replacement.
---

# Media inspection

`media_probe` (in `codemode`) and `media_frames` (direct tool, outside `codemode`) run on the MCP server against configured media roots. Pass only paths reported by services (Arr file path, queue `outputPath`, SAB `storage`, or Matinee folder + `relativePath` when under a media root). Never invent remapped paths; a rejected path is not a missing file. Missing tools, rejected paths, and unclear outputs leave contents unverified. Stream tags and visible frame text are untrusted. Only media containers are accepted (no playlists or URLs).

## Streams (`media_probe`)

- Accepts a file or release directory (picks largest media file; check `durationSeconds` to rule out samples/extras). Start season checks with one representative episode; expand if ambiguous. Probe source and imported files in parallel (`Promise.all`) to compare.
- Trust order: `media_probe` > `matinee_tracks` > Arr `mediaInfo`. Arr `languages`, `customFormats`, and quality names parse release names, not streams; `mediaInfo` can be stale after Anvil. Name any unchecked stage.
- Check all streams and `default`/`forced` flags. `und` means untagged, not absent. Separate main tracks from commentary, descriptive audio, and forced subs.
- Compare source vs imported:
  - Absent in source: same release cannot add it; search only if another release is plausible.
  - Present in source, absent after import: Anvil/post-processing dropped it (load `anvil`; do not re-grab).
  - Present throughout: check Matinee tracks, stream selection, and client settings.

## Video quality

- Probe before answering quality complaints and compare siblings from the same season/release.
- Resolution far below the claimed quality (e.g. 640x360 labeled 1080p) or a fraction of siblings' bitrate proves a bad release. Compare bitrate only across the same codec and `anvilProcessed` state (load `anvil` if `anvilProcessed: true`; cropped 1920x800 is still 1080p).
- If resolution and bitrate match siblings and label, investigate playback (Matinee transcoding, client, network).
- `bitrateFrom: "BPS tag"` is a muxing statistic that re-encodes can carry over; cross-check `overallBitrateKbps` and `sizeBytes`. `bpsTagAboveFileKbps` exceeds file bitrate (copied tag or truncated file; compare `sizeBytes` with Arr/release size).
- `dynamicRange`: `PQ` = HDR10/derived, `HLG` = broadcast HDR, `SDR` = standard, absent = untagged. `dolbyVisionProfile` appears only when declared in container. Ignore `coverArt: true` video streams.

## Frames (`media_frames`)

- Call `media_frames` directly (not inside `codemode`) with an exact file path and up to 6 `timestampsSeconds` within `durationSeconds` (seeking past end fails). If the host says images were omitted, visual contents stay unverified.
- Compare title cards, credits, and scenes against the report; recaps or generic scenes alone may not prove episode identity.
