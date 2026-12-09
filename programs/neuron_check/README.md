# neuron_check

Rules an ordinary wallet saves about its own transactions, and a check of those rules that runs inside each transaction. The money stays in the wallet. Nothing is moved into a vault.

A wallet app puts the check around a transaction before the owner signs it. If the transaction would break a rule, the program refuses, and Solana undoes the whole transaction. Nothing leaves.

This is the lighter of two kinds of protection. The other is [neuron_allowance](../neuron_allowance/README.md), a vault that holds the money itself and can't be gone around. The check protects a wallet from being tricked into signing. It does not protect a wallet whose key has been stolen (see [What it doesn't stop](#what-it-doesnt-stop)).

**Status.** On Solana's test network (devnet) since 2026-12-08, with a [demo of two wallets](#on-devnet) there. Not on mainnet, and no wallet app adds it yet.

## How it works

A checked transaction has the check's two steps around everything else:

```
begin      writes down the SOL the wallet holds and each of its token accounts
  ...      the transaction's own instructions
end        compares, and refuses the whole transaction if a rule is broken
```

`begin` reads the transaction it is in (Solana's instructions sysvar) and refuses unless the check really is a frame:

- nothing comes before it except compute settings and the nonce step of a transaction signed ahead of time, neither of which moves money
- the last instruction is this wallet's `end`
- every account the instructions in between can change has been shown to it

So a transaction can't keep `begin` and drop `end`, add a payment after `end`, or hide an account from the check. The SDK's `withCheck` builds the frame from a list of instructions ([sdk/src/check.ts](../../sdk/src/check.ts)).

## What it refuses

| The owner would see | On chain |
|---|---|
| "This would send more than your limit for the week" | SOL that left the wallet is counted against `sol_limit`, each token against its own limit, per period (`OverLimit`) |
| "This token has no limit, so it can't leave" | A token (or NFT) with no limit set can't leave in a checked transaction (`NoLimitForToken`) |
| "This would let someone else spend your tokens" | A new delegate on one of the wallet's token accounts, or a larger amount for one already there (`DelegateAdded`) |
| "This would give your token account away" | A token account's owner or close authority changed (`ControlHandedOver`) |
| "This would hand your wallet to a program" | The wallet account assigned to a program or given data (`ControlHandedOver`) |
| "That address only looks like your friend's" | An address the transaction can pay begins or ends like a saved contact and isn't that contact (`LookalikeContact`) |

What counts as leaving:

- **SOL** is the wallet's own, plus what sits in the wallet's token accounts that the transaction can change: the small deposit each one keeps, and for wrapped SOL the balance itself. Closing a token account to someone else counts. Closing it back to the wallet doesn't.
- **SOL in a token account that someone else can close isn't the wallet's.** Whoever can close an account takes all the SOL in it. A token account handed to the wallet keeps the close authority its maker gave it, so SOL moved into one with someone else's close authority counts as leaving.
- **Money moved where someone else may spend it counts as leaving.** A delegate the wallet approved earlier can take tokens from that account without the wallet signing. Tokens or wrapped SOL moved into such an account count as leaving, up to what the delegate may take. Wrapped SOL is counted by the account's lamports, whether or not they have been synced.
- **Tokens** are added up by token across the wallet's accounts. Moving a token between two of the wallet's existing accounts is not an outflow.
- A swap counts as the token sold leaving. What comes back isn't set against it.
- SOL a program takes while it runs, such as the deposit for a new token account, counts.

The transaction fee is taken before `begin` runs, and Solana takes it even from a transaction the check refuses, so the program can't limit it. `withCheck` limits it before the wallet signs. It refuses to wrap a transaction whose priority fee (the compute-unit price times the compute-unit limit) could be more than the SOL the wallet's rules still let leave this period. An app can pass a lower cap of its own as `maxPriorityFee`. Compute settings count wherever they sit in the transaction, and with no limit set each instruction is counted at the 200,000 units a program gets. The base fee, 5,000 lamports a signature, isn't counted.

Lookalikes use the same marks as the allowance's payee list: the first four and last four characters of an address as wallets show it, plus eight bytes from the middle of the key. The check looks at every account the transaction can change and, for a token account that belongs to someone else, at that owner.

## What it doesn't stop

- **A stolen key.** The check runs only when the app that signs adds it. Someone holding the key can sign a transaction without it. The [allowance vault](../neuron_allowance/README.md) is the protection for that.
- **A transaction signed in an app that doesn't add the check.** Until a wallet app or a browser extension of ours does, nothing adds it.
- **Fees added up over many transactions.** Each transaction's priority fee is capped by `withCheck`, but fees aren't recorded against the limit: a refused transaction records nothing, and Solana has already taken its fee.
- **Things it doesn't watch.** Stake accounts, positions held inside other programs, compressed NFTs and Token-2022 confidential balances.
- **A token's own powers.** A Token-2022 mint with a permanent delegate can move its tokens with no transaction from the wallet at all.
- **Payments inside the limits to a stranger.** A stranger's address is allowed. There is no list of known bad addresses yet, and the [Spend judge](../../llm/judge/README.md) isn't asked yet.

## Accounts

| Account | Seeds | Purpose |
|---|---|---|
| `WalletRules` | `["rules", wallet]` | The limits, what has been spent this period, the contacts' marks, and what one transaction looked like when its check began. 2,758 bytes |

The deposit for a rules account is about 0.02 SOL at Solana's standard rate, and `close_rules` gives it back.

## Instructions

| Instruction | Signer | Notes |
|---|---|---|
| `init_rules(authority, period_seconds, sol_limit)` | wallet (+ payer for the deposit) | `authority` is who may change the rules afterwards: the wallet itself, or a second key kept apart from it. |
| `set_limits(period_seconds, sol_limit)` | authority | What was already spent this period still counts. |
| `set_token_limit(mint, limit)` | authority | `None` removes the limit, and the token can no longer leave. At most 8 tokens. |
| `add_contact(address)` / `remove_contact(address)` | authority | At most 32. |
| `set_authority(key)` / `close_rules` | authority | |
| `begin` | wallet | First step. Takes every account the rest of the transaction can change as extra accounts. At most 12 of them can be the wallet's token accounts. |
| `end` | none | Last step, with the same extra accounts. |

## Cost

Measured on a local validator, both steps together, to the nearest hundred:

| Transaction | No contacts | 1 contact | 32 contacts |
|---|---|---|---|
| One SOL payment | 11,500 | 13,800 | 20,200 |
| One token payment | 13,800 | 20,500 | 28,000 |
| Twelve token payments to twelve addresses | 29,200 | 82,300 | 102,100 |

These are compute units, with the regular build. A transaction's base fee doesn't depend on them, so the check adds nothing to it. `withCheck` raises a transaction's own compute limit by 30,000 units plus 8,000 for each account shown.

The newer-format build, the one devnet takes, uses less. The test that sends twelve payments from a wallet with 32 contacts used about 158,000 units in all with the regular build and about 99,000 with the newer one.

## Decisions worth knowing

1. **A token with no limit can't leave.** A drainer takes whatever is worth most, and that is often a token the owner never thought to set a rule for.
2. **Rules can't change inside a checked transaction.** Every rule change is refused between `begin` and `end` (`RulesLocked`), so a transaction can't raise the limit and then spend it. That holds for a program calling this one too.
3. **The rules can have their own key.** With `authority` set to a second key, the wallet's key alone can't loosen the rules. When `authority` is the wallet itself, the wallet's own key can, in a transaction of its own.
4. **Both steps must be named by the transaction itself.** Another program can't call `begin` or `end` on the wallet's behalf (`NotTopLevel`).
5. **Taking a delegate off is allowed.** So is lowering what one may spend. Only adding to someone else's reach is refused.
6. **A lookalike is refused even inside the limits.** A payment to the contact itself or to a stranger goes through.
7. **Periods stay aligned.** A weekly limit always resets on the same weekday, even after idle weeks.
8. **A separate program from the vault.** `neuron_allowance` holds money. This program holds none, so it can change without touching the one that does.

## On devnet

The program is on Solana's test network since 2026-12-08 (slot 530757646) at [`7ih4Mk7A2waGDDDCLMhBRVW3qv4pBqMybYzYiTfoXzsN`](https://explorer.solana.com/address/7ih4Mk7A2waGDDDCLMhBRVW3qv4pBqMybYzYiTfoXzsN?cluster=devnet). It was upgraded twice on 2026-12-09. The first upgrade (slot 531224383, [transaction](https://explorer.solana.com/tx/3xXA4LU9joWxFLRF5P8qWxBBQf8DPF8WczqYgCX6WUXFCbnjRH8A7FsVqAwc8qUjjZQP6u6Vh1G2fCUawc7Nt35B?cluster=devnet)) made SOL moved into a token account someone else can close count as leaving. The second (slot 531273218, [transaction](https://explorer.solana.com/tx/3rdyK1HTf3jBb1o3EWZUH394UQmXk9FX4em77PeVoCjkXje7mLi16W3HeVZuwpYbmEQMD4Ck75uRqB4QhbniD5Qm?cluster=devnet)) did the same for money moved where someone else may spend it. The file on chain is now 246,032 bytes with SHA-256 `76e8a903aa808989b581c4cb6d2d1f6894767dfefc9f143f54491f2a42f2e604`, built from commit `43972b2`. The key that deployed it (`7fZRpXZvfPGBLoQnAKuMjsrWRY2qVRKk71QkeC4XJ4ot`) can upgrade it. It is not on mainnet.

`npx ts-node scripts/check-demo.ts --cluster devnet` made two ordinary wallets there on 2026-12-08, before the upgrade, each with 0.1 SOL and $500 of test dollars. [`9Z8LewkoVJ4fVkghGmuw6T6gcugJfB6X4WjZHcGUQLno`](https://explorer.solana.com/address/9Z8LewkoVJ4fVkghGmuw6T6gcugJfB6X4WjZHcGUQLno?cluster=devnet) [saved rules](https://explorer.solana.com/tx/5fQApQqzs4xMGQQGQBBKnBfp4mBh2sj4zRvbBtYX2CgUTcSSY6gSTeuKwUaqzK3QTa4ZNbJ9Za6tz77NhYNNXj6d?cluster=devnet) (0.02 SOL and $100 may leave a week, one saved contact) and sent its transactions with the check around them. [`3RMmLPUUBtyo1KtEmpJ5rLu66F7onFDub2RmRGV6SiYr`](https://explorer.solana.com/address/3RMmLPUUBtyo1KtEmpJ5rLu66F7onFDub2RmRGV6SiYr?cluster=devnet) has no rules. Both were asked to sign the same five transactions:

| Asked to sign | The wallet with the check | The wallet without |
|---|---|---|
| $20 to the saved contact | [paid](https://explorer.solana.com/tx/64MeUS2fDXmhRBJt5apVT8QjnWHBjS7AXY4docLQjbmtgStiVAnGZMRk9KveREwivQ17zm4TtY1M5F8yip48HiUR?cluster=devnet) | [paid](https://explorer.solana.com/tx/59ZXzA9bXHykmCxBLJc8CX59CMiMqvNxAdPoXaCM42kJJdeNSfZ6NDu4R7FafVppFxZGtcyNJHKcECn4WPZvkuCx?cluster=devnet) |
| $20 to an address made to end like the contact's (`F87T…9gaV` for `FAkB…9gaV`) | [refused](https://explorer.solana.com/tx/4aZgJkA2sL4iAGUC49EaRsAZeXiPAQrDweMo1rceB2Dyz1MjDugA2arUX5R2xEMVBsYCvWQE4HLDRzuZXcv4eMh?cluster=devnet) (`LookalikeContact`) | [paid](https://explorer.solana.com/tx/oHYsS277ox3bzFsaMXQihaywexXu4pvJcWv8UBf9jsS6JSrfCKGDeRoChyHRQnQMwFebBSY3M9hVwmaS7YvDv5U?cluster=devnet) |
| A permission for a stranger to spend its dollars | [refused](https://explorer.solana.com/tx/2BUzwzGjEiZSNBFjgjrojR95suU5LLYk5bzMqNU6WscX7n5wia3FVCSwkLWdad5oKkMnEFhF9i3nfWLq9tHBVwCz?cluster=devnet) (`DelegateAdded`) | [granted](https://explorer.solana.com/tx/36XSvWcjnx2RRhUTsciWsXqGypRCuPbcJDDVgnnQbVBxF91gfj5y2YPD2vSBvdNWdmSqVYiwxUy6CApbowcunK4h?cluster=devnet), and the stranger later [took $200](https://explorer.solana.com/tx/4aTBCFCQda8v9ErbV5b3fsZtGHRZkbMzJjBJ7MrPXDUqo4XSqLEvUaceqRa4LDwV1QsUk37x7mms4fie9Qf6DiaK?cluster=devnet) with no signature from the wallet |
| $150 to a stranger, over $100 a week | [refused](https://explorer.solana.com/tx/jhh59chHgCqJ4gEc35CVveuohH8n5Mpu1RYrDSvJBxDPrzMbZz1bmW2fXmBYa9qaqREHEqXNrLRaJiM9VUBk5hu?cluster=devnet) (`OverLimit`) | [paid](https://explorer.solana.com/tx/2oP2idydqocaYo6nt6JSwqPxCu2YVLigQ4qZ5MDY4YcuhX4vv76bKonaciMtKNVBfCFHgRHfF7jX49xD5ZtN1tCi?cluster=devnet) |
| A drainer's transaction: the token account handed over, and nearly all the SOL | [refused](https://explorer.solana.com/tx/2a5AWCNtKf7KH7zznRwynVf87DomdxmmESUhRMUBUeNHb1tXNuAsNUzQN8RT3yf3APuGLWz6szHM2xZjRK2su8WQ?cluster=devnet) (`ControlHandedOver`) | [emptied](https://explorer.solana.com/tx/3g3yGp67EY8YePZmieJLeppzX8cUmWotvTk1j9FfCVfkKBkzUuh4AALhhKRuz8wibtm1zjaHQsvvJrbRFrAAX7Y9?cluster=devnet) |

Afterwards the wallet with the check held its 0.1 SOL (less five fees) and $480. The other held 0.001 SOL and no dollars. The stranger's [attempt to take $200](https://explorer.solana.com/tx/3Px83jaGdmHxPBV1KDF9RxHrWznPBpcEqVVpNF5cQWUnx3kQFVHAFHemeE4Ub1tS4KvfWhZSaW9i2JTvCJhYrJhy?cluster=devnet) from the checked wallet failed, because it was never given the permission.

On the first payment the check added 19,106 compute units and nothing to the fee. The rules account's deposit on devnet was 0.0074 SOL. The demo sends each transaction without trying it out first, which is why the refusals are recorded on chain. A wallet app would try a transaction out and show the refusal before anything is sent.

The build for devnet is the newer program format, made as [neuron_allowance's README](../neuron_allowance/README.md#building-for-devnet) describes, with this program's file names. Before each deploy the tests ran against that exact build on a 4.4.2 local validator with devnet's features: all 19 on 2026-12-08, then all 20 before the first upgrade and all 22 before the second, each after the same upgrade was rehearsed there. Each new file was larger than the space devnet held for the program, so each upgrade first extended it by 10,240 bytes (`solana program extend`) in a transaction of its own.

## Tests and the demo

- `cargo test -p neuron_check --lib`: addresses written as wallets show them (compared with Solana's own on 2,000 keys), the marks, reading token accounts and the instructions sysvar, and periods.
- `tests/neuron_check.ts` (22 tests) on a local validator: what goes through, what is refused, and that the frame can't be bent. One test sends the same drainer's transaction from two wallets and only the one without the check is emptied. It covers Token-2022 accounts, wrapped SOL and transactions that name accounts through a lookup table.
- `npx ts-node scripts/check-demo.ts` asks two wallets that hold the same money to sign the same five transactions, one of them with the check.

Not tested on chain: another program calling `begin` or `end` (`NotTopLevel`), or changing the rules from inside a checked transaction. The code refuses both, and a test of either needs a helper program this repo doesn't have.

## Build

`anchor build -p neuron_check`, then `npm run sync-idl`. A deploy to devnet needs the newer program format (see [On devnet](#on-devnet)).
