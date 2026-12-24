# Develop locally

The repository is a pnpm workspace with two packages, `packages/host` and
`packages/mcp`. The flake's dev shell (`nix develop`) supplies Bun,
pnpm 11, ffmpeg, and ffprobe. Without Nix, install those yourself. The flake
also builds the deployment packages.

## Run both processes

Install once at the root, then run each package from its own directory with
its own `.env`, in two terminals. Start the server first, since the host
connects to it at the start of every run.

The server:

```sh
nix develop
pnpm install --frozen-lockfile
cd packages/mcp
# Write .env with BLITZCRANK_MCP_TOKEN and the service URLs and API keys.
# README.md in this directory lists every setting.
bun --watch --env-file=.env src/cli.ts
```

The host:

```sh
nix develop
cd packages/host
cp .env.example .env
# Fill in the three models, their providers' API keys, the FLUXER_* settings,
# the same BLITZCRANK_MCP_TOKEN, and
# BLITZCRANK_MCP_URL=http://127.0.0.1:8485/mcp.
bun --watch --env-file=.env src/cli.ts
```

`blitzcrank run` needs no `FLUXER_*` settings. To try a message without a
Fluxer bot, see [Run one message from a terminal](run.md).

## Root scripts

With direnv, `direnv allow` activates the flake dev shell when you `cd` into the
repository. Nothing loads `.env` for you.

The root scripts `pnpm dev`, `pnpm dev:mcp`, `pnpm start`, and
`pnpm start:mcp` use whatever environment you exported.

For standalone compiled binaries, run `pnpm build` at the root, then execute
`./dist/blitzcrank` in `packages/host` and `./dist/blitzcrank-mcp` in
`packages/mcp` with your environment exported.

## Checks

```sh
nix develop -c pnpm verify   # format, lint, typecheck, host tests
nix develop -c pnpm build
nix flake check
```

Run `pnpm verify` before finishing a change, and `nix flake check` after
touching anything under `nix/` or the lockfile. Flakes only see files git
tracks, so add new files before checking.

## Job journal migrations

Edit `packages/host/src/schema.ts`, then run
`nix develop -c pnpm --filter blitzcrank exec drizzle-kit generate --name <name>`.
Review and commit the SQL and metadata under `packages/host/drizzle/`.
The host embeds the migrations at build time and applies them under the
journal ownership lock before admission. Pi Durable manages its own transcript
schema.

## Pi SDK and catalog updates

The built-in model catalog ships in the pinned `@earendil-works/*` packages.
[`.github/workflows/update-pi.yml`](../.github/workflows/update-pi.yml) checks
daily (or on manual dispatch) for new releases, updates all pinned
`@earendil-works/*` packages in lockstep, refreshes `pnpm-lock.yaml` and the
`pnpmDeps` hash in [`nix/package.nix`](../nix/package.nix), runs `pnpm verify`,
`pnpm build`, and `nix flake check`, and opens a PR on branch `update-pi`.
Before merging a bump, review the upstream SDK API, recovery, and compaction
changes and check `pnpm audit`.

## Lockfile changes

The dependency hash in [`nix/package.nix`](../nix/package.nix) must match
`pnpm-lock.yaml`. After the lockfile changes, build once on Linux and copy
the hash Nix reports into that file.

## Rules

[AGENTS.md](../AGENTS.md) has the invariants and code rules. Read it before
changing how runs, tools, gateways, or writes work.
