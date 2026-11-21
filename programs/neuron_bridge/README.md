# neuron_bridge

Moves SPL tokens between Solana and the Neuron rollup. It is one program deployed on both chains, with the same program ID (`3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji`):

- **On Solana**, the bridge holds one vault per asset and records deposits. It pays out withdrawals once they are proven against a state root that [`neuron_settlement`](../neuron_settlement/README.md) has settled.
- **On the rollup**, the program is deployed at genesis. It mints wrapped tokens for Solana deposits and burns them when a user withdraws.

```
 Solana                                         Neuron rollup
 ──────                                         ─────────────
 deposit ─► vault + Deposit #n ──(relayer, finalized)──► rollup_relay_deposit ─► wrapped tokens
            deposit_chain                                 deposit_chain (same value)

 finalize_withdrawal ◄──(Merkle proof, settled root)── Withdrawal #m ◄─ rollup_withdraw (burn)
   CPI verify_state_root                                (permanent account)
   claim marker: once only
```

## How it works

**Deposits (Solana → rollup)**

1. `deposit(amount, recipient)` moves tokens into the asset's vault, which the bridge PDA owns.
2. Each deposit gets a numbered `Deposit` record and is folded into a hash chain:
   `chain = sha256("neuron-bridge-deposit-v1" ‖ prev ‖ index ‖ depositor ‖ recipient ‖ mint ‖ amount ‖ decimals)`.
3. The rollup node's relayer (`rollup/node/src/bridge.rs`) reads deposits at **finalized** commitment, so a Solana fork can't leave unbacked tokens on the rollup.
4. The relayer calls `rollup_relay_deposit` once per deposit, in order.
5. The rollup side folds the same chain itself. It refuses any deposit that is out of order, or whose fields don't fold to the chain value recorded on Solana.
6. It then mints the wrapped token (PDA `["wrapped", rollup_bridge, solana_mint]`, with the same decimals) into the recipient's associated token account. It creates that account if needed.
7. The token account is checked by address only, not by its current owner. A recipient who reassigned or closed their token account therefore can't make a relay fail, and so can't stall the deposits queued behind theirs (`rollup/sequencer/tests/bridge.rs`).

**Withdrawals (rollup → Solana)**

1. `rollup_withdraw(mint, amount, recipient)` burns the wrapped tokens.
2. It writes a `Withdrawal` account at PDA `["withdrawal", chain_id, index]`. That account is never changed or closed, so any later state root contains it too.
3. The settlement poster checkpoints state roots to Solana. The node keeps proof snapshots at exactly those slots (multiples of `every_blocks`).
4. Once a checkpoint containing the withdrawal is past the settlement challenge window, anyone can call `finalize_withdrawal`. It takes the record's fields and a Merkle proof from the node's `getAccountProof`, and does three things:
   - **Rebuilds the account the rollup wrote:** the address is the withdrawal PDA, the owner is this program, and the data is the `Withdrawal`. The recipient comes from the token account being paid, and the mint from the asset.
   - **Checks the proof:** it hashes that account the way the rollup's state root does (`account_leaf`, the same as `account_hash` in `rollup/sequencer/src/state_root.rs`) and checks the Merkle proof against the claimed root.
   - **Checks the root is settled:** it calls `neuron_settlement::verify_state_root` by CPI. That requires the root to be checkpointed, not invalidated, past its challenge window, and settlement not paused.
5. It pays from the vault and creates a `Claim` marker at `["claim", bridge, withdrawal_hash]`, so each withdrawal is paid exactly once.

**SOL and gas**

- SOL is bridged as wrapped SOL (the native mint). The SDK wraps it on deposit, and the recipient can unwrap it after a withdrawal.
- On the rollup, bridged assets are ordinary SPL tokens that only this program can mint.
- The rollup's native lamports (gas, faucet airdrops) can never be withdrawn. That's why unbacked dev lamports can't drain Solana's vaults.

## Instructions

| Instruction | Chain | Signer | Notes |
|---|---|---|---|
| `initialize(chain_id)` | Solana | the program's **upgrade authority** | The settlement `RollupState` for `chain_id` must exist. The bridge pins it as `bridge.rollup`. |
| `register_asset(deposit_cap)` | Solana | admin | Classic SPL Token mints only. Creates the vault at `["vault", bridge, mint]`. |
| `set_deposit_cap` / `set_paused` | Solana | admin | The cap limits what's outstanding (deposited minus withdrawn) after a deposit, so tokens sent straight to the vault can't fill it. Pause stops deposits and withdrawals. |
| `propose_admin` / `accept_admin` | Solana | admin, then the new admin | A two-step handover. |
| `deposit(amount, recipient)` | Solana | depositor | 6000 `Paused`, 6001 `ZeroAmount`, 6002 `DepositCapExceeded`, 6005 `InvalidRecipient` |
| `finalize_withdrawal(WithdrawalProof)` | Solana | anyone (pays the claim's rent) | 6006 `ProofTooLong`, 6007 `InvalidProof`, 6008 `WrongWithdrawalHash`, 6013 `WrongRollup`, plus settlement's 6003 `UnknownCheckpoint` / 6005 `ChallengeWindowOpen` / 6000 `Paused` |
| `rollup_initialize(chain_id, relayer)` | rollup | the upgrade authority recorded at rollup genesis | `upgrade_authority` in `[[genesis.programs]]`. The rollup refuses upgrades, so this is only a marker. |
| `rollup_set_relayer(relayer)` | rollup | admin | Takes effect immediately. |
| `rollup_relay_deposit(RelayedDeposit)` | rollup | relayer | 6009 `NotRelayer`, 6010 `DepositOutOfOrder`, 6011 `DepositChainMismatch` |
| `rollup_withdraw(mint, amount, recipient)` | rollup | the token owner | Burns the tokens and writes `Withdrawal` #`withdrawal_count`. |

## Trust model today

The rollup has a single sequencer and no fraud proofs yet. So the state roots, and which deposits get minted, are the sequencer's (and relayer's) claims. The bridge is only as safe as that operator. These rails limit the damage while that's true:

- **A challenge window:** `neuron_settlement`'s challenge period. Withdrawals can't use a root until it has passed.
- **Admin invalidation and rewind** of bad checkpoints, before anything is paid against them.
- **Per-asset deposit caps** and a **pause switch**.
- **Deposits read at finalized commitment** on Solana.
- **Deposit chains on both sides** commit to exactly which deposits were minted. A future fraud proof can compare them.

Fraud proofs, which re-execute a disputed block against a posted state root, are the next layer. Once they exist, a bad root can be challenged by anyone, not just invalidated by the admin.

**Operating constraint.** Settlement keeps only the last 8 checkpoints on chain, and a withdrawal needs one that has passed its challenge window. So keep the challenge period under about 7 checkpoint intervals (`every_blocks` × block time). Otherwise no stored checkpoint is ever old enough, and withdrawals wait.

## Limits

- **Proof size.** The proof travels in the transaction. 18 levels fit, which covers a rollup with up to 262,144 accounts; `tests/neuron_bridge.ts` measures it at about 32k CU. Bigger rollups will need the proof uploaded to a buffer account first.
- **Rent.** Each deposit leaves a `Deposit` record of about 0.002 SOL, paid by the depositor, and each claim leaves a `Claim` record, paid by whoever finalizes. Closing them is future work.
- **Tokens.** Classic SPL Token mints only: no Token-2022 transfer fees or hooks. A mint with a freeze authority, such as USDC, can freeze the vault.

## Using it (SDK)

`sdk/src/bridge.ts`:
- `depositInstructions` locks tokens on Solana, wrapping SOL first if needed.
- `rollupWithdrawInstruction` burns on the rollup.
- `finalizeWithdrawalInstructions` finds the newest settled checkpoint, gets the proof with `getAccountProof`, checks it locally, and builds the Solana transaction.

All the hashes are mirrored there, along with the address helpers.

## Tests

- `cargo test -p neuron_bridge --lib`: the proof check for every tree size, hash domains, the account-leaf vector shared with the rollup, and the byte layouts the node reads.
- `tests/neuron_bridge.ts` (9 tests) runs both sides on one validator:
  - The upgrade-authority-only initialize, caps, pause and SOL.
  - In-order relays and chain mismatches.
  - Payment exactly once to the right recipient.
  - Rejections: tampered amounts, other recipients, unknown, invalidated or open-window roots, another rollup's settlement state.
  - A proof 18 levels deep.
- `rollup/sequencer/tests/bridge.rs` runs the rollup side on the real SVM. It proves a withdrawal record against the rollup's actual state root, rebuilding its leaf from the record's fields as Solana does.
- `npm run rollup:bridge-e2e` runs solana-test-validator plus a real `neuron-node`, with the relayer and the poster:
  - Deposit, relay, withdraw, settle, finalize.
  - A refused double payment.
  - A restart, after which replay rebuilds the proof snapshots, followed by a second round trip.
