# Tools

A run gets two kinds of tools. Host tools are defined in `packages/host` and
can be called straight away. Server tools come from the MCP server's tool list.
Except for `media_frames` (called directly so image blocks reach vision models),
all server tools are exposed inside Pi Durable's `codemode` QuickJS sandbox,
grouped by service namespace. Compact parameter signatures are listed in the
`codemode` system prompt section, keeping full JSON schemas and intermediate
read payloads out of the model's context.

Every run gets every server tool the server lists. Which tools exist depends
only on how the server is configured.

## Host tools

| Tool                    | What it does                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `codemode`              | Runs QuickJS scripts that call MCP server tools as `tools.<name>`                    |
| `thread_history_search` | Searches text from other threads blitzcrank handled, as leads only                   |
| `watch` / `unwatch`     | Asks the host to watch a download, Arr command, Silo job, or scan and wake on finish |
| `web_search`            | Searches through the run model’s provider, when [enabled](#web-search)               |

The agent has no `bash`, `edit`, or `write`.

## Server tools

There is one tool per service read or write, such as `sonarr_episodes` or
`radarr_grab_release`. A service's tools appear only when the server has both
its URL and its API key; see [Connect Silo](silo.md) for Silo's admin key and
optional `SILO_PUBLIC_URL`. The [service tables](../packages/mcp/src/services)
define them, and the [skills](../packages/host/skills) tell the agent how to
use each service.

Every write resolves its target against live state, writes, and reads the
result back. The [server README](../packages/mcp/README.md#writes) covers the
details, and [Write review](write-review.md) covers which writes need the
gate model's approval.

## Media inspection

`media_probe` runs ffprobe on a file, read-only, to check its real audio and
subtitle tracks. `media_frames` pulls frames with ffmpeg so the agent can look
at them. Both are server tools and only read paths inside the configured
media roots.

To turn them on, set `BLITZCRANK_MEDIA_ROOTS` on the server, or
`services.blitzcrank-mcp.mediaRoots` on NixOS. See
[Deploy](deploy.md#media-roots). Give the paths as the server sees them. The
server resolves every path with `realpath` before checking that it's inside a
root, and never reads from the network.

`media_frames` needs ffmpeg on the server and an agent model that takes image
input.

## Web search

Set `BLITZCRANK_WEB_SEARCH=true` or `services.blitzcrank.webSearch = true;`
on NixOS to allow public release and availability checks. Search is off by
default. The host offers `web_search` for OpenAI Responses, Anthropic Messages
and Google Gemini models with native search. Other providers get no web tool.
The model and account must support search at the configured API endpoint.

Each lookup sends a short query to the run model in a separate request with
only the provider's search tool. The host returns a summary and source links
to the agent. It discards answers without search evidence or usable citations.
It never fetches the links itself. Search and model charges for this request
are separate from the thread's token and cost totals.
