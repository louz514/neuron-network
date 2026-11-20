# neuron_receipts

The "Verified" checkmark. Every model call and tool call an assistant makes becomes a receipt. Receipts are batched into a Merkle tree, and only the root goes on chain. Anyone can later prove a single receipt was in a posted batch, and prove that no batch was dropped or edited.

Covers the Phase 1 receipt hook from [docs/04-openhermit-integration.md](../../docs/04-openhermit-integration.md) and the receipts part of layer 7 in [docs/02-architecture.md](../../docs/02-architecture.md).

## Why one account per assistant

A rent-paying account per batch costs about $0.25 each. At one batch a minute that's $360 a day per assistant. Instead each assistant has one constant-size `ReceiptLog`:

- **Genesis per log.** Each log's chain starts from `sha256(domain ‖ log ‖ owner ‖ agent_id ‖ creation slot)`, emitted in `LogCreated`, so a closed and re-created log starts a visibly different history (`sdk: receiptsGenesisChain`).
- **Hash chain.** Every `post_batch` folds the batch into `chain = sha256(domain ‖ prev ‖ index ‖ root ‖ count ‖ first_at ‖ last_at ‖ data_hash)`. Replaying the `BatchPosted` events from genesis must reproduce the on-chain value, so a complete, untampered batch history is provable from one 32-byte field.
- **Recent roots.** The last 8 roots stay in the account, so `verify_receipt` can check a recent receipt directly on chain, for example an escrow releasing payment for a verified task.
- **Cost.** Posting is a normal transaction fee (fractions of a cent). No accounts are created per batch.

## Receipts and hashing

Receipts are JSON (see `sdk/src/receipts.ts`), hashed with deterministic JSON (sorted keys, no whitespace):

| | Hash |
|---|---|
| Leaf | `sha256(0x00 ‖ canonical_json(receipt))` |
| Node | `sha256(0x01 ‖ left ‖ right)`; an odd last node is promoted unchanged |
| Batch file | `data_hash = sha256(canonical_json(receipts[]))`, the exact bytes to publish (`sdk: publishableBatch`) |
| Private contents | Runtimes commit prompts, outputs, args and results with `HMAC-SHA256(salt, canonical_json(value))` and a random per-receipt salt (`sdk: saltedHashJson`), so short or guessable values can't be brute-forced from a published receipt. Revealing one salt opens one receipt. |

A **model receipt** records provider, model, `requestHash` (exactly what was sent), `outputHash`, usage and timing. A **tool receipt** records tool, `argsHash`, `resultHash`, ok, timing and an optional `payment`. Prompts and outputs never go on chain, only their hashes.

**Payments link to receipts.** When an assistant pays from `neuron_allowance`, the payment's 32-byte `memo` is the receipt leaf. The activity feed reads the `Spent` event, finds that leaf in a batch and checks it. That's the tap-for-proof flow, tested end to end.

## Accounts and instructions

`ReceiptLog` PDA: `["receipts", owner, agent_id]`, using the same `agent_id` as the assistant's allowance.

| Instruction | Signer | Notes |
|---|---|---|
| `create_log(agent_id, authority)` | owner | `authority` posts batches (the assistant's session key or its runtime) |
| `post_batch(expected_batch_index, root, leaf_count, first_at, last_at, data_hash)` | authority | Must name the log's next index (`UnexpectedBatchIndex` otherwise), so a retried post can never create a duplicate batch or be saved under the wrong index. `leaf_count > 0`, `first_at <= last_at` (unix seconds). A relayer can pay the fee. |
| `verify_receipt(batch_index, leaf, leaf_index, proof)` | none | Errors unless the leaf is in that recent batch. Free to call via simulation; other programs can CPI into it, but must pin the log address they trust (anyone can create a log). |
| `set_authority(key)` | owner | Rotation revokes the old key immediately |
| `close_log` | owner | Old batches stay provable from their events |

## Trust model (Phase 1)

A receipt proves what the runtime *says* happened, and that the record hasn't changed since it was posted. It doesn't yet prove the model really produced that output. That's the job of the later verification layer (staked operators, re-execution, slashing) in [docs/03-llm-on-solana.md](../../docs/03-llm-on-solana.md). The batch file should be published (via `data_hash`) so receipts stay checkable if the runtime disappears.

## Tests

- `cargo test -p neuron_receipts --lib`: Merkle proofs for tree sizes 1–33, tampering cases, and chain sensitivity to every field.
- `tests/neuron_receipts.ts` (7 tests): on-chain verification of SDK-built proofs, tampering, authority rotation, ring rollover with hash-chain replay, and the payment ↔ receipt checkmark.
