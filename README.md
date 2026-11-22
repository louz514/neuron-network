# Neuron Network

An agentic layer on Solana. Assistants ("neurons") get an identity, a wallet with an allowance, memory, paid tools and verifiable inference. Solana holds the money, the rules and the proof. Everything else runs fast off-chain and checks in with Solana.

- **Protocol / chain:** Neuron Network
- **Consumer app:** Neuron
- **Each assistant:** a neuron
- **Working ticker:** $NEURO (needs conflict + trademark check)
- **Runtime:** Neuron Agent (`~/neuron-agent`), our fork of OpenHermit (HCF-STUDIOS/openhermit, MIT), renamed

## Docs

| File | What's in it |
|---|---|
| [docs/01-vision.md](docs/01-vision.md) | Product concept, how it makes money, why it wins |
| [docs/02-architecture.md](docs/02-architecture.md) | Full layer stack, what lives on vs off chain, diagram |
| [docs/03-llm-on-solana.md](docs/03-llm-on-solana.md) | How to actually run an LLM on Solana (3 tiers), SLM review, determinism |
| [docs/04-agent-runtime.md](docs/04-agent-runtime.md) | The agent runtime: Neuron Agent (from OpenHermit), its stack and the integration plan |
| [docs/05-user-flow.md](docs/05-user-flow.md) | Top-down checklist for normal people + translation sheet |
| [docs/06-apps-and-work-agents.md](docs/06-apps-and-work-agents.md) | App categories, deep dive on work agents |
| [docs/07-roadmap.md](docs/07-roadmap.md) | Year-one phases and quarterly milestones |
| [docs/08-naming.md](docs/08-naming.md) | Name decision, conflicts found, tagline options |
| [docs/09-research-and-sources.md](docs/09-research-and-sources.md) | Inspiration projects, papers, links |
| [docs/10-open-questions.md](docs/10-open-questions.md) | Decisions still open + next steps |

## Code

| Path | What it is | Status |
|---|---|---|
| [programs/neuron_allowance](programs/neuron_allowance/README.md) | Allowance vault per assistant: weekly limit, ask-first threshold, payee allowlist, Pause, spend requests | Built, 16 integration tests passing on localnet |
| [programs/neuron_receipts](programs/neuron_receipts/README.md) | Batched receipt roots per assistant, hash chain over all batches, on-chain proof checks | Built, 7 integration tests passing on localnet |
| [sdk/](sdk/src/index.ts) | TypeScript: program clients and addresses, allowance math, money formatting, receipts/proofs/hash chain | Used by the plugin and tests |
| [plugins/agent](plugins/agent/README.md) | Agent plugin: Pause for every tool, pay-before-run for priced tools, receipts for every model and tool call | Built, 8 tests incl. a run through Neuron Agent's real loader |
| [programs/neuron_settlement](programs/neuron_settlement/README.md) | Rollup checkpoints on Solana: forward-only, parent-linked, hash-chained; recent state roots verifiable on chain | Built, 6 integration tests |
| [rollup/](rollup/README.md) | Neuron rollup sequencer on Anza's `solana-svm`: Solana programs run unchanged, plus the `sol_infer_matmul_i8` syscall | v0 built, 17 tests; `neuron_allowance` runs unchanged on it; ~94× cheaper int8 matmul than bytecode |
| [llm/](llm/README.md) + [rollup/programs/neuron_llm](site/docs/llm.html) | The Neuron LLM: integer-only transformer inference (shared `no_std` core), host tools, and the Solana program that stores the weights in an account and computes every token | Runs end to end on the real SVM, token-identical to the host reference: 1.91 tx/token in plain bytecode (Solana), 0.25 on the rollup; `npm run llm:live` streams a story from a live node at ~400 tokens/s; `npm run terminal` runs the agent terminal (site/terminal). Verified on `solana-test-validator` and on **devnet** (model `CutfHeMx…Js7S`, first story identical to the reference); mainnet pending. **stories15M** (15M parameters, two accounts, `sol_infer_classify_i8`) runs the live characters on Neuron Network; `npm run llm:eval` scores every model ([llm/scorecard](llm/scorecard/README.md)) |
| programs/neuron_passport | Assistant identity: owner, pinned model hash, code version | Next |

Build with `anchor build`, test with `anchor test` (37 integration tests), type-check with `npm run typecheck`. Requires Solana CLI 3.0.x and Anchor 0.32.1. After changing a program, `npm run sync-idl` refreshes the IDLs in `sdk/idl` (`anchor test` does this automatically).

## One-line pitch

Give your AI an allowance: assistants that work for you, spend within your rules, and prove everything they did, on Solana.
