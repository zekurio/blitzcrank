---
name: anvil
description: Recognize Anvil, the encoder between SABnzbd and Sonarr/Radarr that also re-encodes library files in place. Load when an import waits after SAB completes, a file changed codec, size, name, or HDR format after import, or tracks are missing after conversion.
---

# Anvil

Anvil re-encodes video with ffmpeg, AV1 at a VMAF target by default. No tool
reads or controls it. You see it only in what it leaves behind: Arr queue and
history state, SAB storage paths, and the files themselves. Its libraries,
flows, queue, and job history live in its own web UI. Only the operator can
check a job, retry it, or change what a flow does. Never claim you checked,
retried, or stopped an Anvil job.

`media_probe` reports `anvilProcessed: true` on the video stream of every file
Anvil published. Anvil skips files that carry the tag, so it never encodes its
own output twice. The tag means Anvil touched the file, not that it re-encoded
the video: when no CRF meets the target, Anvil copies the video stream and
still applies its audio and subtitle rules.

## Where it sits

Anvil watches two kinds of folder.

- Downloads. SAB finishes a job into its category folder in the completed
  tree. Anvil queues each video file there, encodes it, and publishes the
  result into the same category in the converted tree, normally deleting
  SAB's copy. The Arrs import from the converted tree: a remote path mapping
  points SAB's completed folder at it, so a queue item's `outputPath` names
  where Anvil will publish, not where SAB wrote. Confirm the mapping with
  `sonarr_download_clients` or `radarr_download_clients` before you reason
  from it. Without such a mapping, that Arr imports straight from SAB and
  Anvil is not in its path.
- Libraries. The movie, show, and anime folders run a flow that replaces each
  imported file in place.

Anvil always writes MKV. A replaced `.mp4` or `.avi` becomes `.mkv` beside it,
so the Arr's file record points at a name that is gone until a rescan finds
the new one. Anvil publishes a season pack one episode at a time, and never
shows a half-written file under its real name.

## Import waits

An import waits on Anvil when SAB history shows the job `Completed`, while
the Arr queue item is completed but blocked because its `outputPath` does not
exist or holds no eligible file. Probe SAB's `storage` and the queue
`outputPath` in one response.

- `storage` has the video and `outputPath` is missing: Anvil has not published
  yet. The file is queued or encoding. This is the normal handoff, not a
  mapping, permission, or space fault.
- `outputPath` has a file with `anvilProcessed`: Anvil published it, and the
  Arr imports it on its next check. If the Arr rejects it, follow the Arr
  skill's import rules for that file.
- Both missing: read the Arr history. Usually the Arr already imported the
  file.
- A season pack with some episodes imported while the queue item waits for
  the rest is the same wait.

Anvil shares its workers with library re-encodes, and an encode with CRF
search can take hours. Nothing you can read shows its progress. A wait of
more than a day, or later downloads of the same category imported past this
one, points to a failed or skipped Anvil job. Report it as a stuck conversion
the operator has to retry. Do not call it proven.

While a download waits on Anvil, do not manually import from SAB's
`storage`, remove the queue item, retry or delete the SAB job, change
category, refresh, or search. A manual import from `storage` skips the
conversion and leaves Anvil's output orphaned in the converted tree.
Deleting the SAB job's files removes the source Anvil is encoding. Tell the
reporter the download is being converted and to write again later.

## Changed files

What Anvil does to a file can look like a bad release. Check `anvilProcessed`
before you blame one.

- Bitrate and size drop well below the release's figures and those of
  unconverted siblings. Compare only files with the same codec and the same
  `anvilProcessed` state. A converted episode at a fraction of an unconverted
  sibling's bitrate is the encode working, not a bad release.
- Height shrinks when a flow crops black bars, such as 1920x800 from a
  1920x1080 release. That is still 1080p.
- Dolby Vision is gone after a re-encode. Anvil drops the RPU and keeps the
  base layer: profiles 7 and 8.1 become HDR10, 8.4 becomes HLG, and 8.2
  becomes SDR. HDR10+ plays as HDR10. A file that lost Dolby Vision this way
  needs no replacement, since the next copy would lose it too.
- Track titles are usually gone, because the default flow strips them.
  Missing titles are no defect, and commentary cannot then be told apart by
  title.
- Every track `und` on an Anvil file can come from an older Anvil that lost
  language tags when it stripped metadata. That is a lost tag, not a missing
  track. Do not replace the file for it alone. Tell the operator.

Arr `mediaInfo` and Matinee's tracks describe the file as it was before
Anvil until their next scan. After a replace, `RescanSeries` or `RescanMovie`
lets the Arr read the new file. One `MissingFromDisk` event followed by a
file of the same name ending in `.mkv` is Anvil's replace, not lost media.
Several of them across titles can be Anvil working through a library, not an
infrastructure fault. Check that the `.mkv` files exist before you call
media lost.

## Missing tracks

A flow can drop audio by language, image subtitles, or every subtitle. A
track present in SAB's `storage` but absent from the imported file was
dropped by Anvil's flow. Grabbing the same release again does not help, and
a different release only helps if it has the track and the flow keeps it.
Anvil's job view records which tracks it kept and why, so report the drop to
the operator. Anvil usually deletes SAB's copy when it publishes, so
`storage` is often gone. Then the source stage is unchecked: say so rather
than guess where the track went.
