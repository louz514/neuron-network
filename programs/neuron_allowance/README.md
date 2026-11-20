# neuron_allowance

"Give your AI an allowance." Each assistant gets a USDC vault it can spend from with its own session key, but only inside rules the owner sets. Anything outside the rules becomes a request the owner approves or declines.

Covers base-layer items 3 (wallets and permissions) and 6 (payments) from [docs/02-architecture.md](../../docs/02-architecture.md).

## What users see vs what the program does

| User sees | On chain |
|---|---|
| "Spend up to $20 a week" | `period_limit` + `period_seconds`, enforced in `spend` |
| "Ask me before anything over $10" | `approval_threshold`; bigger payments must go through `request_spend` |
| "Only buy from these stores" | `restrict_payees` + one `PayeeEntry` PDA per allowed wallet |
| Pause button | `set_paused`, which blocks `spend` and `request_spend` |
| "Found a $274 flight. Book it?" | `request_spend` → `approve_request` / `cancel_request` |
| Fire the assistant / cash out | `close_allowance` / `withdraw` |
| Activity feed with verified lines | `Spent` events carrying a 32-byte `memo` (hash of the off-chain receipt), emitted as authenticated CPI events (`sdk: cpiEventsOf`) |

## Accounts

| Account | Seeds | Purpose |
|---|---|---|
| `Allowance` | `["allowance", owner, agent_id]` | Rules, period state, session key, counters |
| vault | ATA of the `Allowance` PDA for `mint` | Holds the USDC |
| `PayeeEntry` | `["payee", allowance, payee_wallet]` | Exists only while the payee is allowlisted |
| `SpendRequest` | `["request", allowance, id_le_u64]` | A pending ask-first payment |

`agent_id` is a stable 32-byte id, for example `sha256("openhermit:" + agent_id)`. Because it's the PDA seed and not the session key, rotating the key (`set_agent`) keeps the same allowance and revokes the old key immediately.

## Instructions

| Instruction | Signer | Notes |
|---|---|---|
| `create_allowance(agent_id, agent, rules)` | owner | Creates the allowance and vault (classic SPL Token mints only). Fund it with a normal token transfer to the vault. A pre-created vault ATA is accepted. |
| `update_rules(rules)` / `set_agent(key)` / `set_paused(bool)` | owner | Spend already made this period still counts after a rule change. |
| `add_payee(wallet)` / `remove_payee` | owner | Payees are wallets (token account owners), so any of their token accounts for the mint works. |
| `spend(amount, memo)` | agent | Checks pause, amount > 0, `amount <= approval_threshold`, the period limit, and the allowlist. |
| `request_spend(amount, memo)` | agent (+ payer for rent) | Blocked when paused or with 16 requests already open; otherwise no rule checks: the owner reviews it. Records the destination's owner and the requesting key. |
| `approve_request` | owner | Pays the exact destination that was requested, only if it still belongs to the same wallet (`DestinationOwnerChanged`) and the requesting key is still the agent (`StaleRequest`). Rent goes back to whoever paid it. |
| `cancel_request` | owner or agent | Closes the request and refunds its rent. |
| `withdraw(amount)` | owner | Cash out. |
| `close_allowance` | owner | Returns the balance and closes the vault and allowance. Requires zero pending requests and zero payees. |

## Decisions worth knowing

1. **Owner-approved payments don't use up the weekly allowance.** The allowance is what the assistant may spend *without asking*. Approving a $274 flight shouldn't lock a $20/week assistant out for the rest of the week.
2. **Requests skip the rules.** Anything outside the rules (too big, over budget, unlisted payee) can become a request. The owner sees payee, amount and memo and decides. Pause still blocks requests.
3. **Pause only stops the assistant.** The owner can still approve, cancel, withdraw and close while paused.
4. **Assistants never need SOL.** The session key only signs. Fees and request rent can be paid by a relayer (`payer`). The tests check that the agent key holds 0 SOL.
5. **Periods stay aligned.** A weekly allowance always resets on the same weekday, even after idle weeks.
6. **Closing requires cleanup.** All payees and pending requests must be gone first. Otherwise re-creating an allowance with the same `agent_id` would bring back the old allowlist or collide with old request ids.
7. **Classic SPL Token only.** Token-2022 extensions (transfer hooks, transfer fees, permanent delegates) would lock the vault, misreport amounts, or let an issuer move funds outside the rules. `UnsupportedMint` until there's an extension allowlist.
8. **Events are CPI events, not logs.** Solana caps logs per transaction, so a compromised agent key could pad a transaction to push its `Spent` event out of the logs. `emit_cpi!` records events as self-CPI instruction data signed by the program's event-authority PDA: not truncatable, and not forgeable by another program. Each instruction takes two extra accounts (`event_authority`, `program`), which Anchor clients fill in automatically.
9. **Changing the period length keeps what was spent.** Switching "per month" to "per week" closes out the current period and starts a new one now that carries over this period's spend, so a rule change can't erase spending.

## Not in this version

- Protocol fee on payments (needs a global config account)
- "Allowed programs": letting the assistant call other programs such as swaps through the allowance. Today it can only make token payments.
- Multiple mints per allowance (one allowance = one mint, normally USDC)
- Percentage rules like "never trade more than 5%"

## Build and test

```bash
anchor build      # program + IDL + TS types
anchor test       # local validator + tests/neuron_allowance.ts (16 tests)
cargo test -p neuron_allowance --lib   # period-math unit tests
```

The program crate sets `rust-version = "1.84"` because Solana platform-tools v1.51 ships Cargo 1.84, which can't build edition-2024 crates. If you refresh the lockfile, run `CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo update` and then `cargo update -p blake3 --precise 1.8.2` (blake3 ≥ 1.8.3 pulls in an edition-2024 `digest`).
