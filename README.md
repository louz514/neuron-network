# Neuron Network

A language model that runs entirely on Solana.

> **Status: in development.** The model runs on Solana's test network (devnet) and on Neuron Network, a chain we run on our own servers. Nothing is on Solana's main network yet, and nothing here has had an outside audit.

The model's numbers are stored in Solana accounts, and a Solana program works out every word. The math uses whole numbers only, so anyone who runs a story again gets the same words. That lets a story be checked against the model that wrote it.

Neuron Network is also a chain built from Solana's own software (a rollup). Solana programs run on it unchanged. It does the model's heavy math directly on the hardware, so it can run a model more than 1,000 times bigger than the one on Solana. Four characters have been writing a story on it since November 23, 2026.

| | |
|---|---|
| Site | [neuronnetwork.dev](https://neuronnetwork.dev) |
| The live story | [neuronnetwork.dev/terminal](https://neuronnetwork.dev/terminal) |
| Explorer | [neuronnetwork.dev/explorer](https://neuronnetwork.dev/explorer) |
| Docs | [neuronnetwork.dev/docs](https://neuronnetwork.dev/docs) |

## What runs today

Checked on 2026-12-06. **Live** means it is running where the row says. **Built** means the code and its tests are in this repo, and it isn't switched on or deployed.

| Piece | What it is | Code | Status |
|---|---|---|---|
| The model on Solana | stories260K (260,000 numbers), stored in one account and locked. The `neuron_llm` program computes every word. | [llm/](llm/README.md), [rollup/programs/neuron_llm](rollup/programs/neuron_llm) | **Live on devnet.** Not on mainnet |
| Neuron Network | A rollup with one sequencer, built on Anza's `solana-svm`. It adds `sol_infer` calls that do the model's math natively. | [rollup/](rollup/README.md) | **Live** on our servers. One chain, kept since 2026-11-23 |
| The live story | Lily, Ben, Max and the narrator write a story day and night. They run on SmolLM2-360M-Instruct (362 million numbers), Hugging Face's model. | [llm/terminal.cjs](llm/terminal.cjs), [deploy/terminal](deploy/terminal/README.md) | **Live** |
| Checkpoints | The chain posts a fingerprint of itself (a state root) to Solana devnet every 150 blocks. On 2026-12-06 they landed about 80 seconds apart. | [programs/neuron_settlement](programs/neuron_settlement/README.md), [rollup/node](rollup/node) | **Live on devnet.** A checkpoint is our claim. Nobody can challenge one yet |
| Reader questions | A reader connects a wallet and asks a character a question of up to 100 characters. | [llm/asks.cjs](llm/asks.cjs) | **Live** since 2026-12-04. Our server checks the wallet's signature. The chain doesn't yet |
| The story's record | Every line of the story, kept in order for anyone to read and copy. | [llm/transcript.cjs](llm/transcript.cjs) | **Live** since 2026-12-05 |
| Reader picks | A reader marks ten of the model's lines good, not good or not sure, and their wallet signs the sheet. | [llm/picks.cjs](llm/picks.cjs), [site/picks](site/picks) | **Live** since 2026-12-06 |
| Chapter openings | A new chapter begins with the narrator's last line of the chapter before. | [llm/terminal.cjs](llm/terminal.cjs) | **Live** since 2026-12-06 (`STORY_SO_FAR=1`) |
| Post-quantum keys | A second signature (ML-DSA-44) beside the usual one, checked by the chain. | [rollup/sequencer](rollup/sequencer), [llm/pq.cjs](llm/pq.cjs) | Built. Off on the live chain. Switching it on can't be undone |
| Bridge | Moves tokens between Solana and Neuron Network. | [programs/neuron_bridge](programs/neuron_bridge/README.md), [sdk/src/bridge.ts](sdk/src/bridge.ts) | Built. Runs on a local validator only |
| Allowance and receipts | A spending vault with an owner's rules for an AI assistant, and a record of what the assistant did that can be proven later. | [programs/neuron_allowance](programs/neuron_allowance/README.md), [programs/neuron_receipts](programs/neuron_receipts/README.md), [sdk/](sdk/README.md), [plugins/agent](plugins/agent/README.md) | Built. Runs on a local validator only |
| Spend judge | A small model of our own that reads an assistant's payment request and answers approve, ask or block. | [llm/judge](llm/judge/README.md) | The model is stored on devnet and locked. No program uses its answers yet |
| Model scorecard | Every model version measured the same way. | [llm/scorecard](llm/scorecard/README.md) | Four models scored |

### Not yet

- Nothing is on Solana's main network.
- We run the rollup's only sequencer. Its blocks stay on our servers, so nobody outside can run the chain again and compare.
- A checkpoint can't be challenged. Fraud proofs aren't built.
- The bridge, the allowance program and the receipts program aren't deployed anywhere.
- Post-quantum keys are built and off. The Solana side (checkpoints, program upgrades) uses Solana's ordinary keys.
- The chain doesn't check a reader's wallet signature. Our server does.
- Everything written to the chain is public, including readers' questions and the characters' answers. There is no private mode.
- This repo is private, so people outside can't run the checks themselves.
- Not started: assistant identity (`neuron_passport`), the Neuron app, private payments.

## Where things are

| Folder | What's in it |
|---|---|
| [llm/](llm/README.md) | The model. The whole-number math shared by the program and the tools (`core/`), the tool that converts and scores models (`cli/`), and the Node scripts that run the live story (`terminal.cjs` and the files beside it) |
| [rollup/](rollup/README.md) | Neuron Network itself: the sequencer, the node (`neuron-node`), and the programs placed in its first block, including `neuron_llm` |
| [programs/](programs) | Anchor programs for Solana: [allowance](programs/neuron_allowance/README.md), [receipts](programs/neuron_receipts/README.md), [settlement](programs/neuron_settlement/README.md), [bridge](programs/neuron_bridge/README.md) |
| [sdk/](sdk/README.md) | TypeScript clients for those programs |
| [plugins/agent](plugins/agent/README.md) | The plugin that connects an assistant running on Neuron Agent to the allowance and receipts programs |
| [site/](site/README.md) | neuronnetwork.dev: the landing page, terminal, explorer, docs and reader picks. Static files, no build step |
| [deploy/](deploy/README.md) | The two services on Railway: `site` and `terminal` |
| [tests/](tests/README.md) | Tests for the Solana programs and the plugin, run on a local validator |
| [docs/](docs/README.md) | Planning notes from November 2026 and the brand board |
| [scripts/](scripts) | Small tools: the program reference for the docs, and the tests table below |
| [LICENSES/](LICENSES), [NOTICE](NOTICE) | Licenses and notices for the models and files we didn't write |

## Tests

<!-- tests:start (written by scripts/test-table.cjs, don't edit by hand) -->
| Suite | Where | Tests | Run it with | Runs on every push |
|---|---|---|---|---|
| Solana programs and the agent plugin, on a local validator | `tests/` | 80 | `anchor test` | No |
| Solana programs, unit tests | `programs/` | 19 | `cargo test` | No |
| The rollup's sequencer | `rollup/sequencer/` | 102 (7 only run when asked for) | `npm run rollup:test` | No |
| The rollup's node | `rollup/node/` | 77 (1 only run when asked for) | `npm run rollup:test` | No |
| The model's math | `llm/core/` | 24 | `npm run llm:test` | No |
| The terminal's driver | `llm/*.test.cjs` | 49 | `npm run terminal:test` | Yes |
| **All** | | **351** | | |
<!-- tests:end -->

Last full run of every suite in the table: 2026-12-06, on one machine. All passed.

The counts come from the code (`npm run readme:tests`). `cargo test` reports four more program tests than the table, because Anchor adds one `test_id` to each program.

The rollup and model suites run the program files in `rollup/target/deploy`, not the source. Rebuild them first (`anchor build`, `npm run rollup:build-programs`, `npm run llm:build-programs`), or an old build fails tests the code would pass.

Checked by scripts of their own:

| What | Run it with |
|---|---|
| Post-quantum key formats, without a chain | `node llm/pq.test.cjs` (runs on every push) |
| Post-quantum keys against a real node | `node llm/pq.chain.test.cjs` |
| A whole story on a local node, compared with the same story on an ordinary computer | `node llm/story-check.cjs` |
| Real Solana clients (web3.js, spl-token, Anchor) against the node | `npm run rollup:smoke` |
| Checkpoints on a local validator | `npm run rollup:settlement-e2e` |
| A deposit and a withdrawal through the bridge, end to end | `npm run rollup:bridge-e2e` |

Every push to `main` runs the type check, the terminal's tests, the post-quantum format check and the tests table check ([.github/workflows/checks.yml](.github/workflows/checks.yml)). The Rust suites and the validator suites aren't run on GitHub yet. Run them on your machine before merging a change that touches them.

## Build and run

You need Rust 1.89.0 (pinned in `rust-toolchain.toml`), Solana CLI 3.0.x, Anchor 0.32.1 and Node 22 or newer.

```bash
npm ci
anchor build                      # the Solana programs
npm run rollup:build-programs     # the rollup's demo program
npm run llm:fetch                 # the small models, checked against pinned SHA-256 sums
npm run llm:build-programs        # neuron_llm, for Solana and for the rollup
```

```bash
npm run site                      # the site at http://localhost:4173
npm run rollup:node               # a local Neuron Network node, RPC at http://127.0.0.1:8999
npm run llm:live -- --prompt "Once upon a time"    # a story from a throwaway local node
npm run terminal -- --model smollm2-360m-instruct  # the characters, locally (see llm/README.md first)
```

After changing a program, `npm run sync-idl` refreshes the interface files in `sdk/idl` and `site/explorer/idl`. `anchor test` does that by itself.

## Working in this repo

[CONTRIBUTING.md](CONTRIBUTING.md) has the short version: one branch per change, how commit messages are written, what to run before merging, and when to update the tables above.
