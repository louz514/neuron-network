/**
 * Neuron Network plugin for Neuron Agent.
 *
 * - tool.before (veto, runs after every other plugin): Pause blocks every tool;
 *   priced tools are paid from the assistant's on-chain allowance before they run,
 *   or blocked with a reason the assistant can relay.
 * - tool.after / model.after: every call becomes a salted receipt; receipts are
 *   posted as Merkle batches to the assistant's receipt log.
 *
 * failureMode "fail": the paid path never throws (it denies instead), and a
 * misconfigured assistant (wrong session key, missing receipt log) fails to start
 * rather than run unaccounted. Receipt handlers never throw.
 */
import { newSalt, ToolCallReceipt } from "../../../sdk/src";
import { ReceiptBatcher } from "./batcher";
import { AgentChain } from "./chain";
import { CONFIG_ENV, DEFAULT_CONFIG_PATH, NeuronPluginConfig, loadConfig, own, resolveRpc, rpcRedactor } from "./config";
import { Payment, SpendGuard } from "./guard";
import { PaymentRail, createRail } from "./rail";
import { modelReceipt, toolReceipt } from "./receipts";
import { BatchStore } from "./store";
import { PluginContext, PluginManifest } from "./types";

export interface NeuronPluginOptions {
  /** Use this config instead of loading one (tests, embedding). */
  config?: NeuronPluginConfig;
  /** Load config from this path instead of $NEURON_NETWORK_CONFIG / ~/.neuron/network.json. */
  configPath?: string;
}

/** Highest possible: run after every other veto, so we only pay when nothing else will block the call. */
export const GUARD_PRIORITY = Number.MAX_SAFE_INTEGER;
const STARTUP_CHECK_TIMEOUT_MS = 5_000;

class MisconfiguredError extends Error {}

const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0];

/** Fail closed on a wrong setup; tolerate an unreachable RPC (checked again on use). */
async function verifyAccounts(chain: AgentChain, rail: PaymentRail, log: (m: string) => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const [receiptLog, allowance] = await Promise.race([
      Promise.all([chain.fetchLog(), rail.read()]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), STARTUP_CHECK_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    const session = chain.session.publicKey;
    if (!receiptLog) {
      throw new MisconfiguredError(`no receipt log at ${chain.log.toBase58()}: the owner must create it (create_log) before Neuron can run`);
    }
    if (!receiptLog.authority.equals(session)) {
      throw new MisconfiguredError(`receipt log authority is ${receiptLog.authority.toBase58()}, not this assistant's session key ${session.toBase58()}`);
    }
    if (allowance && allowance.agent !== session.toBase58()) {
      throw new MisconfiguredError(`allowance agent is ${allowance.agent}, not this assistant's session key ${session.toBase58()}`);
    }
  } catch (e) {
    if (e instanceof MisconfiguredError) throw e;
    log(`couldn't verify Neuron accounts at startup (${firstLine(e)}); continuing, will check again on use`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createNeuronPlugin(options: NeuronPluginOptions = {}): PluginManifest {
  let config: NeuronPluginConfig | null | undefined = options.config;
  const getConfig = () => {
    if (config === undefined) config = loadConfig(options.configPath);
    return config;
  };

  return {
    manifestVersion: 1,
    key: "neuron",
    displayName: "Neuron Network",
    description:
      "Allowance-enforced paid tools and verifiable on-chain receipts for every model and tool call (Solana).",
    hooks: {
      events: ["tool.before@v1", "tool.after@v1", "model.after@v1"],
      failureMode: "fail",
      async register(ctx: PluginContext) {
        const cfg = getConfig();
        if (!cfg) {
          ctx.logger(`Neuron inactive: no config (set ${CONFIG_ENV} or create ${DEFAULT_CONFIG_PATH})`);
          return;
        }
        const agent = own(cfg.agents, ctx.agentId);
        if (!agent) return; // Not a Neuron assistant.

        // Private RPC URLs carry API keys, and web3.js errors quote the URL: scrub
        // every log line and every message shown to the assistant.
        const redact = rpcRedactor(resolveRpc(cfg));
        const log = (m: string) => ctx.logger(redact(m));

        const chain = new AgentChain(ctx.agentId, cfg, agent);
        const rail = createRail(cfg.paymentRail ?? "allowance", chain);
        await verifyAccounts(chain, rail, log);

        const store = new BatchStore(cfg.receiptsDir ?? "~/.neuron/receipts");
        const batcher = new ReceiptBatcher(
          chain,
          store,
          { maxReceipts: cfg.batch?.maxReceipts ?? 32, maxDelayMs: cfg.batch?.maxDelayMs ?? 10_000, maxQueue: 10_000 },
          log
        );
        const guard = new SpendGuard(rail, chain.agentIdHex, cfg.tools ?? {}, {
          cacheMs: cfg.allowanceCacheMs ?? 3_000,
          fetchTimeoutMs: cfg.allowanceFetchTimeoutMs ?? 2_000,
          maxStalenessMs: cfg.maxStalenessMs ?? 300_000,
          currencySymbol: cfg.currencySymbol ?? "$",
          journal: (p) => store.journalPayment(ctx.agentId, p),
          log: log,
        });
        const paid = new Map<string, Payment>();

        const safely = (what: string, fn: () => void) => {
          try {
            fn();
          } catch (e) {
            log(`couldn't record ${what} receipt: ${firstLine(e)}`);
          }
        };
        const recordPayment = (payment: Payment) => {
          safely("payment", () => batcher.add(payment.receipt, payment.salt, payment.signature));
          void store.resolvePayment(ctx.agentId, payment.signature);
        };
        const paymentInfo = (p: Payment): NonNullable<ToolCallReceipt["payment"]> => ({
          amount: p.receipt.amount,
          mint: p.receipt.mint,
          destination: p.receipt.destination,
        });

        // Payments journaled by an earlier run: receipt the ones that landed.
        void store.pendingPayments(ctx.agentId).then(async (entries) => {
          for (const entry of entries) {
            const settled = await rail.checkPayment(entry.signature, entry.lastValidBlockHeight).catch(() => null);
            if (settled?.status === "confirmed") {
              recordPayment({ receipt: entry.receipt, salt: Buffer.from(entry.salt, "hex"), signature: entry.signature, key: "" });
              log(`recovered receipt for earlier payment ${entry.signature}`);
            } else if (settled?.status === "failed" || settled?.status === "expired") {
              void store.resolvePayment(ctx.agentId, entry.signature);
            }
          }
        });

        ctx.on(
          "tool.before@v1",
          async (p) => {
            const result = await guard.check(p);
            if (result.payment) {
              recordPayment(result.payment);
              paid.set(p.toolCallId, result.payment);
            } else if (result.credit) {
              paid.set(p.toolCallId, result.credit);
            } else if (result.pending) {
              const { payment, settle } = result.pending;
              void settle.then((s) => {
                if (s.status === "confirmed") {
                  recordPayment(payment);
                  guard.addCredit(payment); // the retry uses it instead of paying again
                  log(`payment ${payment.signature} for "${payment.receipt.tool}" confirmed late; credited to the next identical call`);
                } else if (s.status === "failed" || s.status === "expired") {
                  void store.resolvePayment(ctx.agentId, payment.signature);
                } else {
                  log(`payment ${payment.signature} still undetermined; left in the journal for the next start`);
                }
              });
            }
            return result.decision.allow ? result.decision : { allow: false, reason: redact(result.decision.reason) };
          },
          { priority: GUARD_PRIORITY }
        );

        ctx.on("tool.after@v1", (p) => {
          const payment = paid.get(p.toolCallId);
          paid.delete(p.toolCallId);
          // Paid, then blocked inside the tool (e.g. it needs owner approval): don't charge the retry.
          if (payment && !p.ok && typeof p.error === "string" && p.error.startsWith("BLOCKED:")) {
            guard.addCredit(payment);
          }
          const salt = newSalt();
          safely("tool", () =>
            batcher.add(toolReceipt(p, chain.agentIdHex, Date.now(), salt, payment ? paymentInfo(payment) : undefined), salt)
          );
        });

        ctx.on("model.after@v1", (p) => {
          const salt = newSalt();
          safely("model", () => batcher.add(modelReceipt(p, chain.agentIdHex, Date.now(), salt), salt));
        });

        log(`Neuron active: allowance ${chain.allowance.toBase58()} (${rail.id} payments), receipts ${chain.log.toBase58()}`);
        return async () => {
          guard.closed = true;
          await batcher.dispose();
        };
      },
    },
  };
}

/** Default instance for Neuron Agent's loader (config from $NEURON_NETWORK_CONFIG or ~/.neuron/network.json). */
export default createNeuronPlugin();
