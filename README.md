# claudia

Local OpenAI- and Anthropic-compatible HTTP proxy backed by your GitHub Copilot subscription. Zero runtime dependencies.

## Quick start

Requires Node >= 22.18 and either a signed-in [GitHub CLI](https://cli.github.com/) (`gh auth login`) or `GITHUB_TOKEN`.

Run without cloning:

```sh
npx github:spencrr/claudia claude          # launch Claude Code (auto-picks a catalog model)
npx github:spencrr/claudia codex           # launch Codex CLI
npx github:spencrr/claudia models          # list available Copilot models (--codex for native /responses models)
```

Or install globally so `claudia` is on your `PATH`:

```sh
npm i -g github:spencrr/claudia
claudia claude --model gpt-6-astra         # extra args pass through to claude
claudia codex --model gpt-5.6-sol          # extra args pass through to codex
claudia                                    # standalone proxy on http://127.0.0.1:4242/v1
```

`claudia claude` and `claudia codex` reuse a running server on `CLAUDIA_PORT` if one is up, otherwise run a private in-process proxy for the session. `claudia claude` also passes a temporary `--settings` file so Claude Code's `/model` picker lists your Copilot catalog (and overrides any `ANTHROPIC_BASE_URL` in `~/.claude/settings.json`) without modifying global settings.

From any OpenAI SDK:

```ts
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'http://127.0.0.1:4242/v1', apiKey: 'unused' });
await client.chat.completions.create({ model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: 'hi' }] });
```

## Routes

| Route | Behavior |
| --- | --- |
| `GET /`, `GET /health` | Unauthenticated health check (`Server: claudia`) |
| `GET /v1/models` | Lists Copilot chat models in OpenAI format with `supported_endpoints`, `context_window`, `max_output_tokens`, `tool_calls`, `vision` |
| `POST /v1/chat/completions` | Chat-capable models pass through to `{api}/chat/completions`; Responses-only models translate to `{api}/responses` |
| `POST /v1/responses` | Responses-capable models pass through to `{api}/responses` (remapping `codex-auto-review`); other models translate to `/chat/completions` or `/v1/messages` |
| `POST /v1/messages` | Claude models pass through to `{api}/v1/messages`; other vendors translate to `/responses` or `/chat/completions` per `supported_endpoints`. Hosted `web_search` and `web_fetch` run locally. |
| `POST /v1/messages/count_tokens` | Passthrough for Claude; size estimate for other vendors |

The `/v1` prefix is optional. Only `anthropic-version` and `anthropic-beta` client headers are relayed upstream.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLAUDIA_PORT` | `4242` | Listen port |
| `CLAUDIA_HOST` | `127.0.0.1` | Bind address (non-loopback requires `CLAUDIA_API_KEY`) |
| `CLAUDIA_API_KEY` | _(none)_ | Require `Authorization: Bearer <key>` or `x-api-key: <key>`; when unset, browser requests (`Origin` or non-loopback `Host`) get 403 |
| `GITHUB_TOKEN` | _(from `gh`)_ | GitHub OAuth token with Copilot access |
| `CLAUDIA_GITHUB_USER` | _(active `gh` user)_ | Account passed to `gh auth token --user` |
| `CLAUDIA_GITHUB_API_URL` | `https://api.github.com` | GitHub REST API base (`https:` only) |
| `CLAUDIA_INTEGRATION_ID` | `vscode-chat` | `Copilot-Integration-Id` header (`none` omits it and hides gated models) |
| `CLAUDIA_CAPI_URL` | _(discovered)_ | Override CAPI base URL (`https:`, or `http:` on loopback) |
| `CLAUDIA_LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |

## Notes

- Uses undocumented GitHub endpoints (`copilot_internal/user`, CAPI) and bills every request against your Copilot quota.
- Non-Claude models behind `/v1/messages` drop Anthropic `thinking` blocks in history. Hosted `web_search` calls GitHub MCP (`{api}/mcp`, 2 results per query) and `web_fetch` runs locally with SSRF checks.
- All three inference routes (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) translate across vendor backends automatically, so both Claude Code and Codex can run any model in the Copilot catalog. `claudia models --codex` lists models that run natively on `/responses`.
- To run without the launcher, point Claude Code at `ANTHROPIC_BASE_URL=http://127.0.0.1:4242`, `ANTHROPIC_AUTH_TOKEN=unused`, `ANTHROPIC_MODEL=<id>` (unset `ANTHROPIC_API_KEY`; add `CLAUDE_CODE_MAX_CONTEXT_TOKENS` for non-Claude IDs), or add a `[model_providers.claudia]` block (`wire_api = "responses"`, `base_url = "http://127.0.0.1:4242/v1"`, `env_key = "OPENAI_API_KEY"`, `requires_openai_auth = false`) to `~/.codex/config.toml`.
- See [SECURITY.md](./SECURITY.md) for threat model and vulnerability reporting.

## Development

```sh
npm install
npm run typecheck
npm run build
npm test

cd e2e && npm ci --ignore-scripts && cd ..
npm run test:e2e      # real Claude Code + Codex CLIs against a fake CAPI
npm run check:live    # manual smoke check against real CAPI (~10 requests)
```
