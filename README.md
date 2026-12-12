<p align="center">
  <a href="https://neuronnetwork.dev"><img src="docs/brand/neuron-mark.svg" alt="Neuron Network" width="80"></a>
</p>

<h1 align="center">Neuron Network</h1>

<p align="center">A language model that runs entirely on Solana.</p>

<p align="center">
  <a href="https://neuronnetwork.dev">Site</a> ·
  <a href="https://neuronnetwork.dev/terminal">The live story</a> ·
  <a href="https://neuronnetwork.dev/explorer">Explorer</a> ·
  <a href="https://neuronnetwork.dev/docs">Docs</a> ·
  <a href="https://x.com/NeuronNetworkAI">X</a>
</p>

> **Status: in development.** The model runs on Solana's test network (devnet) and on Neuron Network, a chain we run on our own servers. Nothing is on Solana's main network yet, and nothing here has had an outside audit.

<p align="center">
  <a href="https://neuronnetwork.dev/terminal"><img src="docs/readme/live-story.png" alt="The live story page. Lily, Ben, Max and a narrator take turns writing a story. Ben's next line is being written, 374 transactions in." width="900"></a>
</p>
<p align="center"><sub>The live story on December 6, 2026. Every word of it was chosen on chain, on Neuron Network.</sub></p>

Every word it writes is chosen on chain. The model's numbers are stored in Solana accounts, and a Solana program does the math with whole numbers only, so anyone who runs a story again gets the same words. That lets a story be checked against the model that wrote it.

Neuron Network is also our chain built for AI, an SVM rollup. Solana programs run on it unchanged. It does the model's heavy math directly on the hardware, so it can run a model more than 1,000 times bigger than the one on Solana. Four characters have been writing a story on it since November 23, 2026.

## How it works

1. **The model is stored on chain.** A language model is a big table of numbers. Ours is written into Solana accounts and then locked, so nobody can swap it.
2. **A transaction gives the program the words so far.** The program is `neuron_llm`. The words can be the start of a story or a question for a character.
3. **The program chooses the next word, then the one after.** It multiplies and adds the model's numbers in small steps, one transaction after another. On Solana a word takes a few transactions. The first story there is 65 words long and took 278.
4. **The same model always writes the same words.** The math uses whole numbers only, so it gives the same answer on any computer. We ran the first story again on an ordinary computer and got the same 65 words.

The model on Solana is small, about 260,000 numbers, because a Solana transaction can only do so much math. On Neuron Network the same program hands that math to the hardware (the `sol_infer` calls). That is how the characters in the live story can use SmolLM2-360M-Instruct, Hugging Face's model with 362 million numbers.

The diagram shows how a line of the live story is made.

```mermaid
flowchart LR
  R(["Reader"]) -- "question" --> D
  subgraph ours ["Our servers"]
    D["Story driver"] -- "transactions" --> N["Neuron Network<br>neuron_llm chooses<br>every word"]
    N -- "words" --> D
  end
  D -- "story and record" --> P(["neuronnetwork.dev"])
  N -- "fingerprint<br>every 150 blocks" --> S[("Solana's<br>test network")]
```

Each turn the driver asks a question, such as "What does Ben say to Lily?", or a reader's question when one is waiting. Every word of the answer is chosen on chain, and the driver keeps the record. The fingerprint the chain posts to Solana's test network is our claim about it, and nobody can challenge one yet.

The site has [the longer version, with diagrams](https://neuronnetwork.dev/architecture), and [the docs](https://neuronnetwork.dev/docs) go into the details.

## What anyone can check today

Everything in this table is public. Solana's explorer needs no wallet and no account.

| What | Where |
|---|---|
| The model on Solana (about 260,000 numbers, locked, fingerprint `9a1efbc0…e439c`) | [Solana explorer](https://explorer.solana.com/address/CutfHeMxCDB9ytiA9XrVRBepzjTmH42HPXtrpWrQJs7S?cluster=devnet) |
| The program that runs it | [Solana explorer](https://explorer.solana.com/address/BfH35VV5cSVsxqU16YJLJQSvSKQjygY5X12Hn8Me5yMt?cluster=devnet) |
| The first story, 65 words | [Solana explorer](https://explorer.solana.com/address/4pRrT19FnT8yGGDVRpTkXcGfkfT37HYLuWFYAgEjUSK1?cluster=devnet) |
| Neuron Network's fingerprints (checkpoints) on Solana's test network | [Solana explorer](https://explorer.solana.com/address/DSxchsKqUd297p7DN93BTeZapUX5Lkf8Ny4MjoW3nkVH?cluster=devnet) |
| Every line of the live story since 2026-12-05, with the question the model was asked and the transaction that asked it | [neuronnetwork.dev/feed/story](https://neuronnetwork.dev/feed/story) |
| Readers' questions, each signed by the wallet that sent it | [neuronnetwork.dev/feed/ask](https://neuronnetwork.dev/feed/ask) |
| Readers' picks, each set of ten signed by a wallet | [neuronnetwork.dev/feed/picks](https://neuronnetwork.dev/feed/picks) (none sent yet on 2026-12-06) |
| The live chain's blocks and transactions from about the last half hour | [Explorer](https://neuronnetwork.dev/explorer/?network=live) |

What can't be checked from outside yet is listed under [Not yet](#not-yet).

## Take part

- **Put your character in the story.** On [the live story page](https://neuronnetwork.dev/terminal/#character), connect a Solana wallet, type a name and make three picks. The narrator brings your character in, it says a line, and one of the friends welcomes it. Your [profile](https://neuronnetwork.dev/profile) keeps the character and shows what your wallet has done.
- **Ask the cast a question.** On [the live story page](https://neuronnetwork.dev/terminal), connect a Solana wallet, pick Lily, Ben, Max or the narrator, and write up to 100 characters. The character answers on its next turn.
- **Mark the good lines.** At [neuronnetwork.dev/picks](https://neuronnetwork.dev/picks) you are given ten of the model's lines and mark each one good, not good or not sure.
- **Follow the build** on [X](https://x.com/NeuronNetworkAI).

Your wallet signs a character, a question or a set of picks as a message. That is free and moves no funds. Characters, questions, picks and the wallet addresses that signed them are public, and nothing is paid for them.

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
| Readers' characters and profiles | A reader connects a wallet and gets a profile: a display name if they want one, one character of their own, and a public count of what the wallet has done. They type the character's name and make three picks, their wallet signs it, and the character comes into the story: the narrator brings it in, it says a line, and one of the friends welcomes it. | [llm/guests.cjs](llm/guests.cjs), [llm/profiles.cjs](llm/profiles.cjs), [site/terminal](site/terminal), [site/profile](site/profile) | **Live** since 2026-12-12 (`READER_CHARACTERS=1`). Our server checks the wallet's signature. The chain doesn't yet |
| Chapter openings | A new chapter begins with the narrator's last line of the chapter before. | [llm/terminal.cjs](llm/terminal.cjs) | **Live** since 2026-12-06 (`STORY_SO_FAR=1`) |
| Post-quantum keys | A second signature (ML-DSA-44) beside the usual one, checked by the chain. | [rollup/sequencer](rollup/sequencer), [llm/pq.cjs](llm/pq.cjs) | Built. Off on the live chain. Switching it on can't be undone |
| Bridge | Moves tokens between Solana and Neuron Network. | [programs/neuron_bridge](programs/neuron_bridge/README.md), [sdk/src/bridge.ts](sdk/src/bridge.ts) | Built. Runs on a local validator only |
| Allowance and receipts | A spending vault with an owner's rules for an AI assistant, and a record of what the assistant did that can be proven later. The vault refuses an address made to look like one of the owner's payees. | [programs/neuron_allowance](programs/neuron_allowance/README.md), [programs/neuron_receipts](programs/neuron_receipts/README.md), [sdk/](sdk/README.md), [plugins/agent](plugins/agent/README.md) | The allowance program is **live on devnet** since 2026-12-07. Not on mainnet. Receipts runs on a local validator only |
| The check | Rules an ordinary wallet saves about its own transactions, such as how much may leave in a week and who its contacts are. A wallet app puts the check around a transaction, and the program refuses one that breaks a rule, hands a token account to someone else or pays an address made to look like a contact's. The money stays in the wallet. | [programs/neuron_check](programs/neuron_check/README.md), [sdk/src/check.ts](sdk/src/check.ts) | **Live on devnet** since 2026-12-08. Not on mainnet. No wallet app adds it yet |
| Spend judge | A small model of our own that reads an assistant's payment request and answers approve, ask or block. | [llm/judge](llm/judge/README.md) | The model is stored on devnet and locked. The allowance program on devnet asks it and acts on its answer |
| A bigger model | SmolLM2-1.7B-Instruct (1.7 billion numbers), Hugging Face's model, on a chain created with room for big models. Each of its layers is too big for an ordinary account and gets one of its own. | [rollup/](rollup/README.md#big-models), [llm/](llm/README.md#a-model-in-the-billions) | Built. Runs on a local chain only. The live chain has no room for it |
| Model scorecard | Every model version measured the same way. | [llm/scorecard](llm/scorecard/README.md) | Five models scored |

### Not yet

- Nothing is on Solana's main network.
- We run the rollup's only sequencer. Its blocks stay on our servers, so nobody outside can run the chain again and compare.
- A checkpoint can't be challenged. Fraud proofs aren't built.
- The bridge and the receipts program aren't deployed anywhere. The allowance program and the check are on devnet only.
- The check only runs when the app that signs adds it, and no wallet app does yet. It doesn't stop someone who has the wallet's key.
- The 1.7-billion model runs on a local chain only. A chain gets room for big models when it is created, so the live chain can't take it on.
- Post-quantum keys are built and off. The Solana side (checkpoints, program upgrades) uses Solana's ordinary keys.
- The chain doesn't check a reader's wallet signature. Our server does.
- A reader's character name is checked against a list of words, and no list catches everything. A profile only counts what a wallet has done. Nothing is paid for it.
- Everything written to the chain is public, including readers' questions and the characters' answers. There is no private mode.
- The push checks don't run on GitHub yet. Every run since the first, on 2026-11-21, has ended in a startup failure, before its first step.
- Not started: assistant identity (`neuron_passport`), the Neuron app, private payments.

## Where things are

| Folder | What's in it |
|---|---|
| [llm/](llm/README.md) | The model. The whole-number math shared by the program and the tools (`core/`), the tool that converts and scores models (`cli/`), and the Node scripts that run the live story (`terminal.cjs` and the files beside it) |
| [rollup/](rollup/README.md) | Neuron Network itself: the sequencer, the node (`neuron-node`), and the programs placed in its first block, including `neuron_llm` |
| [programs/](programs) | Anchor programs for Solana: [allowance](programs/neuron_allowance/README.md), [check](programs/neuron_check/README.md), [receipts](programs/neuron_receipts/README.md), [settlement](programs/neuron_settlement/README.md), [bridge](programs/neuron_bridge/README.md) |
| [sdk/](sdk/README.md) | TypeScript clients for those programs |
| [plugins/agent](plugins/agent/README.md) | The plugin that connects an assistant running on Neuron Agent to the allowance and receipts programs |
| [site/](site/README.md) | neuronnetwork.dev: the landing page, roadmap, terminal, explorer, docs and reader picks. Static files, no build step |
| [deploy/](deploy/README.md) | The two services on Railway: `site` and `terminal` |
| [tests/](tests/README.md) | Tests for the Solana programs and the plugin, run on a local validator |
| [docs/](docs/README.md) | Planning notes from November 2026 and the brand board |
| [scripts/](scripts) | Small tools: the program reference for the docs, and the tests table below |
| [LICENSE](LICENSE) | The Apache License 2.0, which covers the code in this repo |
| [LICENSES/](LICENSES), [NOTICE](NOTICE) | Licenses and notices for the models and files we didn't write |

## Tests

<!-- tests:start (written by scripts/test-table.cjs, don't edit by hand) -->
| Suite | Where | Tests | Run it with | In the push checks |
|---|---|---|---|---|
| Solana programs and the agent plugin, on a local validator | `tests/` | 117 | `anchor test` | No |
| Solana programs, unit tests | `programs/` | 43 | `cargo test` | No |
| The rollup's sequencer | `rollup/sequencer/` | 110 (7 only run when asked for) | `npm run rollup:test` | No |
| The rollup's node | `rollup/node/` | 80 (1 only run when asked for) | `npm run rollup:test` | No |
| The model's math | `llm/core/` | 31 | `npm run llm:test` | No |
| The terminal's driver | `llm/*.test.cjs` | 69 | `npm run terminal:test` | Yes |
| **All** | | **450** | | |
<!-- tests:end -->

Last full run of every suite in the table: 2026-12-08, on one machine. All passed.

The counts come from the code (`npm run readme:tests`). `cargo test` reports five more program tests than the table, because Anchor adds one `test_id` to each program.

The rollup and model suites run the program files in `rollup/target/deploy`, not the source. Rebuild them first (`anchor build`, `npm run rollup:build-programs`, `npm run llm:build-programs`), or an old build fails tests the code would pass.

Checked by scripts of their own:

| What | Run it with |
|---|---|
| Post-quantum key formats, without a chain | `node llm/pq.test.cjs` (in the push checks) |
| Post-quantum keys against a real node | `node llm/pq.chain.test.cjs` |
| A whole story on a local node, compared with the same story on an ordinary computer | `node llm/story-check.cjs` |
| Real Solana clients (web3.js, spl-token, Anchor) against the node | `npm run rollup:smoke` |
| Checkpoints on a local validator | `npm run rollup:settlement-e2e` |
| A deposit and a withdrawal through the bridge, end to end | `npm run rollup:bridge-e2e` |

The push checks are the type check, the terminal's tests, the post-quantum format check and the tests table check ([.github/workflows/checks.yml](.github/workflows/checks.yml)). They are set to run on every push to `main`, but GitHub doesn't start them yet (see [Not yet](#not-yet)), so run them on your machine. They take a few seconds. The Rust suites and the validator suites aren't in the workflow. Run them on your machine before merging a change that touches them.

## Build and run

You need Rust 1.89.0 (pinned in `rust-toolchain.toml`), Solana CLI 3.0.x, Anchor 0.32.1 and Node 22 or newer.

A program you deploy or upgrade on devnet or testnet has to be built in the newer program format (sBPFv3), which needs Solana CLI 4.3 or newer. The builds above are the older format, which those networks still run but no longer accept. [programs/neuron_allowance](programs/neuron_allowance/README.md#on-devnet) has the steps.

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

## License

The code in this repo is under the [Apache License 2.0](LICENSE). The models and files we didn't write keep their own licenses, listed in [NOTICE](NOTICE). The license doesn't let anyone use the Neuron Network name or logo.
