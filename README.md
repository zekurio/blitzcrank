<p align="center"><img src="assets/blitzcrank.png" alt="blitzcrank" width="128"></p>

# blitzcrank

blitzcrank is a chat agent for a private media homelab. Someone posts
`Crystal Lake ist ab Episode 6 falsch` in a Fluxer channel. blitzcrank opens a
thread, looks through Silo, Sonarr, Radarr, SABnzbd, and Prowlarr, fixes what
the evidence supports, and answers in the thread.

Silo is the media server people watch on and request titles from. Sonarr,
Radarr, and SABnzbd sit behind it and fetch the files. Prowlarr manages the
indexers they search.

## How it works

blitzcrank runs as two processes that share no code.

```mermaid
flowchart TD
    F[Fluxer channel] --> H[host: blitzcrank]
    H --> P[model providers]
    H --> S[MCP server: blitzcrank-mcp]
    S --> M[Silo]
    S --> A[Sonarr and Radarr]
    S --> Z[SABnzbd]
    S --> I[Prowlarr]
    S --> D[media files, read-only]
```

The host lives in `packages/host` and installs the `blitzcrank` command. It
takes Fluxer messages, runs the agent on
[Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable), and
posts the agent's final message in the thread. It holds the model credentials
and the Fluxer bot token. It has no service API keys and no media mounts.

The MCP server lives in `packages/mcp` and installs `blitzcrank-mcp`. It holds
the service API keys and the media mounts. Each read or write the agent can
make is one tool on this server, defined in the
[service tables](packages/mcp/src/services).

Before any write that can remove or change media, a second model reviews it and
can hold it. A thread never has two runs at once. When a fix starts background
work such as a redownload or a Silo job, the agent can ask the host to watch it
over read-only MCP reads and wake the thread once it finishes or fails.

blitzcrank uses Pi Durable as an SDK dependency. It does not package or launch
the Pi app.

## Setting up

Work through these in order.

1. [Deploy on NixOS](docs/deploy.md) with both services, on one machine or
   two.
2. [Pick the models](docs/models.md) and set their providers' API keys.
3. [Connect Silo](docs/silo.md): create an admin API key, and optionally set
   `SILO_PUBLIC_URL` for request links.
4. [Create the Fluxer bot](docs/fluxer.md) and choose who it answers.
5. Send a test message, or [run one from a terminal](docs/run.md), and
   [read the logs](docs/operations.md).

## Reference

| Page                                         | What's in it                                          |
| -------------------------------------------- | ----------------------------------------------------- |
| [Write review](docs/write-review.md)         | Which writes the gate model checks and what it holds  |
| [Tools](docs/tools.md)                       | Host tools, media inspection, and optional web search |
| [Logs and journals](docs/operations.md)      | Log records, SQLite journals, backups, health checks  |
| [Develop locally](docs/development.md)       | Nix dev shell, running both processes, checks         |
| [MCP server](packages/mcp/README.md)         | Server settings, Silo key, write semantics            |
| [`.env.example`](packages/host/.env.example) | Every host and Fluxer setting                         |
| [AGENTS.md](AGENTS.md)                       | Invariants and contribution rules                     |
| [Skills](packages/host/skills)               | What the agent knows about each service               |

## License

[MIT](LICENSE)
