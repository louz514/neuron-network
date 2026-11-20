/**
 * tool.before: the Pause button for every tool, and pay-before-run for priced tools.
 *
 * Never throws. Every outcome is explicit:
 * - paid and confirmed: allow; the caller queues the payment receipt
 * - definitely not paid: deny with an accurate reason (retrying is safe)
 * - sent but unconfirmed: deny with "still confirming, don't retry"; if it lands
 *   later, the caller queues its receipt and the payment becomes a credit that the
 *   retry uses automatically (so nobody is charged twice)
 * - paid but blocked (e.g. the tool needed owner approval): the payment becomes a
 *   credit for the identical retry
 * If the allowance can't be read for `maxStalenessMs`, every tool is blocked: the
 * plugin can no longer tell whether the owner pressed Pause.
 */
import { PublicKey } from "@solana/web3.js";
import {
  PaymentReceipt,
  formatAmount,
  newSalt,
  periodLabel,
  receiptLeaf,
  remainingAllowance,
  toBaseUnits,
} from "../../../sdk/src";
import { AllowanceState, MintInfo, SendOutcome, SettledOutcome } from "./chain";
import { ToolPrice, own } from "./config";
import { callKey, paymentReceipt } from "./receipts";
import { PendingPayment } from "./store";
import { ToolBeforePayload, VetoDecision } from "./types";

/** What the guard needs from the chain (an interface, so it can be tested with fakes). */
export interface GuardChain {
  readonly agentIdHex: string;
  fetchAllowance(): Promise<AllowanceState | null>;
  mintInfo(mint: PublicKey): Promise<MintInfo>;
  destinationFor(state: AllowanceState, payTo: PublicKey): Promise<PublicKey>;
  spend(
    state: AllowanceState,
    amount: bigint,
    memo: Buffer,
    payTo: PublicKey,
    beforeSend?: (signature: string, lastValidBlockHeight: number) => Promise<void>
  ): Promise<SendOutcome>;
}

export interface GuardOptions {
  cacheMs: number;
  fetchTimeoutMs: number;
  maxStalenessMs: number;
  currencySymbol: string;
  /** Write-ahead journal: called after signing, before sending. Throwing blocks the payment. */
  journal: (p: PendingPayment) => Promise<void>;
  log: (m: string) => void;
  now?: () => number;
}

export interface Payment {
  receipt: PaymentReceipt;
  salt: Buffer;
  signature: string;
  /** Matches the same tool + args, for credits. */
  key: string;
}

export interface GuardResult {
  decision: VetoDecision<ToolBeforePayload>;
  /** A new payment that confirmed: queue its receipt. */
  payment?: Payment;
  /** An earlier payment reused for this call (already receipted). */
  credit?: Payment;
  /** Sent but not yet confirmed: watch `settle`. */
  pending?: { payment: Payment; settle: Promise<SettledOutcome> };
}

const CREDIT_TTL_MS = 24 * 60 * 60_000;
const MAX_CREDITS = 1_000;

const allow: GuardResult = { decision: { allow: true } };
const deny = (reason: string): GuardResult => ({ decision: { allow: false, reason } });
const big = (bn: { toString(): string }) => BigInt(bn.toString());
const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0];

class StaleStateError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => timer && clearTimeout(timer));
}

export class SpendGuard {
  /** Set on shutdown: priced tools are refused (nothing could record their receipts). */
  closed = false;
  private cache?: { at: number; state: AllowanceState | null };
  private inflight?: Promise<AllowanceState | null>;
  private readonly credits = new Map<string, { payment: Payment; expiresAt: number }>();
  private readonly now: () => number;

  constructor(
    private readonly chain: GuardChain,
    private readonly prices: Record<string, ToolPrice>,
    private readonly opts: GuardOptions
  ) {
    this.now = opts.now ?? Date.now;
  }

  // ----- credits -----

  addCredit(payment: Payment): void {
    if (this.credits.size >= MAX_CREDITS) {
      const oldest = this.credits.keys().next().value;
      if (oldest !== undefined) this.credits.delete(oldest);
    }
    this.credits.set(payment.key, { payment, expiresAt: this.now() + CREDIT_TTL_MS });
  }

  private takeCredit(key: string): Payment | undefined {
    const c = this.credits.get(key);
    if (!c) return undefined;
    this.credits.delete(key);
    return c.expiresAt > this.now() ? c.payment : undefined;
  }

  // ----- allowance state -----

  /** One fetch at a time; a slow fetch still refreshes the cache when it finishes. */
  private fetchOnce(): Promise<AllowanceState | null> {
    if (!this.inflight) {
      this.inflight = this.chain
        .fetchAllowance()
        .then((state) => {
          this.cache = { at: this.now(), state };
          return state;
        })
        .finally(() => {
          this.inflight = undefined;
        });
    }
    return this.inflight;
  }

  private async state(): Promise<AllowanceState | null> {
    if (this.cache && this.now() - this.cache.at < this.opts.cacheMs) return this.cache.state;
    try {
      return await withTimeout(this.fetchOnce(), this.opts.fetchTimeoutMs);
    } catch (e) {
      if (this.cache && this.now() - this.cache.at <= this.opts.maxStalenessMs) {
        this.opts.log(`couldn't refresh allowance (${firstLine(e)}); using state from ${this.now() - this.cache.at} ms ago`);
        return this.cache.state;
      }
      throw new StaleStateError(firstLine(e));
    }
  }

  /** The chain just said Paused: remember it rather than waiting for the next read. */
  private markPaused(state: AllowanceState) {
    this.cache = { at: this.now(), state: { ...state, paused: true } };
  }

  // ----- the check -----

  async check(p: ToolBeforePayload): Promise<GuardResult> {
    const priced = own(this.prices, p.toolName) !== undefined;
    if (this.closed) return priced ? deny("The assistant is shutting down; paid tools are unavailable.") : allow;
    try {
      return await this.checkUnsafe(p);
    } catch (e) {
      if (e instanceof StaleStateError) {
        this.opts.log(`allowance unreadable for too long (${e.message}); blocking "${p.toolName}"`);
        return deny("Can't reach Solana to confirm this assistant isn't paused, so tools are blocked for now. Try again shortly.");
      }
      this.opts.log(`spend check for "${p.toolName}" failed: ${firstLine(e)}`);
      // Fail closed for anything that costs money; free tools keep working.
      return priced ? deny(`Couldn't pay for "${p.toolName}": ${firstLine(e)}`) : allow;
    }
  }

  private async checkUnsafe(p: ToolBeforePayload): Promise<GuardResult> {
    const price = own(this.prices, p.toolName);
    const state = await this.state();

    if (!state) {
      return price ? deny(`"${p.toolName}" costs money, but this assistant doesn't have an allowance set up yet.`) : allow;
    }
    if (state.paused) return deny("This assistant is paused by its owner.");
    if (!price) return allow;

    const key = callKey(p.toolName, p.args);
    const credit = this.takeCredit(key);
    if (credit) {
      this.opts.log(`"${p.toolName}" reuses earlier payment ${credit.signature}`);
      return { decision: { allow: true }, credit };
    }

    const { decimals } = await this.chain.mintInfo(state.mint);
    const fmt = (v: bigint) => formatAmount(v, decimals, this.opts.currencySymbol);
    const amount = toBaseUnits(price.price, decimals);
    const threshold = big(state.approvalThreshold);
    if (amount > threshold) {
      return deny(`"${p.toolName}" costs ${fmt(amount)}, which is above the ask-first limit of ${fmt(threshold)}. Ask the owner to approve it.`);
    }
    const remaining = this.remaining(state);
    const label = periodLabel(big(state.periodSeconds));
    if (amount > remaining) {
      return deny(`"${p.toolName}" costs ${fmt(amount)}, but only ${fmt(remaining)} of ${label} allowance is left.`);
    }

    const payTo = new PublicKey(price.payTo);
    const destination = await this.chain.destinationFor(state, payTo);
    const salt = newSalt();
    const receipt = paymentReceipt(p, this.chain.agentIdHex, this.now(), salt, amount, state.mint.toBase58(), destination.toBase58());
    const journal = (signature: string, lastValidBlockHeight: number) =>
      this.opts.journal({ signature, lastValidBlockHeight, receipt, salt: salt.toString("hex"), createdAt: this.now() });

    const outcome = await this.chain.spend(state, amount, receiptLeaf(receipt), payTo, journal);
    this.cache = undefined; // spent_in_period may have changed
    const cost = fmt(amount);

    switch (outcome.status) {
      case "confirmed":
        this.opts.log(`paid ${cost} for "${p.toolName}" (${outcome.signature})`);
        return { decision: { allow: true }, payment: { receipt, salt, signature: outcome.signature, key } };
      case "unknown":
        this.opts.log(`payment for "${p.toolName}" (${outcome.signature}) not confirmed yet; watching it`);
        return {
          decision: {
            allow: false,
            reason: `The payment for "${p.toolName}" (${cost}) is still being confirmed. Don't retry yet: if it goes through, the next identical request will use it automatically.`,
          },
          pending: { payment: { receipt, salt, signature: outcome.signature, key }, settle: outcome.settle },
        };
      case "failed":
        if (outcome.code === "Paused") this.markPaused(state);
        return deny(await this.explain(outcome.code, outcome.error, p.toolName, cost, fmt, threshold, label));
    }
  }

  private remaining(state: AllowanceState): bigint {
    return remainingAllowance(
      {
        periodLimit: big(state.periodLimit),
        periodSeconds: big(state.periodSeconds),
        periodStart: big(state.periodStart),
        spentInPeriod: big(state.spentInPeriod),
      },
      BigInt(Math.floor(this.now() / 1000))
    );
  }

  /** A user-facing reason. Numbers come from a fresh read, or are left out. */
  private async explain(
    code: string | undefined,
    error: unknown,
    tool: string,
    cost: string,
    fmt: (v: bigint) => string,
    threshold: bigint,
    label: string
  ): Promise<string> {
    switch (code) {
      case "Paused":
        return "This assistant is paused by its owner.";
      case "NeedsApproval":
        return `"${tool}" costs ${cost}, which is above the ask-first limit of ${fmt(threshold)}. Ask the owner to approve it.`;
      case "OverPeriodLimit": {
        const fresh = await withTimeout(this.fetchOnce(), this.opts.fetchTimeoutMs).catch(() => null);
        return fresh
          ? `"${tool}" costs ${cost}, but only ${fmt(this.remaining(fresh))} of ${label} allowance is left.`
          : `"${tool}" costs ${cost}, which would go over ${label} allowance.`;
      }
      case "PayeeNotAllowed":
      case "AccountNotInitialized":
        return `The owner hasn't allowed payments to "${tool}"'s provider.`;
      case "InsufficientTokenFunds":
        return `The allowance doesn't have enough money for "${tool}" (${cost}). Ask the owner to add funds.`;
      case "FeePayerOutOfSol":
        return `Payments are unavailable: the account that pays Solana fees for this assistant is out of SOL. Ask the operator to top it up.`;
      case "ConstraintHasOne":
        return "This assistant's session key was replaced by its owner. Restart it with the new key.";
      case "ZeroAmount":
        return `"${tool}" has an invalid price configured.`;
      case "Network":
      case "Expired":
      case "BlockhashNotFound":
        return `Couldn't reach Solana to pay for "${tool}". Nothing was charged; try again shortly.`;
      case "JournalFailed":
        return `Couldn't record the payment receipt for "${tool}", so it wasn't paid. Ask the operator to check the receipts folder.`;
      default:
        return `Payment for "${tool}" failed (${code ?? firstLine(error)}). Nothing was charged.`;
    }
  }
}
