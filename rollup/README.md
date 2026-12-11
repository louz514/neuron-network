# Neuron rollup (sequencer v0)

A single-sequencer SVM chain built on Anza's [`solana-svm`](https://docs.rs/solana-svm) (Agave v3.0.13), the same execution engine as Solana mainnet, packaged as a library. Solana programs run **unchanged**. The rollup adds **`sol_infer`** syscalls for deterministic inference. This is layer 1 ("Execution") in [docs/02-architecture.md](../docs/02-architecture.md) and the Q1 "fork the SVM rollup stack" milestone.

**Why `solana-svm` and not a full Agave fork or an existing rollup stack:** no open-source SVM rollup we found both settles to Solana and allows custom syscalls. MagicBlock's validator appears to be source-available with commercial restrictions, and SOON settles to Ethereum. `solana-svm` is Apache-2.0, battle-tested on mainnet, and lets us build the syscall registry ourselves, which is where `sol_infer` lives. Consensus, gossip and turbine aren't needed for a single sequencer.

## What v0 does

| Piece | Where |
|---|---|
| Executes Solana transactions with Agave's `TransactionBatchProcessor`: BPF loaders, System and Compute Budget builtins, full standard syscall set | `sequencer/src/rollup.rs` |
| What a Solana Bank does around the SVM: admission checks (size and shape limits, sanitization, unique account keys, reserved sysvar/builtin accounts demoted to read-only, signature checks, a 150-block recent-blockhash window, duplicate rejection, compute-budget parsing), a per-block compute budget, fee-only rollback for failed transactions, and keeping the program cache in step with program accounts | `sequencer/src/rollup.rs` |
| Per-block clock (timestamp recorded in the block, so re-execution sees the same time), a **state root** (Merkle over every account; each account's leaf is kept until the account is written again, so a block hashes only what it changed, on several threads when that's megabytes) and a chained blockhash that commits to the block's transactions | `rollup.rs`, `state_root.rs` |
| `sol_infer_matmul_i8`: int8 × int8 → int32 matmul as a native syscall, charged in compute units, exact (no overflow within limits) | `sequencer/src/infer.rs` |
| `sol_infer_attn_i8`: one attention head of the Neuron LLM, run natively by calling the same `neuron-llm-core` function (`attend_head`) the program's bytecode build runs, so both give identical results. Charged `100 + ⌈t_len · (2·hs + 16) / 64⌉` CU | `sequencer/src/infer.rs`, `llm/core` |
| `sol_infer_layer_i8`: one whole transformer layer of the Neuron LLM (norms, attention, feed-forward), and `sol_infer_classify_i8`: the final norm, the classifier (in blocks for a big vocabulary) and picking the token. Both run the same `neuron-llm-core` functions as the bytecode build, read the weights where they lie and are charged before any work | `sequencer/src/infer.rs`, `llm/core` |
| Language models placed in the genesis state, already finalized: no upload, and the genesis state root commits to every weight (`[[genesis.models]]`) | `sequencer/src/models.rs`, `node/src/genesis.rs` |
| Demo SBF program calling the syscall, plus the same matmul in plain bytecode for comparison | `programs/infer_demo` |
| The runnable node: block loop, append-only block log, replay, Solana-compatible JSON-RPC + PubSub, settlement checkpoints | `node/` (`neuron-node`) |
| The bridge's node side: proof snapshots at checkpoint slots, `getAccountProof`, and the deposit relayer for [`neuron_bridge`](../programs/neuron_bridge/README.md) | `node/src/chain.rs`, `rpc.rs`, `bridge.rs` |

## Measured: what a multiply-add costs

From `tests/sol_infer.rs`, the same int8 matmul via plain SBF bytecode (Solana today) and via `sol_infer`, on the real SVM:

| Workload | Plain bytecode | `sol_infer` |
|---|---|---|
| 16×32×16 (8,192 multiply-adds) | 187,399 CU, **~23 CU per multiply-add** | 1,988 CU (94× cheaper) |
| 64×256×64 (1,048,576 multiply-adds) | exceeds the 1.4M CU transaction limit | 18,255 CU |

(Both include transaction overhead: account creation and parsing.)

**What this means for [docs/03-llm-on-solana.md](../docs/03-llm-on-solana.md):** a naive int8 loop on mainnet costs about 23 CU per multiply-add, so one 1.4M CU transaction does roughly 60k multiply-adds. An 8M-parameter model needs about 8M multiply-adds per token, so **~140 transactions per token** at this rate. That's above the doc's 4–100 estimate. Hand-optimized kernels (unrolling, packing four int8 values per register) should cut it by a few times, but Tier 1 will be measured in tens of transactions per token, not single digits. On the rollup, the same token is **one transaction** (~130k CU).

`MACS_PER_CU = 64` is a placeholder for the syscall's price. Calibrate it against real CPU throughput before anything depends on it.

## Build and test

```bash
anchor build                                    # neuron_allowance.so / neuron_settlement.so
npm run rollup:build-programs                   # infer_demo.so -> rollup/target/deploy
npm run rollup:test                             # sequencer + node tests, prints the CU comparison
npm run rollup:test-security                    # just the security regression tests
npm run rollup:smoke                            # real web3.js / spl-token / Anchor against neuron-node
npm run rollup:settlement-e2e                   # checkpoints on solana-test-validator (port 18899)
npm run rollup:bridge-e2e                       # deposit → relay → withdraw → settle → finalize, plus a restart
```

## The node (`neuron-node`)

```bash
npm run rollup:node                             # node/dev.toml: RPC http://127.0.0.1:8999, ws :9000
neuron-node --config node/dev.toml [--data-dir D] [--rpc-addr A] [--block-time-ms N] [--no-settlement]
neuron-node replay --data-dir D                 # re-execute from genesis, exit 1 on the first mismatch
neuron-node info --config C                     # genesis blockhash + state root (hex, base58)
neuron-node init-settlement --config C --admin <upgrade-authority keypair>
```

Point any Solana client at `http://127.0.0.1:8999` (`solana -u http://127.0.0.1:8999 …`, `new Connection(url)`, `AnchorProvider`).

- **Config** (TOML, or JSON): `data_dir`, `rpc_addr` (default `127.0.0.1:8999`), `block_time_ms` (400), `empty_block_ms` (2000), `rpc_auth_token`, `rpc_cors_origins`, `airdrop_max_lamports` (10 SOL; 0 disables), `tx_history_slots`, `[genesis]` (`genesis_time`, `accounts` by `pubkey` or `keypair` + `lamports`, `programs` by `program_id` + `path`, `faucet_keypair`, `models` by `path` + `address` + `program_id` + `authority`: language models placed in slot 0 already finalized, so nothing is uploaded and the genesis state root commits to every weight; see `sequencer/src/models.rs`), optional `[settlement]` (`solana_rpc_url`, `chain_id`, `sequencer_keypair`, `every_blocks`, `headers`), optional `[storage]` (`snapshot_every_slots` (1,000), `snapshots_keep` (3), `archive_max_bytes` (0: keep every block)). Relative paths are relative to the config file. `${NAME}` is expanded from the environment in `rpc_auth_token`, `solana_rpc_url`, `headers` values and every keypair path. See `node/dev.toml`.
- **Blocks:** transactions go to a mempool (at most 50,000 transactions and 64 MiB) after the same admission checks a block applies. A block is produced as soon as transactions are pending, at most one every `block_time_ms` from the start of the last (a block that ran longer is followed 10 ms after it ends, time for reads and new transactions), and an empty one after `empty_block_ms` of nothing, at wall-clock time. Each block's log line says how long it ran and how long its state root took. It takes transactions in arrival order while they fit (2,000 transactions, 48M requested compute units); the rest wait for the next block. A panic while producing a block exits the process (status 70); nothing of that block was persisted, so a restart replays to the last good block.
- **Persistence:** `data_dir/genesis.json` (resolved genesis, program ELFs copied to `data_dir/programs/` and model blobs to `data_dir/models/`, each pinned by sha256, genesis blockhash and state root) and `data_dir/blocks.jsonl`, one fsynced line per block: slot, timestamp, the transactions that landed as base64 bincode, their outcomes, blockhash, state root. Transactions rejected before execution changed nothing and are not recorded (their status is reported for 150 slots); replay re-checks every recorded transaction. Genesis files, program copies and directories are fsynced, and a new genesis is never created in a data dir that already has a `blocks.jsonl`. A restart replays the log (streamed) and refuses to start on any mismatch. An interrupted last line is dropped. Nothing changes state outside a block: `requestAirdrop` is a system transfer signed by the genesis-funded faucet.
- **Snapshots and archives (`[storage]`):** every `snapshot_every_slots` slots, and when the node stops (Ctrl-C or SIGTERM), it writes `data_dir/snapshots/snapshot-<slot>.bin`: the accounts that differ from genesis (a model placed at genesis never changes, so it's left out), the genesis accounts deleted since, the tip's header, the recent blockhashes and the signatures seen with them, ending in a SHA-256 of the file (`node/src/snapshot.rs`). A restart restores the newest snapshot that reads and restores (genesis rebuilt from the data dir, the snapshot's accounts on top, the state root recomputed and compared), re-executes the blocks recorded after it, and re-indexes the `tx_history_slots` blocks before it from their records (headers, transactions, the address index), so lookups work as before the restart. At each snapshot `blocks.jsonl` rolls over into `data_dir/blocks/blocks-<first>-<last>.jsonl`, gzipped in the background. Past `archive_max_bytes` the oldest archives are deleted, never one the oldest kept snapshot doesn't cover; `neuron-node replay` then starts from the oldest snapshot. Block records also carry return data and inner instructions, so re-indexed transactions read exactly as they did. Headers in memory are pruned with `tx_history_slots`.
- **Chain identity (genesis version 2):** the genesis hash commits to the genesis time and state root, and each blockhash to `(parent, slot, timestamp, state root, transactions root)`, where the transactions root is a Merkle root over the landed transactions' signatures and outcomes (status, fee, compute units). Data dirs (and settlement `RollupState`s) from before this are a different chain: the node refuses a version-1 `genesis.json` with an explanation; start a new data dir.
- **RPC:** HTTP JSON-RPC on `rpc_addr`, PubSub on port + 1. There is one sequencer, so every commitment is the same view, included transactions report `finalized`, block height = slot, and `lastValidBlockHeight` = slot + 150.
  - **Private by default:** bound to 127.0.0.1, no CORS headers, and browser WebSocket connections (any `Origin` header) refused, unless `rpc_cors_origins` lists the origin (`node/dev.toml` allows the local explorer page, `http://localhost:4173` and `http://127.0.0.1:4173`). With `rpc_auth_token`, every JSON-RPC and PubSub request needs `Authorization: Bearer <token>` or `?token=<token>` (401 otherwise). web3.js: `new Connection("http://host:8999/?token=…")` covers both HTTP and the WebSocket (web3.js keeps the query string), or pass `httpHeaders` plus a `wsEndpoint` with `?token=`. `GET /health` stays open.
  - **Health:** `GET /health` and getHealth report block production: `ok`, or once no block was produced for 3 × `empty_block_ms`, HTTP 503 `behind` and JSON-RPC `-32005`.
  - **Chain info:** getHealth, getVersion, getGenesisHash, getSlot, getBlockHeight, getEpochInfo, getLatestBlockhash, isBlockhashValid, getMinimumBalanceForRentExemption, getFeeForMessage, getRecentPrioritizationFees, getTransactionCount, getBlockTime, getFirstAvailableBlock, minimumLedgerSlot (both: the oldest slot whose transactions are held, 0 unless `tx_history_slots` prunes), getIdentity.
  - **Blocks (for explorers):** every slot from genesis to the tip is a block, empty heartbeat blocks included.
    - getBlock: `encoding` json, jsonParsed, base64 or base58; `transactionDetails` full, accounts, signatures or none; `rewards`.
      - It returns `{blockhash, previousBlockhash, parentSlot, blockHeight (= slot), blockTime, transactions | signatures, rewards: [], neuron: {stateRoot, txRoot}}`. Each transaction is getTransaction's JSON without `slot` and `blockTime`.
      - `neuron` (hex) is non-standard: with it, `blockhash = sha256("neuron-block-v2" ‖ previousBlockhash ‖ slot LE ‖ blockTime LE ‖ stateRoot ‖ txRoot)` can be checked. txRoot is all zeros for an empty block.
      - Slot 0 is genesis (`previousBlockhash` 1111…1111).
      - Errors: a slot past the tip gets `-32004` "Block not available for slot N"; a pruned slot gets `-32001` "Block N cleaned up …".
      - A `full` block larger than `max_response_bytes` gets `-32012`; use `signatures` plus getTransaction.
    - getBlocks(start, end?) and getBlocksWithLimit(start, limit): capped at 500,000 slots, checked as Agave does (`end` is clamped to the tip first). Errors are `-32602` "Slot range too large; max 500000" and "Limit too large; max 500000".
    - getSignaturesForAddress(address, {limit (default and max 1000), before, until}):
      - Newest first, ordered by slot and then by position in the block.
      - Each entry is `{signature, slot, err, memo: null, blockTime, confirmationStatus: "finalized"}`.
      - `before` and `until` are exclusive positions: they may be any landed transaction. An unknown `before` returns `[]`; an unknown `until` means no lower bound.
      - It's backed by an address index over every account key of each landed transaction. The index is built at block commit and rebuilt by replay, so it survives restarts, and it is pruned with `tx_history_slots`.
  - **Accounts:** getBalance, getAccountInfo, getMultipleAccounts (base64/base58; jsonParsed and base64+zstd are answered in base64; dataSlice), getProgramAccounts (dataSize/memcmp, withContext), getTokenAccountBalance, getTokenSupply, getTokenAccountsByOwner.
  - **Transactions:** sendTransaction (base58/base64, preflight unless skipPreflight, `-32002` with `{err, logs, unitsConsumed, …}`), simulateTransaction (sigVerify, replaceRecentBlockhash, accounts, innerInstructions), getSignatureStatuses, getTransaction (json, jsonParsed, base64, with `meta.innerInstructions`, so `emit_cpi!` events decode), requestAirdrop.
  - **WebSocket:** signatureSubscribe (notifies immediately if already processed), slotSubscribe, logsSubscribe, and their unsubscribes.
  - Legacy transactions only (v0 is rejected with a clear error).
  - **Limits:** see "Admission checks and limits" below. Batches of up to 100 requests; at most `max_concurrent_heavy` simulations and account scans at once (busy: `-32603`); getProgramAccounts, getTokenAccountsByOwner and getMultipleAccounts return at most 16 MiB of account data (`-32012`, narrow with filters or `dataSlice`); WebSocket: 1,024 connections, 100 subscriptions per connection, 64 KiB messages. A panic in a handler is answered as JSON-RPC `-32603`.
- **Bridge:** `[bridge]` (`relayer_keypair`, `poll_ms`, default 2000; needs `[settlement]` for the Solana RPC and chain id) runs the deposit relayer. It reads the Solana bridge's deposits at finalized commitment and submits `rollup_relay_deposit` for each one, in order, straight into the mempool. The relayer must be funded at genesis (it pays for wrapped mints and recipients' token accounts) and be the key `rollup_initialize` set. `--no-bridge` turns it off. `[[genesis.programs]]` takes an optional `upgrade_authority` (base58), recorded in the programdata like a Solana deploy: the rollup still refuses upgrades, so it only gates one-time setup such as `rollup_initialize`.
- **Account proofs (non-standard RPC):** with `[settlement]`, the node keeps the state root's leaves every `every_blocks` slots, the last `proof_snapshots` (default 32) of them; replay rebuilds them. That costs 64 bytes per account per snapshot. The poster checkpoints exactly those slots.
  - `getProofSnapshots` returns `[{slot, stateRoot}]`, oldest first.
  - `getAccountProof(pubkey, {slot?})` returns `{slot, stateRoot, leaf, leafIndex, leafCount, proof: [hex], account}` against that snapshot (the newest if `slot` is omitted).
  - The account is today's, and is only returned if it hasn't changed since that slot; otherwise prove it against a later snapshot. This is what `finalize_withdrawal` checks on Solana.
- **Settlement:** with a `[settlement]` section, a background task posts `post_checkpoint(slot, blockhash, state_root, prev)` to `neuron_settlement` (`GkewMsEjtawJfjikMb3EajZFgfSQdZpLXBxxVKTv3yqu`, state PDA `["rollup", chain_id LE]`) every `every_blocks` blocks, always at a slot that is a multiple of `every_blocks` (where the proof snapshots are). It is off the block path: retries (resyncs included) back off from 1s up to 60s, it resyncs from `RollupState` on restart and on WrongParent/SlotNotIncreasing, it caps each checkpoint at a 1,000,000-slot gap, and it refuses to extend an on-chain checkpoint that isn't one of its own blocks. The node refuses to start if `sequencer_keypair` can't be read. `solana_rpc_url` is typically a private provider URL with an API key (`https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`; `headers` for header-auth providers): every settlement log line and error is redacted (userinfo, query values, long path tokens and header values become `***`). Use separate keys for the faucet, the genesis funds and the sequencer.

## Admission checks and limits

Every transaction passes these before it is queued (whatever `skipPreflight` says) and again when a block includes it (so replay enforces them). A rejected transaction changes nothing, pays nothing and is not recorded.

| Check | Limit | Error (block / RPC) |
|---|---|---|
| Wire size | 64 KiB decoded; base64 ≤ 87,384 chars; base58 ≤ 1,683 chars (a Solana-sized transaction; base58 decoding is quadratic) | `SanitizeFailure` / `-32602` |
| Signatures | exactly `num_required_signatures` | `SanitizeFailure` / `-32013` |
| Static account keys | 38 (what fits in a 1,232-byte packet; Agave's compute-budget parser panics past it, and CPI indexes accounts as u8) | `TooManyAccountLocks` / `-32002` |
| Message | sanitized; account keys unique (`AccountLoadedTwice`), at most 64 locks; reserved sysvar and builtin accounts are demoted to read-only | `-32602` or `-32002` |
| Loader-v3 | top-level BPFLoaderUpgradeable instructions (deploy, upgrade, write, close, set-authority, extend, ...) are refused: programs are deployed at genesis | `InvalidProgramForExecution` / `-32002` |
| Compute budget | valid instructions; a block holds at most 48M requested CU | `WouldExceedMaxBlockCostLimit` (the node defers instead) |
| Signatures, blockhash, duplicates | valid; one of the last 150 blockhashes; not already landed | `SignatureFailure` `-32003`, `BlockhashNotFound`, `AlreadyProcessed` |

A resubmitted transaction that already landed returns its signature without being queued again. Duplicate detection keeps a signature only while its blockhash is in the 150-block window.

The program cache is checked against each program's deployment slot (`check_program_modification_slot`) and programs changed by a block are merged into it, so a redeploy (admin `deploy_program`, or a loader-v3 CPI) runs the new code from the next block, a closed program stops running, and the SVM's random cache eviction can't change results.

`sol_infer_matmul_i8` takes `flags = 0` only and an output of at most 10 MiB, maps the output before doing any work, and computes straight into it.

`sol_infer_classify_i8` takes the address of a 72-byte struct (x, rms, classifier, scales, rng and output addresses; then `dim, vocab, temp_q16, min_p_q16, flags`, and the number of classifier blocks). Flag bit 0 adds a repetition penalty: 16 more bytes, the address and count (at most 256) of recent token ids and the penalty in Q16.

`sol_infer_attn_i8` takes one argument, the address of a 72-byte struct (six u64 VM addresses: query, transposed keys, key scales, values, value scales, output; then `aq: i64`, and `hs, ms, t_len, flags: u32`). It requires `1 ≤ hs ≤ 64`, `1 ≤ t_len ≤ ms ≤ 4096` and `flags = 0`, charges before any work, maps the `hs`-value output first, and copies only the `t_len` attended positions of each key row. The LLM end-to-end tests (`sequencer/tests/llm.rs`) compare the whole session with a host run after every layer.

Timestamps: a block's timestamp is the sequencer's wall clock (never going backwards, with no upper bound), so run NTP on the sequencer.

Known limits, not yet addressed: account scans are O(all accounts) per call (no owner index), and the state root, though it only rehashes the accounts a block wrote, rebuilds its Merkle tree over every account's leaf each block; block headers stay in memory for every slot (144 bytes each); landed transactions, and the getSignaturesForAddress index over them (16 bytes per account key per transaction), do too unless `tx_history_slots` is set.

- `fixtures/spl_token.so`, `fixtures/spl_associated_token_account.so`: dumped from mainnet (`solana program dump`). sha256 `8190d3f7…a697` and `6804554e…374d`.
- `programs/infer_demo` is its own workspace, resolved for the Rust 1.84 SBF toolchain. Mainnet would reject it at deploy time, because `sol_infer_matmul_i8` only exists here.

## Big models

A chain can be created with room for models of a billion parameters or more. It is off by default, and a chain that already exists can't take it on, because it changes what the genesis state may hold:

```toml
[upgrades]
big_models = true
```

It takes a rule of its own because one layer of SmolLM2-1.7B is 67.3 MB, and the layer call reads a layer's weights in one piece. Solana's runtime (`solana-program-runtime` 3.0.13 here) never hands a program an account over 10 MiB, and a transaction on Solana may ask for 1.4M compute units and load 64 MiB of accounts. With `big_models`:

| | A chain without it | With `big_models` |
|---|---|---|
| A model's unit (a layer, a classifier block) placed at genesis | at most 10 MiB | a unit over 10 MiB gets an account of its own, at most 128 MiB. The rest of the model is cut as before |
| Compute units one transaction may ask for | 1,400,000 | 3,000,000 |
| Account data one transaction may load | 64 MiB | 256 MiB |
| `sol_infer_layer_i8` | weights in the program's memory | flag bit 0 (`LAYER_WEIGHTS_BY_ACCOUNT`): the weights are read where they lie, in one of the transaction's accounts, and never copied into the VM |
| `sol_infer_classify_i8` | at most 2^26 multiply-adds | at most 2^28, as for a layer |
| `sol_infer_account_read(key, offset, dst, len)` | not there | copies at most 1,024 bytes of one of the transaction's accounts: enough for a program to check a part's header |

The block's budget stays 48M requested compute units, and a transaction still names at most 38 accounts.

The program's side is instruction `11`, StepInPlace (`programs/neuron_llm`, the rollup build). The layers it will read are in the transaction without being among the instruction's accounts: a client names them on the Compute Budget instruction, which ignores its accounts. The program reads each one's header with `sol_infer_account_read`, checks it against the model's own table of parts, and passes its address to the layer call. A part that isn't the model's is refused (`sequencer/tests/llm.rs`, `llm_in_place_parts_are_checked`).

Measured with SmolLM2-1.7B-Instruct on a local chain (an M4 Pro laptop, `node llm/story-check.cjs --model smollm2-1.7b-instruct`):

| | |
|---|---|
| The model at genesis | 1.72 GB in 38 accounts. 24 of them are one layer each, 67.3 MB, read in place |
| Starting the node with it | 22 to 26 seconds |
| Transactions per position | 13: twelve with two layers each, one for the classifier |
| A transaction with two layers | 2.22M compute units at the start of a text, 2.49M at position 1,828 of the 2,048 the model can hold |
| The classifier's transaction | 1.63M compute units |
| Speed | about 5.5 positions a second, 16 transactions to a block |
| A long text | a prompt of 1,816 tokens and 12 new ones: 21,936 transactions in 351 seconds, none failed, and the reply the same as the host's token for token |

Two chains created from the same accounts have the same genesis hash whether or not `big_models` is set. The setting is recorded in `genesis.json`, not in the hash. A genesis that holds a big model can only be made with it.

## Tests

- **Basics:** transfers and fees; rejects replays, stale blockhashes and forged signatures; failed transactions pay only the fee; the clock never goes backwards; two sequencers fed the same inputs produce identical blockhashes and state roots.
- **Security regressions** (`sequencer/tests/security.rs`, `node/tests/security.rs`, `node/tests/private_rpc.rs`; each reproduced its finding before the fix): duplicate account keys minting lamports; a 40-key transaction panicking block production; redeployed programs running stale code, and random cache eviction changing results with 600 programs loaded; loader-v3 instructions; extra signatures; reserved accounts; blockhash and genesis-hash commitments; the block compute budget; signature expiry; skipPreflight admitting unsigned 1.4 MB transactions and junk squatting real signatures; rejected transactions in the log; health; RPC limits (batches, scans, concurrency, base58), hostile inputs, airdrop caps, bounded indexes, genesis safety; bearer-token auth over HTTP, WebSocket and `solana-rpc-client`, CORS and WebSocket origins, WebSocket limits, startup without the sequencer key; credential redaction and `${ENV}` expansion (unit tests).
- **Compatibility:** the exact `neuron_allowance` ELF from `anchor build`, with mainnet's SPL Token and ATA programs: create a mint, create an allowance (Anchor → ATA → System/Token CPIs), fund it, spend $3 within the rules, and get `NeedsApproval` at $12.
- **`sol_infer`:** matches the Rust reference, the bytecode vs syscall cost comparison, a 1M multiply-add call, invalid dimensions failing the transaction (fee still paid), and deterministic results across sequencers.
- **Unit:** matmul exactness at the maximum inner dimension, dimension limits, cost scaling, and state-root sensitivity.
- **Node API** (`sequencer/tests/node_api.rs`): simulation matches execution and commits nothing; per-transaction balances within a block; inner instructions; fees; account scans.
- **Node** (`node/tests`):
  - Replay: restart rebuilds the same state root; a tampered state root, timestamp or transaction is caught, both by `replay` and at startup; a torn last line is dropped; program ELFs are pinned by hash.
  - RPC response shapes: preflight errors, statuses, getTransaction, tokens, filters and simulation; the real `solana-rpc-client` end to end; WebSocket subscriptions.
  - Explorer (`node/tests/explorer.rs`, plus `rpc::tests::block_ranges_follow_agave` for the 500,000-slot cap):
    - getBlock shapes in every `transactionDetails` mode and encoding, with the blockhash recomputed from `neuron`.
    - Empty blocks, genesis, and missing or invalid slots.
    - getBlocks and getBlocksWithLimit, including the limit cap.
    - getSignaturesForAddress ordering, `before`/`until` pagination, the default limit of 1000 and the bad-limit errors.
    - The index surviving a restart, and `tx_history_slots` pruning blocks and the index, down to an empty index.
    - The response bound on full blocks.
  - The local explorer's origins from `node/dev.toml`: CORS preflight and response headers, the WebSocket origin check, and other origins refused (`private_rpc.rs`).
  - `settlement_e2e` (ignored by default): init (upgrade authority only), posting, restart and resync, and the program's WrongParent and SlotNotIncreasing errors.
- **JS smoke** (`node/tests/smoke.cjs`): requestAirdrop + confirmTransaction, sendAndConfirmTransaction, createMint/getOrCreateAssociatedTokenAccount/mintTo/getAccount, getTransaction logs and inner instructions, a failing transfer's preflight logs, simulate, getProgramAccounts, onLogs, Anchor (`neuron_allowance` `.rpc()`, `AnchorError` NeedsApproval, `emit_cpi!` events), explorer calls (`getBlock`, `getParsedBlock`, `getBlockSignatures`, `getBlocks`, getBlocksWithLimit, `getSignaturesForAddress` with `before`/`until`, `getParsedTransaction`, the `neuron` field and an empty heartbeat block), then `replay`.

## Not yet (next milestones)

1. **Fraud proofs:** `replay` re-executes from genesis today; next is proving a single disputed block against a posted state root. The bridge is built ([`neuron_bridge`](../programs/neuron_bridge/README.md)), so this is what makes its withdrawals trustless rather than trusted-sequencer.
2. **Bridge follow-ups:** a proof buffer for rollups past 262,144 accounts (proofs deeper than 18 levels don't fit one transaction), and closing relayed `Deposit` records and old claims to return rent.
3. **RPC gaps:** versioned (v0) transactions and address lookup tables, parsed (jsonParsed) account and instruction data, memo parsing in getSignaturesForAddress, token balances in transaction meta, and history beyond what's in memory (pruned slots are only in the block log and its archives).
4. **More `sol_infer`:** whole layers and the classifier run natively (`sol_infer_layer_i8`, `sol_infer_classify_i8`), and SmolLM2-360M-Instruct runs on them. SmolLM2-1.7B-Instruct runs on a local chain with `big_models` (above); the live chain doesn't have it. Next the GPU path (Tier 3).
5. **In-rollup program deploys:** v0 deploys programs at genesis/admin level only, and refuses top-level loader-v3 instructions. The program cache already follows deploys, upgrades and closes (including by CPI), so enabling them is mostly a policy decision (who may deploy, and fees for it).
