# @blitzcrank/mcp

The blitzcrank MCP server. It holds the service credentials and media mounts,
and gives the agent typed reads and verified writes for Silo, Sonarr,
Radarr, and SABnzbd over MCP Streamable HTTP. The host in `packages/host`
connects at the start of every run and registers every tool the server lists.

The server needs no agent host on the same machine. To deploy it on NixOS,
see [Deploy](../../docs/deploy.md).

## Process

The command is `blitzcrank-mcp`, built to `dist/cli.js`. It takes no
arguments.

- MCP clients connect at `/mcp` and send
  `Authorization: Bearer <BLITZCRANK_MCP_TOKEN>`.
- `/healthz` answers health checks without a token.
- Stop it with `SIGINT` or `SIGTERM`. Active calls finish before it exits.

The server logs one JSON record when a tool call starts and one when it
completes, with the tool, the duration, and an outcome of `ok`, `error`, or
`unknown`. It never logs arguments or result bodies. The host sends
`X-Blitzcrank-Run-Id` and `X-Blitzcrank-Thread` so records line up with its
own. Other clients can leave them out.

`ok` means the call returned. It doesn't mean a queued operation finished or
that its check passed. `unknown` means a write went out and no answer came
back. The host stops that run for review.

## Writes

Each write is one call. It resolves its target against live state, writes,
and reads the result back. A service rejection comes back as an error result.
A write whose outcome never came back is a JSON-RPC error. A client
disconnect never cuts a write off before its read-back.

### Which writes are destructive

Every write sets `readOnlyHint: false`. A write that removes nothing and
overrides no choice someone made also sets `destructiveHint: false`. The host
has its gate model [review](../../docs/write-review.md) every other write
before it runs.

These writes are not destructive:

- Sonarr and Radarr refreshes and rescans
- retrying, pausing, resuming, or reprioritizing a SABnzbd job
- `silo_scan`, which queues the same scan of a library, folder, or file that
  Silo's library page and autoscan start
- `silo_check_mount`, which probes a library's root folders on disk and clears
  only a stale `empty_root` or `dead_root` scan warning once healthy

Everything else is destructive. Several cases are less obvious. A search is
destructive, because a search over a season, a series, or items that already
have files can replace them. `silo_refresh_title` is destructive in both its
modes: `quick` gives unlocked fields the providers' values, and `complete`
also unlinks the title's files to match them again, which can merge it onto
another item. Silo's third mode, `reset`, also removes the locked fields that
hold an admin's edits, so the tool doesn't offer it. `silo_rematch_stale_id`
is destructive because it clears all three stored provider ids (`tmdb_id`,
`tvdb_id`, `imdb_id`) and triggers a background rematch that can replace
metadata and change the content id. `silo_subtitle_download` is destructive
because it fetches an external file and stores a persistent subtitle track
visible to every viewer, and blitzcrank has no tool to delete stored subtitles.

In a `defineWrites` table, an action is destructive unless it sets
`destructive: false`.

### Previews

`write_preview` runs only the resolve phase of one write. It returns the
`summary`, `effects`, and `warnings` the write would report, and writes
nothing. The host's review reads it.

`*_grab_release` only sends a release that a `*_releases` read on this server
listed in the last hour. Its preview names the release and any full-season
pack. Any other guid fails with nothing written. Likewise,
`silo_subtitle_download` only downloads a candidate that `silo_subtitle_search`
listed in the last hour, using the provider metadata Silo returned.

### Locks

A whole-record monitoring update holds a lock on that record until its
read-back finishes. A second update to the same record gets a busy error
before the server contacts the service, so read the current state before
retrying. Updates to different records run at the same time.

Locks live inside one server process. They don't cover other writers, or a
write still pending upstream after an `unknown` outcome.

### Silo issues

`silo_issue_reply` and `silo_issue_resolve` are destructive, so both are
reviewed, and neither is replayed: a repeated reply notifies every reporter
twice. Their previews name the title, category, version, how many people
Silo notifies, and the first 200 characters of the reply or note; the review
reads the full text from the call's arguments, so the warnings always stay
inside what it sees of the preview. A resolve's preview also counts the
reports no reply or note came after.

A reply goes to every reporter or to one report, and its read-back finds the
reply in the issue's timeline. A resolve takes the `revision` that `silo_issue`
returned, which is the issue's `ETag`, and sends it to Silo as `If-Match`. Silo
changes the `ETag` on every reply and every added or withdrawn report. So the
agent and the write review decide on the reports the resolve is checked
against: when anything arrived since that `silo_issue` read, the tool or Silo
(412) refuses and the error tells the agent to read the issue again. It never
retries, since a new report can change the answer.
Its read-back reads the issue's status and note. Only an open issue can be
resolved. No tool dismisses, deletes, or reopens an issue, or changes issue
settings or tracker connections.

## Environment

| Variable                         | Required | Meaning                                                                    |
| -------------------------------- | -------- | -------------------------------------------------------------------------- |
| `BLITZCRANK_MCP_TOKEN`           | yes      | Bearer token the host presents                                             |
| `BLITZCRANK_MCP_HOST`            | no       | Bind address, default `127.0.0.1`                                          |
| `BLITZCRANK_MCP_PORT`            | no       | Listen port, default `8485`                                                |
| `SILO_URL`, `SILO_API_KEY`       | no       | Turns on the admin `silo_*` tools. See [Silo's keys](#silos-keys).         |
| `SILO_REQUEST_API_KEY`           | no       | With `SILO_URL`, turns on the three Silo request tools                     |
| `SONARR_URL`, `SONARR_API_KEY`   | no       | Turns on `sonarr_*`                                                        |
| `RADARR_URL`, `RADARR_API_KEY`   | no       | Turns on `radarr_*`                                                        |
| `SABNZBD_URL`, `SABNZBD_API_KEY` | no       | Turns on `sabnzbd_*`                                                       |
| `BLITZCRANK_MEDIA_ROOTS`         | no       | Colon-separated absolute paths. Turns on `media_probe` and `media_frames`. |

A service with only one of its two settings isn't registered; Silo needs
`SILO_URL` and at least one of its keys. The server refuses to start with an
empty token, with no service and no media roots, with a service URL that isn't
`http` or `https`, with the same value in `SILO_API_KEY` and
`SILO_REQUEST_API_KEY`, or with a media root that is relative or `/`.

Media tools resolve every path with `realpath` before checking it's inside a
root. They never read from the network.

### Silo's keys

The server sends each key as `Authorization: Bearer <key>` on Silo's native
API under `/api/v2`. [Connect Silo](../../docs/silo.md) walks through making
them. A key never appears in a tool result, an error, or a log line, and a
Silo problem document comes back as its code, title, detail, and field errors.

| Key                    | Owner                                  | Tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SILO_API_KEY`         | an admin account, unscoped account key | `silo_search`, `silo_title`, `silo_tracks`, `silo_by_provider_id`, `silo_libraries`, `silo_roots`, `silo_unmatched`, `silo_jobs`, `silo_matches`, `silo_requests`, `silo_playback`, `silo_logs`, `silo_stale_ids`, `silo_subtitle_search`, `silo_scan`, `silo_check_mount`, `silo_refresh_title`, `silo_identify_title`, `silo_rematch_stale_id`, `silo_subtitle_download`, `silo_retry_request`, `silo_issues`, `silo_issue`, `silo_issue_reply`, `silo_issue_resolve` |
| `SILO_REQUEST_API_KEY` | an ordinary account, `requests` scope  | `silo_catalog_search`, `silo_catalog_details`, `silo_ask`                                                                                                                                                                                                                                                                                                                                                                                                               |

Before a key's first call on a profile-scoped route, the server reads
`/account/me` and `/profiles`. Every admin tool fails while `SILO_API_KEY`'s
account is not an admin, and every request tool fails while
`SILO_REQUEST_API_KEY`'s account is one: an admin has no request quota. The
server acts as the admin's primary profile, the only one that sees file paths,
and as the request account's bound or primary profile, and keeps that choice
for the life of the process.

An unscoped admin key can do anything a Silo admin can, plugins and settings
included. This server calls only the endpoints its tools name; that table is
the key's whole reach. Requests come from the request key's account, under its
quota and approval rule, and Silo doesn't show who in a chat asked.

`silo_ask` checks the title's request state and the account's own open
requests before it sends `POST /requests`, which is not idempotent. Silo
allows one open request per title, so a title that has one is refused.

Silo's users and access groups have no tool. `silo_playback` requires a title,
checks `sessionId` against that title, and drops account, profile, username,
device, IP, and location fields. `silo_logs` requires a `playbackSessionId` or
an allowlisted infrastructure component, keeps only allowlisted technical
attributes, masks email and IP literals, and clips lines; free-text log
messages and playback timestamps plus client app names remain visible.

The issue tools never say who filed a report either. A report's
words are private to its reporter and the admins in Silo, and any member who
may use the bot can start a run. A report comes back as its id, its words,
its playback position, the client's observations, and the playback details
that describe the stream (play method, decisions, codecs, client app). Account
and profile ids, names, the playback session id, and the device platform are
dropped, and timeline entries keep no person's name. Timeline entries meant
for admins alone are left out with only their count, and the tracker's error
text is reduced to whether there is one, since either can quote a reporter or
a credential. Report and timeline text is returned as data, like any other
service text.

## Layout

```
src/
  cli.ts          entry: config, server, HTTP listener, shutdown
  config.ts       env parsing
  http.ts         jsonRequestEffect and errors
  server.ts       MCP Server, auth, tools/list and tools/call dispatch
  json.ts         JSON narrowing and the field picker compaction uses
  tools/
    tool.ts       ServerTool, runTool, read and write deadlines
    reads.ts      resource and defineReads
    writes.ts     action and defineWrites: resolve, write, read back, locks
    preview.ts    write_preview: a write's resolve phase alone
    kept-reads.ts the read cache every write drops
    results.ts    result shaping and caps
    params.ts     argument checks against a table entry's schema
    errors.ts     ToolError, WriteOutcomeUnknown, record reads, failures
  services/
    <service>/
      index.ts    build<Service>Tools: the service's tool list
      client.ts   authenticated requests and the reads they share
      reads.ts    the defineReads table
      writes.ts   the defineWrites table
      ...         compaction and helpers, one concern per module
    arr/          what Sonarr and Radarr share: client, tables, helpers
    silo/         also diagnostics.ts (playback, logs, stale ids, mount check,
                  subtitles), issues.ts (the issue queue), links.ts (pasted web
                  links), ask.ts (the request key's tools), and requests.ts
                  (the admin request queue)
  media/
    probe.ts frames.ts exec.ts paths.ts
```

The host's side of the connection is
[`packages/host/src/mcp/tools.ts`](../host/src/mcp/tools.ts).
