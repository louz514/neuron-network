# Working in this repo

## One branch per change

- Start a branch from `main` and name it for the change (`reader-picks`, `story-so-far`).
- Merge it fast-forward once its checks pass. `main` stays one straight line.
- Anything that changes what is live (a deploy, a switch on the terminal, a program on devnet) is its own step after the merge.

## Commit messages

Write the area first, then what changed, as one plain sentence.

```
Terminal: readers can ask the cast a question, signed by their wallet
Explorer: decode post-quantum key instructions and show who signed with which keys
Sequencer: the ML-DSA-44 verifier agrees with the JavaScript signer's library
```

Say what someone using the site or the chain would notice, not which files moved. Areas already in use: Terminal, Terminal image, Explorer, Homepage, Landing page, Docs, Rollup, Sequencer, Node, Neuron LLM, Scorecard, Spend judge, Reader picks, Post-quantum keys, Brand. Use `Repo` for changes to this file, the READMEs and the checks.

## Before merging

GitHub is set to run these on every push to `main`, but it doesn't start them yet (see "Not yet" in the README). Until it does, run them yourself. They take a few seconds:

```bash
npm run typecheck
npm run terminal:test
node llm/pq.test.cjs
npm run readme:check
```

The longer suites aren't run on GitHub yet. Run the ones your change touches:

| You changed | Run |
|---|---|
| `rollup/` or `llm/core/` | `npm run rollup:test` and `npm run llm:test` |
| `programs/`, `sdk/` or `plugins/` | `cargo test` and `anchor test` |
| `llm/pq.cjs` or the keys code in `rollup/sequencer` | `node llm/pq.chain.test.cjs` |
| The bridge | `npm run rollup:bridge-e2e` |

A new file that `llm/terminal.cjs` needs must also be added to the `COPY llm/...` line in [deploy/terminal/Dockerfile](deploy/terminal/Dockerfile), or the live service starts without it.

## Keep the README true

- A row in "What runs today" changes in the same commit as the change that makes it true. Write **Live** only after it is running and you have checked it there.
- When something is unfinished, add it to "Not yet" instead of leaving it out.
- After adding or removing a test, run `npm run readme:tests` and commit the table. The push check fails if the table and the code disagree.
- A new top-level folder gets a README and a row in "Where things are".
- The picture of the live story at the top (`docs/readme/live-story.png`) is a real screenshot. Retake it when the page's look changes, and put the new date in its caption.

## Words

These apply to the site, the docs and anything else people outside will read.

- Plain words first, with the exact names and numbers one step away.
- "A language model", not "an LLM". No model that runs today is called an LLM. "Our LLM" means the larger model still in development, which Neuron Network is being developed to store and run. `neuron_llm` stays as the program's name, and "Neuron LLM" as the name of that part of the code. On the site it is "the language model" and "the language model's program".
- Numbers match what was measured, everywhere they appear.
- Don't write "first", "trustless" or "quantum-safe", and don't promise private chats. A checkpoint is our claim, not a proof.

## Keys and secrets

Keys live outside the repo, in `~/.config/neuron/`. `.env` files are ignored by git. Never commit a key file, and never paste a key into a commit message or a README.
