# 04 · Agent runtime (Neuron Agent, from OpenHermit)

> **Update, 20 November 2026:** we forked OpenHermit and renamed it **Neuron Agent** (`~/neuron-agent`, branch `neuron`): the `neuron` command, `@neuron-network/*` packages, `NEURON_*` variables and `~/.neuron`. The rename is a script (`scripts/rebrand-neuron.mjs`), so upstream releases can still be merged, and the MIT notice for OpenHermit stays in its LICENSE. The notes below describe OpenHermit as reviewed and the plan as first written.

Repo: https://github.com/HCF-STUDIOS/openhermit

## What OpenHermit is

MIT-licensed (held by Amiko) platform for running fleets of AI agents as services. Core design: internal state in PostgreSQL, external state in a per-agent sandbox. "Agents, but operable." 52 stars, 13 forks, 867 commits on main at time of review.

## Tech stack

- **Language:** TypeScript, npm workspaces, shared `tsconfig.base.json`
- **Gateway:** Hono, single control-plane server (API, auth, routing, lifecycle, schedules), default port 4000
- **ORM / DB:** Drizzle over PostgreSQL (required)
- **Client:** web app (default port 4310) + CLI chat
- **Admin:** `hermit` CLI + web admin at `/admin/`
- **Transport:** HTTP sync, inline SSE, durable SSE, WebSocket RPC
- **Sandboxes:** Docker (self-hosted), E2B, Daytona, same exec interface
- **Models:** OpenAI, Google, Anthropic, OpenRouter, plus local OpenAI-compatible (Ollama, LM Studio, llama.cpp, vLLM)
- **Channels:** Telegram, Discord, Slack (+ Signal, WeChat, WhatsApp packages)
- **Memory:** Postgres full-text search with ILIKE fallback; working memory in session metadata
- **Secrets:** AES-256-GCM via `OPENHERMIT_SECRETS_KEY`
- **Attachments:** local, S3-compatible (R2, MinIO, B2), Supabase Storage
- **Research:** durable Deep Research runs (Tavily / Exa recommended, Defuddle default)
- **Install:** `npm install -g openhermit`, then `hermit setup` (DATABASE_URL, GATEWAY_ADMIN_TOKEN, GATEWAY_JWT_SECRET); `docker-compose.yml` included

## Repo layout

```
openhermit/
├── apps/        agent, gateway, cli, web, channels/{telegram,discord,slack}
├── packages/    protocol, sdk, shared, store
├── skills/      built-in skills
├── docs/
├── scripts/
└── docker-compose.yml, package.json, tsconfig*.json, .env.example
```

Everything (sessions, memories, instructions, skills, MCP servers, schedules, secrets, users) is scoped by `agent_id`.

## What's missing

Solana is not mentioned anywhere. No wallet, no budget, no receipts, no proof of which model ran. That gap is exactly Neuron Network.

## Mapping

| Neuron layer | Source |
|---|---|
| Apps | OpenHermit channels + web client |
| Identity | OpenHermit `agent_id`, mirrored to on-chain passport |
| Wallets | **New:** session-key wallet per agent |
| Memory | OpenHermit Postgres memory, hashes anchored on chain |
| Tools | OpenHermit skills + MCP, priced in paid registry |
| Payments | **New:** per-call payment middleware in gateway |
| Verification | **New:** receipts emitted from the model loop |
| Execution | OpenHermit local provider slot pointed at Neuron `sol_infer` operators |

## Integration plan (build order)

1. **`packages/solana`:** new workspace package. Keypairs, session keys, Solana web3 client. Keys encrypted the same way as existing secrets.
2. **Wallet per agent:** `wallets` table in the Drizzle store keyed by `agent_id` (budget, allowed programs, kill switch). CLI: `hermit wallet fund <agent>`, `hermit wallet limit <agent>`.
3. **Receipt hook in the model loop:** after every LLM call, hash (model, prompt, output) and batch-post receipts to Solana.
4. **Payment middleware in the Hono gateway:** metered skill/MCP calls charged from the agent wallet. The paid tool registry with almost no new infra.
5. **`sol_infer` provider:** register Neuron inference as another OpenAI-compatible provider. Switching to verifiable inference is a config line.

## Why it matters

Phase 1 ships as an OpenHermit package in weeks, not months. Every Amiko / OpenHermit agent becomes a launch customer on day one.
