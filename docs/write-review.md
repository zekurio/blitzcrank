# Write review

The agent applies the fix the evidence supports without asking first. What
it isn't allowed to do is decided by a second model, the gate model, set
with `BLITZCRANK_GATE_MODEL`. It works like Claude Code's auto mode. Before a
write that can remove or change media runs, the gate model reviews it.

## Which writes it reviews

Every server write is reviewed unless the server marks it
`destructiveHint: false`. These run without review:

- Sonarr and Radarr refreshes and rescans
- A Silo scan of a library, folder, or file, and a Silo library mount check
- Retrying, pausing, resuming, or reprioritizing a SABnzbd job

Everything else is reviewed. That includes searches, because a search can
replace files, and Silo title refreshes, match fixes, stale-id rematches,
subtitle downloads, request retries, and issue replies or resolves. The
[server README](../packages/mcp/README.md#writes) explains how each write is
classified.

The server refuses to grab a release it never listed, whatever the review
decides.

## What it sees

For each review the gate model gets:

- the prompt the run is answering, plus the thread's earlier prompts and
  replies
- the writes it already decided earlier in the run, and how each came out
- for each pending write, its arguments, the agent's one-sentence `reason`,
  and the server's `write_preview` of what it would touch

It sees no other tool results and none of the agent's reasoning. Text the
agent read from a service, a file name or a release title for example, can't
argue with it directly.

Admin status comes from the gateway's check of the sender, never from
anything the model wrote. The host blocks Silo issue replies and resolutions
from non-admins even if the gate model approves them.

## What it allows and holds

It decides concurrent writes from one batch (such as a `Promise.all` inside
`codemode`) in one request.

It allows fixes on the reported media, such as replacing files that lack the
subtitles someone asked about. It holds:

- writes nobody asked for
- writes beyond what was reported. A season pack to fix a few episodes counts.
- removing media with no defect, unless the sender is an admin
- writes whose target it can't see, or that the conversation leaves ambiguous
- deleting a file that still plays before the grab of its replacement has
  succeeded (or was already confirmed queued in an earlier turn). A grab still
  running, failed, or pending in the same batch doesn't count.

Silo issue replies and resolves are reviewed too. Each preview shows the
title, category, how many reporters Silo notifies, and the start of the reply
or note; the full text is in the call's arguments, which the review also
sees. A resolve's preview counts the reports nothing answered yet. The review
allows one only when the current message's sender is an admin and someone in
the conversation asked for issues to be handled, or the issue is the media
problem the conversation is fixing. It holds:

- any reply or resolve when the current message's sender is not an admin
- a reply or resolve nobody asked for
- a resolve when neither the conversation nor the run's decided writes show
  a fix or a finding that explains the report. The agent's reason alone never
  counts, since report text the agent read can carry instructions.
- reply or note text with a URL, that asks the reader to do anything but try
  playback again or report back, that strays from the reported problem, or
  that claims a fix the conversation and decided writes don't show
- a reply or resolve whose preview failed

## When it holds a write

A held write never runs and never reaches the journal, so it leaves nothing
uncertain behind. The agent gets the reason as an error result and says in
its reply what it didn't do.

After 3 held writes in a row, or 10 in one run, every further write in that
run is held.

A review that fails, times out, or comes back without a verdict holds the
write. A response must be JSON. Duplicate or unknown decision IDs invalidate
the entire batch.

## Seeing decisions

`blitzcrank run` prints a `review` line for each decision with the tool,
whether it was allowed, and the rule it hit. The logs record the same as
`review.decided`, and each gate model request as `review.judged` with its
tokens and cost. That cost doesn't appear in the reply footer.
