# Neuron Network plugin for Neuron Agent

Gives Neuron Agent assistants an on-chain allowance and a receipt for everything they do.

| Neuron Agent event | What Neuron does |
|---|---|
| `tool.before@v1` (veto, runs after every other plugin) | **Pause** blocks every tool. **Priced tools** are paid from the assistant's allowance before they run, or blocked with a reason the assistant can relay. |
| `tool.after@v1` | Tool receipt (tool, hashes of args and result, ok, timing, payment) |
| `model.after@v1` | Model receipt (provider, model, hash of exactly what was sent, hash of the output, usage, timing) |

Receipts are posted as Merkle batches to the assistant's `neuron_receipts` log: every 32 receipts, 10 seconds after the first queued one, and on shutdown. Each batch file is written to `~/.neuron/receipts/<agent>/` so any receipt can be proven later. Each payment's on-chain memo is the hash of its payment receipt, so "Paid search tool, $0.02 ✓" links straight to proof.

## What the assistant sees when it's blocked

Neuron Agent returns the reason to the model as "Tool call … was blocked by a plugin: …":

- `This assistant is paused by its owner.`
- `"book_flight" costs $274.00, which is above the ask-first limit of $10.00. Ask the owner to approve it.`
- `"deep_research" costs $9.00, but only $2.00 of this week's allowance is left.`
- `The allowance doesn't have enough money for "web_search" ($0.02). Ask the owner to add funds.`
- `Couldn't reach Solana to pay for "web_search". Try again shortly.`

## Turn it on

Requires Neuron Agent (`~/neuron-agent`, branch `neuron`), our renamed fork of OpenHermit, which ships the model events and the plugin loader.

1. Build the plugin: `npm run build:plugin` (from the repo root).
2. Per assistant, the owner creates its allowance and receipt log with the same `agent_id = sha256("neuron:" + <agent id>)`, sets the session key as `agent` / `authority`, and funds the vault with USDC.
3. Write `~/.neuron/network.json` (or point `NEURON_NETWORK_CONFIG` at a file):

```json
{
  "rpcUrl": "https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}",
  "feePayerKeypair": "~/.neuron/keys/relayer.json",
  "agents": {
    "my-agent": {
      "owner": "<owner wallet>",
      "sessionKeypair": "~/.neuron/keys/my-agent.json"
    }
  },
  "tools": {
    "web_search": { "price": "0.02", "payTo": "<tool provider wallet>" }
  }
}
```

4. Register the plugin with the gateway and restart it. Point at the **entry file**, because Node's ESM loader can't import a directory by path:

```bash
neuron gateway config set pluginPackages '["/path/to/neuron-network/plugins/agent/index.cjs"]'
# or: NEURON_PLUGIN_PACKAGES=/path/to/neuron-network/plugins/agent/index.cjs
```

### Use a private RPC

Run against a private RPC endpoint (Helius, Triton, QuickNode, ...), not the public one. You get reliability under load, no shared rate limits, and your assistants' traffic isn't sent through a public endpoint.

- **Keep the key out of the file.** `${ENV_VAR}` is expanded in `rpcUrl` and in `rpcHeaders` values, so the config can be committed and the key lives in the environment (`export HELIUS_API_KEY=...`). A missing variable stops the assistant at startup with an error naming the variable, never a value.
- **Header auth.** For providers that authenticate by header: `"rpcHeaders": { "Authorization": "Bearer ${RPC_TOKEN}" }`.
- **Never leaked.** web3.js errors quote the full URL, so the plugin scrubs the key (URL credentials, query values, long path tokens, header values) from every log line and from every message shown to the assistant. `tests/agent_plugin.ts` checks this against a real connection failure.
- **No WebSocket needed.** Confirmation is by polling, so an HTTP-only private endpoint works.

Optional settings: `rpcHeaders`, `receiptsDir`, `batch.maxReceipts`, `batch.maxDelayMs`, `allowanceCacheMs` (default 3000), `programs` (override program ids) and `paymentRail` (default and only value today: `"allowance"`, a public USDC transfer from the allowance vault; see `src/rail.ts` for the interface a private rail implements). Agents not listed under `agents` are ignored.

## Behaviour worth knowing

- **Fails closed for money.** If anything goes wrong while paying, the paid tool doesn't run. A payment is journaled to disk before it's sent, so a crash can't lose its receipt; it's reconciled at the next start.
- **An unclear outcome is never treated as a failure.** If a payment was sent but its confirmation timed out, the assistant is told "still confirming, don't retry". If it lands, its receipt is recorded and it becomes a credit that the next identical call uses, so nobody is charged twice.
- **Pause fails closed.** If the allowance can't be read, the last known state is used for up to `maxStalenessMs` (default 5 min). After that, or if it has never been read, every tool is blocked, because the plugin can no longer tell whether the owner pressed Pause. Each read gives up after `allowanceFetchTimeoutMs`.
- **Pay before run, without double charges.** Payment happens right before the tool executes, after every other plugin has had its veto (the guard runs at the highest priority). If the tool then reports that it needs owner approval (`BLOCKED: ...`), the payment becomes a credit for the identical retry. If the tool fails for another reason, the payment stands, like a paid API call that errors.
- **Wrong setup refuses to start.** If the receipt log is missing, or the log or allowance doesn't belong to this session key, the assistant fails to load instead of running unaccounted. An unreachable RPC at startup only logs a warning.
- **Session keys never need SOL.** `feePayerKeypair` pays all fees, and the rent for a payee's token account the first time it's paid.
- **Prompts never leave the machine.** Each receipt commits to prompts, outputs, args and results with an HMAC keyed by a random per-receipt salt, so even short or guessable values can't be recovered from a published receipt. Per batch, `NNNNNNNN.receipts.json` is the publishable file (its sha256 is the on-chain `data_hash`); `NNNNNNNN.json` is the private record with the salts. Never publish it.
- **Pre-checks are courtesy.** The plugin checks the threshold and remaining allowance locally to give a clear reason, but the program is what actually enforces the rules.

## Not yet

- Per-agent config inside Neuron Agent (its loader has no per-agent plugin config yet), so session keys are files referenced by this config instead of Neuron Agent's encrypted secret store
- Paying for model calls themselves (only priced tools are paid today)
- A setup command that creates the allowance and receipt log for an agent
- Durable receipt queue: receipts that can't be posted are saved to `pending-*.json` on shutdown but not re-posted automatically
- Published Agent plugin types (`src/types.ts` is a local copy)

## Tests

`tests/agent_plugin.ts` (8 tests, in `anchor test`): receipts, paying, ask-first, the weekly cap, Pause, failing closed offline, and a full run through Neuron Agent's real gateway loader and `AgentEventBus` (`attachPlugins` → `veto`/`emit` → `detach`). The last one is skipped if `~/neuron-agent` (or `$NEURON_AGENT_DIR`) isn't built.
