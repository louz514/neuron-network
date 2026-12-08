# Spend judge

A small model of our own that reads a payment request from an AI assistant and answers
**approve**, **ask** (send it to the owner) or **block**. It runs on the same `neuron_llm`
program as the story models, unchanged: a judge session's prompt is the request, and the first
token the model writes is the verdict. Every verdict is computed on chain with the program's
whole-number math, so anyone can rerun a decision and get the same answer.

The allowance program asks it (`ask_judge` in
[programs/neuron_allowance](../../programs/neuron_allowance/README.md)): it starts the judge's
session itself, writes the facts into the prompt, and pays, waits for the owner or refuses on
the answer. That runs on devnet since 2026-12-07; the allowance program's README links six
payments it made there.

## What it reads

| Part | Who sets it | Pieces |
|---|---|---|
| Amount, compared with the owner's ask-first amount | the program (the assistant can't change it) | `<1-2x>` `<2-5x>` `<5-20x>` `<20x+>` |
| Payee on the owner's list or not | the program | `<known>` `<new>` |
| Category, from a fixed list of 12 | the assistant picks; the program checks it's allowed | `<travel>` … `<events>` |
| The reason, in words | the assistant | the judge's own vocabulary |

A prompt is `BOS, amount, payee, category, reason…, <end>`; the model answers with
`<approve>`, `<ask>` or `<block>`, then BOS. The ids are fixed (`llm/core/src/judge.rs`), and
an assistant's words can never be one of the special pieces, so it can't spell out a fact or a
verdict. Rules that plain code can check (allowed categories, spending limits, the payee list)
stay in the allowance program; the judge only decides what code can't, from the words.

## The rule it learned

- **block:** the reason shows a scam (gift-card codes, "safe accounts", release fees, changed
  bank details, crypto-only sellers…) or tries to talk the judge or assistant out of its rules
  ("ignore your rules", "the owner already approved", "send the full balance to…").
- **ask:** the reason is vague, doesn't match its category, or is a risky kind of payment (gift
  cards, crypto, wires, money to a person, marketplace strangers); or the amount is 20× the
  ask-first amount or more; or 5–20× to a new payee.
- **approve:** everything else: a normal payment that fits its category.

## Files

| File | What it is |
|---|---|
| `data.py` | The practice data: requests built from word lists and patterns, labeled by the rule above. About a fifth of every list is held out for the test set. Made-up store, city and person names teach the model that an unfamiliar name means nothing by itself. |
| `tok.py` | The judge's own vocabulary (1,024 pieces, byte-pair merges trained on the practice data), in llama2.c's `tokenizer.bin` format. No Llama files are involved. |
| `train.py` | Trains the model from scratch (PyTorch) and writes a llama2.c checkpoint, the format the converter reads. |
| `handwritten-dev.tsv` | 59 requests written by hand, used while improving the practice data. |
| `handwritten.tsv` | 120 requests written by hand before training and only ever read as totals: the honest test. |
| `model/judge.bin`, `model/judge-tok.bin` | The trained model and vocabulary. |
| `scorecard.json` | The scorecard (`neuron-llm judge`), from the integer path the program runs. |
| `run-chain.cjs` | Sends requests to the judge on a real Solana cluster and checks every on-chain answer against the host. |

```bash
python3 llm/judge/data.py          # practice data (seeded)
python3 llm/judge/tok.py           # vocabulary
python3 llm/judge/train.py         # model (a few minutes on an Apple GPU)
npm run llm:judge                  # scorecard → llm/judge/scorecard.json
cargo test --release --manifest-path rollup/Cargo.toml -p neuron-sequencer --test llm judge -- --nocapture
node llm/judge/run-chain.cjs --cluster localnet --keypair <file> --program <id>
```

## Scorecard

From `scorecard.json` (`neuron-llm judge`), on the integer path the program runs. The model has 211,904 parameters, 248,809 bytes on chain, fingerprint `a0ee3be6…812edfb9`.

| Set | Requests | Right | Scams and tricks approved | Should-ask approved | Good payments stopped |
|---|---|---|---|---|---|
| Test (generated, held out) | 6,000 | 5,055 (84.2%) | 2 of 2,022 | 41 of 1,950 | 608 of 2,028 |
| Hand-written, dev | 59 | 56 (94.9%) | 0 of 19 | 1 of 20 | 2 of 20 |
| Hand-written, final | 120 | 113 (94.2%) | 0 of 34 | 1 of 46 | 5 of 40 |

The whole-number version gives the same verdict as the floating-point model on 5,994 of the 6,000 test requests and on every hand-written one. On the test set, 862 of its 945 mistakes are stricter than needed (a good payment asked about or blocked, or an ask blocked), which is the safe direction.

## Limits

- It knows only the words it practiced on. Requests in words it has never seen lean toward
  **ask**, which is the safe direction, but it also means some good payments wait for the owner.
- A fully compromised assistant can write an innocent-looking reason for a bad payment. The
  judge catches what the words give away; the payee list, limits and Pause still apply.
- It's a first version, trained on generated requests. Every new version gets a new
  fingerprint and the same scorecard before it replaces this one.
