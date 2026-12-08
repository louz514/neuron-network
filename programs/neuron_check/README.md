# neuron_check

Rules an ordinary wallet saves about its own transactions, and a check of those rules that runs inside each transaction. The money stays in the wallet. Nothing is moved into a vault.

A wallet app puts the check around a transaction before the owner signs it. If the transaction would break a rule, the program refuses, and Solana undoes the whole transaction. Nothing leaves.

This is the lighter of two kinds of protection. The other is [neuron_allowance](../neuron_allowance/README.md), a vault that holds the money itself and can't be gone around. The check protects a wallet from being tricked into signing. It does not protect a wallet whose key has been stolen (see [What it doesn't stop](#what-it-doesnt-stop)).

**Status.** Built and tested on a local validator. It isn't deployed anywhere, and no wallet app adds it yet.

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
- **Tokens** are added up by token across the wallet's accounts. Moving a token between two of the wallet's existing accounts is not an outflow.
- A swap counts as the token sold leaving. What comes back isn't set against it.
- SOL a program takes while it runs, such as the deposit for a new token account, counts.

The transaction fee is taken before `begin` runs, so it is not counted. The app that signs sets the fee and can see it exactly before signing.

Lookalikes use the same marks as the allowance's payee list: the first four and last four characters of an address as wallets show it, plus eight bytes from the middle of the key. The check looks at every account the transaction can change and, for a token account that belongs to someone else, at that owner.

## What it doesn't stop

- **A stolen key.** The check runs only when the app that signs adds it. Someone holding the key can sign a transaction without it. The [allowance vault](../neuron_allowance/README.md) is the protection for that.
- **A transaction signed in an app that doesn't add the check.** Until a wallet app or a browser extension of ours does, nothing adds it.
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

## Tests and the demo

- `cargo test -p neuron_check --lib`: addresses written as wallets show them (compared with Solana's own on 2,000 keys), the marks, reading token accounts and the instructions sysvar, and periods.
- `tests/neuron_check.ts` (19 tests) on a local validator: what goes through, what is refused, and that the frame can't be bent. One test sends the same drainer's transaction from two wallets and only the one without the check is emptied. It covers Token-2022 accounts, wrapped SOL and transactions that name accounts through a lookup table.
- `npx ts-node scripts/check-demo.ts` asks two wallets that hold the same money to sign the same five transactions, one of them with the check.

Not tested on chain: another program calling `begin` or `end` (`NotTopLevel`), or changing the rules from inside a checked transaction. The code refuses both, and a test of either needs a helper program this repo doesn't have.

## Build

`anchor build -p neuron_check`, then `npm run sync-idl`. A deploy to devnet needs the newer program format: the steps are in [neuron_allowance's README](../neuron_allowance/README.md#building-for-devnet).
