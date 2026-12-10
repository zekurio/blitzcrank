# Connect Silo

The MCP server talks to [Silo](https://github.com/Silo-Server/silo-server)
through its native REST API under `/api/v2`. It takes up to three settings in
the server's environment file: `SILO_URL`, `SILO_API_KEY`, and
`SILO_REQUEST_API_KEY`. Each key turns on its own tools, so either works alone.

Silo's `/api/v2` is not locked yet and has no release tags, so a Silo update
can still change a shape these tools read.

## Make the admin key

`SILO_API_KEY` is an unscoped account key owned by a Silo admin account. It
turns on the diagnose-and-fix tools.

1. Sign in to Silo as an admin and open Settings → API Keys.
2. Create an account key for that admin account with no scopes. Silo admits
   admin writes and most admin reads only for an unscoped key, and a profile
   key holds no admin role.
3. Put the key in the server's environment file as `SILO_API_KEY`.

## Make the request key

`SILO_REQUEST_API_KEY` is a key owned by an ordinary, non-admin account with
the `requests` user scope. It turns on `silo_catalog_search`,
`silo_catalog_details`, and `silo_ask`. Without it those tools are not
registered, and the server never falls back to the admin key: an admin account
has no request quota, and this key exists so the agent's requests stay under
an ordinary account's quota and approval rule.

1. Create an ordinary account for the agent, such as `blitzcrank`. Give it the
   request quota and approval mode you want its requests to follow, through
   its access group or the account itself.
2. As an admin, create a key owned by that account with only the `requests`
   scope (`POST /api/v2/admin/api-keys` with `user_id`, a `label`, and
   `"scopes": ["requests"]`, or the API Keys page). An account key acts as the
   account's primary profile; a profile key for one of its profiles also
   works.
3. Put the key in the server's environment file as `SILO_REQUEST_API_KEY`.

Making that account an admin later deletes its keys, so a request key can't
quietly gain admin authority. The server also checks: before a key's first
profile call it reads `GET /api/v2/account/me`, and every request tool fails
while the request key belongs to an admin account. It refuses the same value
in both settings at start-up.

Profile-scoped routes (`/catalog`, `/requests`, `/subtitles`) need
`X-Profile-Id`. The server reads `GET /api/v2/profiles` once per key and acts
as the admin's primary profile, which is also the only profile that sees file
paths, and as the request account's bound or primary profile. There is no
setting for it.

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
match candidates, the admin request queue with each request's events,
privacy-scrubbed playback diagnostics for a title or session, filtered
application logs, and external subtitle search results. It can scan a library
or path, probe a library's mount health, refresh a title, apply a match,
rematch a stale provider id, download a searched subtitle, and retry a failed
request. It has no tool to approve, decline, or cancel a request, delete a
stored subtitle, reset a title's locked fields, edit metadata or images, or
touch users, access groups, plugins, or settings.

## How media gets added

Silo hands approved requests to Sonarr and Radarr through its request plugin
(for example `silo.requests.arr`), whose routing rules pick the server,
quality profile, and root folder. Its file watcher picks up their imports, and
a reconcile pass marks requests available. No webhook from the Arrs is needed.

No Sonarr or Radarr tool adds a title. A Silo request through the request key
is the only way the agent adds media. Requests are TMDB titles with no library
choice and no flag for future seasons, and Silo allows one open request per
title. `POST /api/v2/requests` is not idempotent, so `silo_ask` checks for an
open request first and is never replayed after an uncertain answer.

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
