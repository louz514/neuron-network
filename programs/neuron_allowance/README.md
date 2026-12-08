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
| "That address only looks like your store" | A mark for every listed payee. A destination that begins or ends like one and isn't it is refused (`LookalikePayee`) |
| "A judge reads every request first" | `set_judge`, then `ask_judge` → steps anyone can send → `settle_judged`: paid, waiting for the owner, or refused |

## Accounts

| Account | Seeds | Purpose |
|---|---|---|
| `Allowance` | `["allowance", owner, agent_id]` | Rules, period state, session key, counters |
| vault | ATA of the `Allowance` PDA for `mint` | Holds the USDC |
| `PayeeEntry` | `["payee", allowance, payee_wallet]` | Exists only while the payee is allowlisted |
| `SpendRequest` | `["request", allowance, id_le_u64]` | A pending ask-first payment. One that went to the judge also records the session, what the judge was told and what it said |
| judge session | a keypair account of the `neuron_llm` program, made by the caller | Where the judge works out its answer. The allowance is its authority. Closed when the request is settled |

`agent_id` is a stable 32-byte id, for example `sha256("neuron:" + agent_id)`. Because it's the PDA seed and not the session key, rotating the key (`set_agent`) keeps the same allowance and revokes the old key immediately.

## Instructions

| Instruction | Signer | Notes |
|---|---|---|
| `create_allowance(agent_id, agent, rules)` | owner | Creates the allowance and vault (classic SPL Token mints only). Fund it with a normal token transfer to the vault. A pre-created vault ATA is accepted. |
| `update_rules(rules)` / `set_agent(key)` / `set_paused(bool)` | owner | Spend already made this period still counts after a rule change. |
| `add_payee(wallet)` / `remove_payee` | owner | Payees are wallets (token account owners), so any of their token accounts for the mint works. At most 32. |
| `set_judge(model, categories)` | owner | Names the judge (a locked model account of `neuron_llm`; the default key turns it off) and the categories the assistant may ask about, as a bitmask. |
| `spend(amount, memo)` | agent | Checks pause, amount > 0, `amount <= approval_threshold`, the period limit, the allowlist, and that the destination isn't a lookalike. |
| `request_spend(amount, memo)` | agent (+ payer for rent) | Blocked when paused, with 16 requests already open, or for a lookalike destination; otherwise no rule checks: the owner reviews it. Records the destination's owner and the requesting key. Refused (`JudgeRequired`) when the allowance has a judge. |
| `ask_judge(amount, memo, category, words)` | agent (+ payer for rent) | Makes a request and starts the judge on it. The program writes the facts into the prompt; `words` is the assistant's reason in the judge's vocabulary. The empty session account must be created in the same transaction. |
| `settle_judged` | anyone | Reads the judge's answer once the model has written it and acts on it (see below). Closes the session. |
| `cancel_judged` | owner or agent | Withdraws a request that is still with the judge and closes its session. |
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
10. **A lookalike is refused, not flagged.** Address poisoning works because people and assistants compare the ends of an address. The allowance keeps the first and last four characters of every listed payee (and eight bytes from the middle of its key, to tell the payee itself from a copy). A destination that matches at either end and isn't that payee can't be paid or asked about. The owner can still add it to the list on purpose. The check needs a payee list to compare against, so an allowance with no payees has no lookalikes.
11. **The program asks the judge, not the assistant.** An answer counts only from a session this program started. It starts the session with a call into `neuron_llm` and is the session's authority, so the facts in the prompt are the program's (how the amount compares with the ask-first amount, whether the payee is on the list, the category), the answer is the model's most likely piece and not a draw someone could repeat, and nobody else can restart or extend the session. Anyone can send the steps, because a step only moves the model forward. The assistant's words can't be a fact piece or a verdict piece (`BadReason`).
12. **What each answer does.** Block closes the request and nothing reaches the owner. Ask leaves the request for the owner, with the judge's answer on it. Approve pays, but only inside the rules: it counts against this period's limit, and it waits for the owner instead if the limit, a restricted payee list or Pause stands in the way, or if the ask-first amount, the judge, the payee list, the assistant's key or the destination's owner changed after the judge was asked (`held` says which).
13. **A fooled judge can't release more than the owner already allowed.** Judge-approved payments use up the same per-period limit as the assistant's own spending, so the worst case is the limit the owner set. The judge reads words, and a compromised assistant can write innocent ones; the limit, the payee list and Pause are what hold then.
14. **With a judge, every request goes through it.** `request_spend` is refused, so the owner never sees a request without the judge's answer and a blocked payment can't be re-filed around it. Payments at or under the ask-first amount still go straight through `spend`: the judge was made for the ones above it.
15. **A session answers one request.** The session account has to be empty when the request is made, so a second request can't restart a session that an earlier one is waiting on. The request also keeps a fingerprint (SHA-256) of its prompt, and the session's prompt must still match it when the answer is read. The list entry for the destination's owner is always passed, at its fixed address, so whoever settles can't leave a listed payee's entry out and turn an approved payment into one that waits.

## Not in this version

- Protocol fee on payments (needs a global config account)
- "Allowed programs": letting the assistant call other programs such as swaps through the allowance. Today it can only make token payments.
- Multiple mints per allowance (one allowance = one mint, normally USDC)
- Percentage rules like "never trade more than 5%"

## Build and test

```bash
anchor build      # program + IDL + TS types
anchor test       # local validator + tests/neuron_allowance.ts and tests/neuron_guard.ts
cargo test -p neuron_allowance --lib   # unit tests: period math, lookalike addresses, the judge link
```

`tests/neuron_guard.ts` runs the real judge. The local validator loads the model program from `rollup/target/deploy/neuron_llm.so`, and the test uploads the judge with the model's tools, so build both first: `npm run llm:build-programs` and `cargo build --release --manifest-path llm/Cargo.toml`.

The program crate sets `rust-version = "1.84"` because Solana platform-tools v1.51 ships Cargo 1.84, which can't build edition-2024 crates. If you refresh the lockfile, run `CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo update` and then `cargo update -p blake3 --precise 1.8.2` (blake3 ≥ 1.8.3 pulls in an edition-2024 `digest`).
