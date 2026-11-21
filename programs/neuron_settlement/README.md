# neuron_settlement

Records the Neuron rollup's history on Solana. The sequencer posts a **checkpoint** (slot, blockhash, state root) for rollup blocks, and the program makes the posted history one unbroken line:

- **Forward only:** each checkpoint's slot must be greater than the last.
- **Linked:** each checkpoint names the previous checkpoint's blockhash (the first one names the rollup's genesis blockhash).
- **Tamper-evident:** every checkpoint is folded into a hash chain, `chain = sha256("neuron-settlement-chain-v1" ‖ prev ‖ slot ‖ blockhash ‖ state_root)`. Replaying the `CheckpointPosted` events must reproduce `RollupState.chain` (`sdk/src/settlement.ts`).
- **Recent roots on chain:** the last 8 `(slot, state_root)` pairs, so `verify_state_root` can be checked on chain. [`neuron_bridge`](../neuron_bridge/README.md) proves withdrawals against them (by CPI). Keep the challenge period under ~7 checkpoint intervals, or no recent checkpoint is ever old enough to verify.

One `RollupState` PDA per rollup: `["rollup", chain_id u64 LE]`.

| Instruction | Signer | Notes |
|---|---|---|
| `initialize(chain_id, sequencer, genesis_blockhash, genesis_state_root)` | admin = the program's **upgrade authority** | Stops anyone from front-running the canonical PDA for a chain id (`NotUpgradeAuthority`). `neuron-node info` prints the genesis values. |
| `post_checkpoint(slot, blockhash, state_root, prev_blockhash)` | sequencer | Errors 6000 `Paused`, 6001 `SlotNotIncreasing`, 6002 `WrongParent`, 6004 `SlotGapTooLarge` (at most 1,000,000 slots past the latest, so one bogus checkpoint can't brick settlement) |
| `verify_state_root(slot, state_root)` | none | Fails while paused, for invalidated or unknown checkpoints (6003), and until the checkpoint is older than the challenge period (6005 `ChallengeWindowOpen`). Callers must pin the RollupState address they trust. |
| `set_sequencer` / `set_paused` / `set_challenge_period` | admin | Rotating the sequencer revokes the old key immediately |
| `invalidate_checkpoint(slot)` | admin | Marks a recent checkpoint unverifiable (a bad state root) |
| `rewind(to_slot)` | admin, while paused | Resets the latest checkpoint to a valid recent one, invalidates everything after it, and folds a rewind record into the chain (`sdk: replaySettlementChain` handles `{ rewind: true }`) |
| `propose_admin` / `accept_admin` | admin, then the new admin | Two-step handover: a typo can't brick admin control |

**Interface note:** the sequencer node reads `RollupState` by raw byte offset to resync after restarts. Field order is fixed, and both a Rust unit test and `tests/neuron_settlement.ts` check the offsets.

## Trust model today

A checkpoint is the sequencer's *claim*. The program guarantees the claims form one consistent, append-only chain signed by the sequencer key, but not that each state root is correct. That needs the next layer: a challenge window plus fraud proofs that re-execute a disputed block (the node's `replay` is the off-chain half), or validity proofs. Until then, treat rollup state as trusted-sequencer state. The bridge is kept conservative to match: withdrawals wait out the challenge period, and deposits have per-asset caps and a pause switch.


## Tests

`cargo test -p neuron_settlement --lib` (chain sensitivity, rewind domain, byte layout) and `tests/neuron_settlement.ts` (10 tests): genesis, a linked chain the SDK replays, rejecting backwards/unlinked/unauthorized checkpoints, two-step admin, the recent-roots ring, the raw byte layout, upgrade-authority-only initialize, pause/challenge-window/invalidation on verify, the slot-gap bound, and rewind (with chain replay).
