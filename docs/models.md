# Models and API keys

The host needs three chat models and has no default for any of them. If a
model is unknown or its provider has no credentials, the host refuses to
start. Write each one as `provider/model[:thinking]`. Thinking defaults to
medium.

| Variable                  | NixOS option  | Example                           | Job                                           |
| ------------------------- | ------------- | --------------------------------- | --------------------------------------------- |
| `BLITZCRANK_MODEL`        | `model`       | `openai/gpt-6.3-astra:medium`     | Runs the agent                                |
| `BLITZCRANK_HELPER_MODEL` | `helperModel` | `openai/gpt-5.4-mini:off`         | Names Fluxer threads and other side jobs      |
| `BLITZCRANK_GATE_MODEL`   | `gateModel`   | `anthropic/claude-haiku-5-5:high` | Reviews [destructive writes](write-review.md) |

The helper model gets one instruction and one input per job, with no tools.
Pick something small and fast, and add `:off`, since the medium thinking
default is wasted on naming a thread.

The Fluxer gateway needs a fourth model, `FLUXER_TRIAGE_MODEL`, which is a
classifier rather than a chat model. [Connect Fluxer](fluxer.md#triage-model)
covers it.

## API keys

Every provider takes an API key and nothing else. blitzcrank has no login
command and stores no credentials. It refuses to start on a login token such
as `ANTHROPIC_OAUTH_TOKEN` or `COPILOT_GITHUB_TOKEN`, and on a provider that
only offers a subscription login, such as `openai-codex`.

A key comes from the environment or from a file:

| Source      | Example                                           |
| ----------- | ------------------------------------------------- |
| Environment | `OPENAI_API_KEY=sk-...`                           |
| File        | `OPENAI_API_KEY_FILE=/run/secrets/openai_api_key` |

The `_FILE` form works for any variable that ends in `_API_KEY`. The file holds
the key alone. Setting both forms of one key stops the host at startup. Keys
are read once, so restart the host after changing one.

When the run model's key runs out of credits or hits a spending limit, the host
[says so in the thread](operations.md#reading-the-records).

On NixOS, name the files in
[`services.blitzcrank.apiKeyFiles`](deploy.md#secrets).

## Custom providers

blitzcrank ignores any Pi auth or model config already on the machine and keeps
its built-in catalog pinned to the installed `@earendil-works/pi-ai` package
(with no startup network catalog fetches) so deployments stay reproducible. To
use a custom provider or override built-in model settings, point
`BLITZCRANK_MODELS_PATH` at a models file.
