/**
 * Queues receipts and posts them as Merkle batches: when `maxReceipts` are waiting,
 * `maxDelayMs` after the first one, and on shutdown.
 *
 * Guarantees:
 * - A batch that landed on chain is never posted again: the post names the exact
 *   index it expects, and an unclear outcome is resolved by reading the log back.
 * - A posted batch whose file can't be written is kept in memory and retried; it
 *   is never re-queued for posting.
 * - Receipts are never silently dropped: anything that can't be posted (bad
 *   receipt, queue overflow, shutdown) goes to a pending file.
 * - Backoff after failures is respected by every trigger.
 * - `flush()` never rejects, so one failure can't wedge the batcher.
 */
import { PublicKey } from "@solana/web3.js";
import { Batch, BatchFile, Receipt, buildBatch, canonicalJson } from "../../../sdk/src";
import { LogState, SendOutcome, SettledOutcome } from "./chain";
import { BatchStore, QueuedReceipt } from "./store";

/** What the batcher needs from the chain (an interface, so it can be tested with fakes). */
export interface BatcherChain {
  readonly runtimeAgentId: string;
  readonly agentIdHex: string;
  readonly log: PublicKey;
  fetchLog(): Promise<LogState | null>;
  postBatch(batch: Batch, expectedIndex: number): Promise<SendOutcome>;
}

export interface BatcherOptions {
  maxReceipts: number;
  maxDelayMs: number;
  /** Past this many queued receipts, the oldest spill to a pending file. */
  maxQueue: number;
}

const MAX_BACKOFF_MS = 5 * 60_000;
const RECENT_BATCHES = 8;
const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0];

export class ReceiptBatcher {
  private queue: QueuedReceipt[] = [];
  /** Posted on chain, file not yet written. */
  private unwritten: BatchFile[] = [];
  private timer?: NodeJS.Timeout;
  private running: Promise<void> = Promise.resolve();
  private failures = 0;
  private nextAttemptAt = 0;
  private closed = false;

  constructor(
    private readonly chain: BatcherChain,
    private readonly store: BatchStore,
    private readonly opts: BatcherOptions,
    private readonly log: (m: string) => void,
    private readonly now: () => number = Date.now
  ) {}

  get pending(): number {
    return this.queue.length;
  }

  /** Queue a receipt. Throws synchronously if the receipt can't be hashed (so it never poisons a batch). */
  add(receipt: Receipt, salt: Buffer, paymentSignature?: string): void {
    canonicalJson(receipt);
    const entry: QueuedReceipt = { receipt, salt: salt.toString("hex"), ...(paymentSignature ? { paymentSignature } : {}) };
    if (this.closed) {
      void this.spill([entry], "arrived after shutdown");
      return;
    }
    this.queue.push(entry);
    if (this.queue.length > this.opts.maxQueue) {
      void this.spill(this.queue.splice(0, this.queue.length - this.opts.maxQueue), "queue full");
    }
    const wait = Math.max(0, this.nextAttemptAt - this.now());
    if (this.queue.length >= this.opts.maxReceipts && wait === 0) void this.flush();
    else this.schedule(Math.max(wait, this.queue.length >= this.opts.maxReceipts ? 0 : this.opts.maxDelayMs));
  }

  /** Post what's queued (respecting backoff). Resolves when done; never rejects. */
  flush(): Promise<void> {
    this.clearTimer();
    this.running = this.running
      .then(() => this.drain())
      .catch((e) => this.log(`receipt batcher error: ${firstLine(e)}`));
    return this.running;
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.nextAttemptAt = 0; // one last attempt, now
    await this.flush();
    await this.running;
    if (this.queue.length > 0) await this.spill(this.queue.splice(0), "not posted before shutdown");
    for (const file of this.unwritten.splice(0)) {
      await this.spill(
        file.receipts.map((receipt, i) => ({ receipt, salt: file.salts?.[i] ?? "" })),
        `batch #${file.batchIndex} was posted (${file.signature}) but its file couldn't be written`
      );
    }
    this.clearTimer();
  }

  private async spill(entries: QueuedReceipt[], why: string): Promise<void> {
    if (entries.length === 0) return;
    try {
      const path = await this.store.writePending(this.chain.runtimeAgentId, entries);
      this.log(`${entries.length} receipts saved to ${path} (${why})`);
    } catch (e) {
      this.log(`LOST ${entries.length} receipts (${why}); couldn't write a pending file: ${firstLine(e)}`);
    }
  }

  private schedule(ms: number) {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, ms);
    this.timer.unref?.();
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async drain(): Promise<void> {
    await this.writeUnwritten();
    while (this.queue.length > 0) {
      const wait = this.nextAttemptAt - this.now();
      if (wait > 0) {
        this.schedule(wait);
        return;
      }
      const entries = this.queue.slice(0, this.opts.maxReceipts);
      let batch: Batch;
      try {
        batch = buildBatch(entries.map((e) => e.receipt));
      } catch (e) {
        this.queue.splice(0, entries.length);
        await this.spill(entries, `couldn't build a batch: ${firstLine(e)}`);
        continue;
      }

      const posted = await this.post(batch);
      if (!posted) {
        this.failures += 1;
        const backoff = Math.min(this.opts.maxDelayMs * 2 ** this.failures, MAX_BACKOFF_MS);
        this.nextAttemptAt = this.closed ? 0 : this.now() + backoff;
        if (!this.closed) this.schedule(backoff);
        return;
      }
      // Landed: these receipts must never be posted again.
      this.queue.splice(0, entries.length);
      this.failures = 0;
      this.nextAttemptAt = 0;
      const payments: Record<string, string> = {};
      for (const e of entries) if (e.receipt.kind === "payment" && e.paymentSignature) payments[e.receipt.callId] = e.paymentSignature;
      this.unwritten.push({
        version: 1,
        agent: this.chain.runtimeAgentId,
        agentId: this.chain.agentIdHex,
        log: this.chain.log.toBase58(),
        batchIndex: posted.batchIndex,
        signature: posted.signature ?? "",
        root: batch.root.toString("hex"),
        leafCount: batch.leafCount,
        firstAt: batch.firstAt,
        lastAt: batch.lastAt,
        dataHash: batch.dataHash.toString("hex"),
        receipts: entries.map((e) => e.receipt),
        salts: entries.map((e) => e.salt),
        payments,
      });
      await this.writeUnwritten();
      this.log(`posted receipt batch #${posted.batchIndex} (${entries.length} receipts)`);
    }
  }

  private async writeUnwritten(): Promise<void> {
    const keep: BatchFile[] = [];
    for (const file of this.unwritten) {
      try {
        await this.store.write(file);
      } catch (e) {
        keep.push(file);
        this.log(`couldn't write batch #${file.batchIndex} file (will retry, won't re-post): ${firstLine(e)}`);
      }
    }
    this.unwritten = keep;
  }

  /** Post at the log's next index; an unclear outcome is settled by reading the log back. */
  private async post(batch: Batch): Promise<{ batchIndex: number; signature?: string } | null> {
    let log: LogState | null;
    try {
      log = await this.chain.fetchLog();
    } catch (e) {
      this.log(`can't read the receipt log: ${firstLine(e)}`);
      return null;
    }
    if (!log) {
      this.log(`no receipt log at ${this.chain.log.toBase58()}; the owner must create one (create_log)`);
      return null;
    }
    const expected = log.batchCount.toNumber();
    let outcome: SendOutcome | SettledOutcome = await this.chain.postBatch(batch, expected);
    if (outcome.status === "unknown") outcome = await outcome.settle;
    if (outcome.status === "confirmed") return { batchIndex: expected, signature: outcome.signature };

    // Failed, expired or undetermined: it may still have landed (e.g. a retry of a post that did).
    if (await this.landedAt(batch, expected)) {
      return { batchIndex: expected, signature: "signature" in outcome ? outcome.signature : undefined };
    }
    const code = "code" in outcome ? outcome.code : outcome.status;
    this.log(`posting receipt batch #${expected} failed (${code ?? "error"})`);
    return null;
  }

  private async landedAt(batch: Batch, index: number): Promise<boolean> {
    try {
      const log = await this.chain.fetchLog();
      if (!log || log.batchCount.toNumber() <= index) return false;
      const slot = log.recent[index % RECENT_BATCHES];
      return slot.batchIndex.toNumber() === index && Buffer.from(slot.root).equals(batch.root);
    } catch {
      return false;
    }
  }
}
