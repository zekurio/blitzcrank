# Connect Silo

The MCP server talks to [Silo](https://github.com/Silo-Server/silo-server)
through its native REST API under `/api/v2`. It takes `SILO_URL` and
`SILO_API_KEY` in the server's environment file, plus an optional
`SILO_PUBLIC_URL` for user-facing links to Silo's request pages.

Silo's `/api/v2` is not locked yet and has no release tags, so a Silo update
can still change a shape these tools read.

## Make the admin key

`SILO_API_KEY` is an unscoped account key owned by a Silo admin account. It
turns on all Silo tools.

1. Sign in to Silo as an admin and open Settings → API Keys.
2. Create an account key for that admin account with no scopes. Silo admits
   admin writes and most admin reads only for an unscoped key, and a profile
   key holds no admin role.
3. Put the key in the server's environment file as `SILO_API_KEY`, alongside
   `SILO_URL`.

Before the key's first profile-scoped call (`/catalog`, `/requests`,
`/subtitles`), the server reads `GET /api/v2/account/me` and
`GET /api/v2/profiles`. Those calls fail while `SILO_API_KEY` does not belong
to an admin account. The server acts as the admin's primary profile, which is
also the only profile that sees file paths, and keeps that choice for the life
of the process.

## Public request links

Set `SILO_PUBLIC_URL` (for example `https://silo.example.com`) when `SILO_URL`
is a private address or when you want blitzcrank to link members straight to
Silo's title page (`<SILO_PUBLIC_URL>/title/<movie|series>/<tmdbId>`). When
`SILO_PUBLIC_URL` is unset, `silo_catalog_search` and `silo_catalog_details`
omit `request_url`, and `SILO_URL` never leaves the server.

## What the admin key can reach

Silo has no per-permission tokens. An unscoped admin key
can do anything an admin can over the API, including installing plugins,
changing settings, managing users and keys, and deleting libraries. The
server's tool table is the only limit: it calls the endpoints its tools name
and nothing else, and every write except a scan or mount check goes through the
host's write review first. Treat `SILO_API_KEY` like an admin password, keep it
only in the MCP server's environment file, and revoke it in Silo if it leaks.

With it, the agent can read titles, files and their paths, tracks, libraries,
folder roots, unmatched titles and files, stale provider ids, jobs and tasks,
match candidates, TMDB catalog search and details, the admin request queue with
each request's events, privacy-scrubbed playback diagnostics for a title or
session, filtered application logs, and external subtitle search results. It can
scan a library or path, probe a library's mount health, refresh a title, apply a
match, rematch a stale provider id, download a searched subtitle, and retry a
failed request. It has no tool to submit, approve, decline, or cancel a request,
delete a stored subtitle, reset a title's locked fields, edit metadata or
images, or touch users, access groups, plugins, or settings.

## How media gets added

Silo hands approved requests to Sonarr and Radarr through its request plugin
(for example `silo.requests.arr`), whose routing rules pick the server,
quality profile, and root folder. Its file watcher picks up their imports, and
a reconcile pass marks requests available. No webhook from the Arrs is needed.

Neither blitzcrank nor any Sonarr or Radarr tool adds a new title. Members
submit requests themselves in Silo under their own account, quota, and approval
rule. When someone asks for a title in chat, blitzcrank checks the library and
open requests, resolves the TMDB entry with `silo_catalog_search` and
`silo_catalog_details`, and replies with the title's `request_url` when
`SILO_PUBLIC_URL` is configured. For requests that already exist and failed,
blitzcrank can inspect the admin queue (`silo_requests`) and retry them
(`silo_retry_request`) after fixing the Arr cause.

The agent has no tool for Silo's users or access groups. `silo_playback`
requires a title (`contentId` or `link`), checks any `sessionId` against that
title, omits `user_id`/`profile_id`/`search` filters, and returns only
technical playback fields plus `client_name`, `client_version`, and
`is_jellyfin_client` (dropping account, profile, username, device, IP, and
location fields). `silo_logs` requires either a `playbackSessionId` or an
allowlisted infrastructure component, omits `playback_session_id` on component
reads, keeps only allowlisted technical attributes, masks email and IPv4/IPv6
literals, and caps and clips output. Residual exposure remains: `silo_playback`
shows when a title played and which client app played it, and free-text log
messages or error strings from allowlisted components or playback sessions can
still carry incidental text that pattern masking does not catch.

## Issues

People report problems with a movie, series, season, or episode in Silo, and
admins work them in the issue queue. With the admin key the agent can list
the queue (`silo_issues`), read one issue with its title's provider ids, the
files or folders it covers, every report's words and playback details, and
its timeline (`silo_issue`), reply to every reporter or to one report
(`silo_issue_reply`), and resolve an open issue with a note
(`silo_issue_resolve`). Both writes go through the write review, which
holds them unless the gateway checked that the person asking is an admin, and a
resolve fails when the issue changed after the agent last read it, such as
when a new report arrived. Nothing polls the queue: a run starts from a chat message
like any other.

It can't dismiss, delete, or reopen an issue, forward one to a tracker, or
change issue settings or tracker connections. Those stay with you in Silo.

A report's words are private to its reporter and the admins in Silo, and any
member who may use the bot can start a run. So the tools never say who filed
a report: no account or profile id, no name, and no device, address, or
session field of its playback. A report is its id and what it says. This is
the same line that keeps viewers out of `silo_playback` and `silo_logs`.
Replies the agent posts appear in Silo as the admin key's account, and Silo
notifies the reporters.
