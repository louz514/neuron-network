/**
 * Failure-path tests for the OpenHermit plugin's guard and batcher, with fake
 * chains (no validator). These are the cases from the plugin review: unknown
 * payment outcomes, lost replies, disk errors, bad receipts, backoff, overflow.
 */
import { BN } from "@coral-xyz/anchor";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import { expect } from "chai";
import { mkdtempSync, readdirSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Batch, BatchFile, ModelCallReceipt, Receipt, newSalt } from "../sdk/src";
import { BatcherChain, ReceiptBatcher } from "../plugins/openhermit/src/batcher";
import { SendOutcome, SettledOutcome } from "../plugins/openhermit/src/chain";
import { GuardChain, Payment, SpendGuard } from "../plugins/openhermit/src/guard";
import { BatchStore, PendingPayment } from "../plugins/openhermit/src/store";
import { ToolBeforePayload } from "../plugins/openhermit/src/types";
import { expandEnv, resolveRpc, rpcRedactor } from "../plugins/openhermit/src/config";

const USDC = 1_000_000;
const merchant = Keypair.generate().publicKey.toBase58();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const allowanceState = (over: Record<string, unknown> = {}) =>
  ({
    paused: false,
    mint: PublicKey.default,
    vault: PublicKey.default,
    approvalThreshold: new BN(10 * USDC),
    periodLimit: new BN(20 * USDC),
    periodSeconds: new BN(604_800),
    periodStart: new BN(Math.floor(Date.now() / 1000)),
    spentInPeriod: new BN(0),
    restrictPayees: false,
    ...over,
  }) as any;

class FakeGuardChain implements GuardChain {
  agentIdHex = "ab".repeat(32);
  state: any = allowanceState();
  fetchCalls = 0;
  failFetch = false;
  fetchDelay?: Promise<void>;
  spends = 0;
  outcome: () => SendOutcome = () => ({ status: "confirmed", signature: `sig${this.spends}` });

  async fetchAllowance() {
    this.fetchCalls += 1;
    if (this.fetchDelay) await this.fetchDelay;
    if (this.failFetch) throw new Error("fetch failed");
    return this.state;
  }
  async mintInfo() {
    return { decimals: 6, tokenProgram: TOKEN_PROGRAM_ID };
  }
  async destinationFor() {
    return PublicKey.default;
  }
  async spend(_s: any, _a: bigint, _m: Buffer, _p: PublicKey, beforeSend?: (sig: string, h: number) => Promise<void>): Promise<SendOutcome> {
    this.spends += 1;
    const signature = `sig${this.spends}`;
    if (beforeSend) {
      try {
        await beforeSend(signature, 100);
      } catch (error) {
        return { status: "failed", signature, error, code: "JournalFailed" };
      }
    }
    return this.outcome();
  }
}

function guardWith(chain: FakeGuardChain, over: Partial<ConstructorParameters<typeof SpendGuard>[2]> = {}) {
  const journal: PendingPayment[] = [];
  const logs: string[] = [];
  const guard = new SpendGuard(chain, { web_search: { price: "0.02", payTo: merchant } }, {
    cacheMs: 0,
    fetchTimeoutMs: 200,
    maxStalenessMs: 60_000,
    currencySymbol: "$",
    journal: async (p) => void journal.push(p),
    log: (m) => logs.push(m),
    ...over,
  });
  return { guard, journal, logs };
}

let callSeq = 0;
const call = (toolName: string, args: Record<string, unknown> = { q: "x" }): ToolBeforePayload => ({
  agentId: "a",
  sessionId: "s",
  toolName,
  toolCallId: `c${++callSeq}`,
  args,
});

describe("plugin guard (unit)", () => {
  it("an unconfirmed payment is never reported as failed, and if it lands the retry uses it", async () => {
    const chain = new FakeGuardChain();
    const settle = deferred<SettledOutcome>();
    chain.outcome = () => ({ status: "unknown", signature: "sig1", lastValidBlockHeight: 100, settle: settle.promise });
    const { guard, journal } = guardWith(chain);

    const first = await guard.check(call("web_search"));
    expect(first.decision.allow).to.equal(false);
    expect((first.decision as any).reason).to.include("still being confirmed").and.include("Don't retry");
    expect(journal.map((j) => j.signature)).to.deep.equal(["sig1"], "journaled before sending");

    // It lands later; the plugin turns it into a credit.
    settle.resolve({ status: "confirmed", signature: "sig1" });
    await first.pending!.settle;
    guard.addCredit(first.pending!.payment);

    const retry = await guard.check(call("web_search"));
    expect(retry.decision.allow).to.equal(true);
    expect(retry.credit?.signature).to.equal("sig1");
    expect(chain.spends).to.equal(1, "not charged twice");
  });

  it("a definitely-failed payment says nothing was charged", async () => {
    const chain = new FakeGuardChain();
    chain.outcome = () => ({ status: "failed", error: new Error("fetch failed"), code: "Network" });
    const { guard } = guardWith(chain);
    const r = await guard.check(call("web_search"));
    expect((r.decision as any).reason).to.include("Nothing was charged");
  });

  it("if the payment can't be journaled, it isn't sent", async () => {
    const chain = new FakeGuardChain();
    const { guard } = guardWith(chain, { journal: async () => Promise.reject(new Error("EACCES")) });
    const r = await guard.check(call("web_search"));
    expect(r.decision.allow).to.equal(false);
    expect((r.decision as any).reason).to.include("Couldn't record the payment receipt");
  });

  it("rides out a flaky RPC with recent state, then blocks every tool once it's too old", async () => {
    let now = 1_000_000;
    const chain = new FakeGuardChain();
    const { guard } = guardWith(chain, { maxStalenessMs: 10_000, now: () => now });
    expect((await guard.check(call("memory_get"))).decision.allow).to.equal(true);

    chain.failFetch = true;
    now += 5_000;
    expect((await guard.check(call("memory_get"))).decision.allow).to.equal(true, "recent state");
    now += 10_000;
    const blocked = await guard.check(call("memory_get"));
    expect(blocked.decision.allow).to.equal(false, "too old to know about Pause");
    expect((blocked.decision as any).reason).to.include("Can't reach Solana");
  });

  it("concurrent calls share one allowance fetch, and a hung fetch times out", async () => {
    const chain = new FakeGuardChain();
    const gate = deferred<void>();
    chain.fetchDelay = gate.promise;
    const { guard } = guardWith(chain, { fetchTimeoutMs: 50 });
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => guard.check(call("memory_get"))));
    expect(chain.fetchCalls).to.equal(1);
    // No state ever fetched and the fetch hung: fail closed.
    expect(results.every((r) => r.decision.allow === false)).to.equal(true);
    gate.resolve();
  });

  it("remembers a Paused rejection instead of forgetting it", async () => {
    const chain = new FakeGuardChain();
    chain.outcome = () => ({ status: "failed", signature: "s", error: new Error("paused"), code: "Paused" });
    const { guard } = guardWith(chain, { cacheMs: 60_000 });
    await guard.check(call("memory_get")); // fills the cache (not paused)
    await guard.check(call("web_search")); // chain says Paused
    const free = await guard.check(call("memory_get"));
    expect(free.decision.allow).to.equal(false);
    expect((free.decision as any).reason).to.include("paused");
  });

  it("tool names like 'toString' aren't mistaken for priced tools", async () => {
    const { guard } = guardWith(new FakeGuardChain());
    for (const name of ["toString", "constructor", "__proto__"]) {
      expect((await guard.check(call(name))).decision.allow, name).to.equal(true);
    }
  });
});

// ---------------------------------------------------------------------------

type Mode = "land" | "landButReplyLost" | "reject";

class FakeBatcherChain implements BatcherChain {
  runtimeAgentId = `agent-${Math.random().toString(16).slice(2)}`;
  agentIdHex = "cd".repeat(32);
  log = PublicKey.default;
  batchCount = 0;
  recent = Array.from({ length: 8 }, () => ({ batchIndex: new BN(0), root: new Array(32).fill(0), leafCount: 0 }));
  posts = 0;
  mode: Mode = "land";

  async fetchLog() {
    return { batchCount: new BN(this.batchCount), recent: this.recent } as any;
  }
  async postBatch(batch: Batch, expected: number): Promise<SendOutcome> {
    this.posts += 1;
    if (this.mode === "reject" || expected !== this.batchCount) {
      return { status: "failed", error: new Error("rejected"), code: expected !== this.batchCount ? "UnexpectedBatchIndex" : "Network" };
    }
    this.recent[expected % 8] = { batchIndex: new BN(expected), root: Array.from(batch.root), leafCount: batch.leafCount };
    this.batchCount += 1;
    return this.mode === "land"
      ? { status: "confirmed", signature: `post${this.posts}` }
      : { status: "failed", signature: `post${this.posts}`, error: new Error("socket hang up"), code: "Network" };
  }
}

class FlakyStore extends BatchStore {
  failWrites = 0;
  async write(file: BatchFile) {
    if (this.failWrites > 0) {
      this.failWrites -= 1;
      throw new Error("ENOSPC: no space left on device");
    }
    return super.write(file);
  }
}

let rSeq = 0;
const receipt = (over: Partial<ModelCallReceipt> = {}): ModelCallReceipt => ({
  v: 1,
  kind: "model",
  agentId: "cd".repeat(32),
  callId: `m${++rSeq}`,
  provider: "p",
  model: "m",
  requestHash: "00",
  outputHash: "11",
  startedAt: 1_700_000_000_000 + rSeq,
  completedAt: 1_700_000_000_500 + rSeq,
  ...over,
});

function batcherWith(chain: FakeBatcherChain, opts: Partial<{ maxReceipts: number; maxDelayMs: number; maxQueue: number }> = {}) {
  const store = new FlakyStore(mkdtempSync(join(tmpdir(), "neuron-batcher-")));
  const logs: string[] = [];
  const batcher = new ReceiptBatcher(chain, store, { maxReceipts: 32, maxDelayMs: 60_000, maxQueue: 1_000, ...opts }, (m) => logs.push(m));
  const pendingEntries = () =>
    readdirSync(store.agentDir(chain.runtimeAgentId))
      .filter((n) => n.startsWith("pending-"))
      .flatMap((n) => JSON.parse(readFileSync(join(store.agentDir(chain.runtimeAgentId), n), "utf8")).entries as { receipt: Receipt }[]);
  return { batcher, store, logs, pendingEntries };
}

describe("plugin batcher (unit)", () => {
  it("a batch that landed is never posted twice, even when the reply was lost", async () => {
    const chain = new FakeBatcherChain();
    chain.mode = "landButReplyLost";
    const { batcher, store } = batcherWith(chain);
    batcher.add(receipt(), newSalt());
    batcher.add(receipt(), newSalt());
    await batcher.dispose();

    expect(chain.posts).to.equal(1);
    expect(chain.batchCount).to.equal(1);
    const [file] = await store.list(chain.runtimeAgentId);
    expect(file.batchIndex).to.equal(0);
    expect(file.receipts).to.have.length(2);
  });

  it("a posted batch whose file can't be written is retried as a file, never re-posted", async () => {
    const chain = new FakeBatcherChain();
    const { batcher, store } = batcherWith(chain);
    store.failWrites = 3;
    batcher.add(receipt(), newSalt());
    await batcher.flush(); // posts; file write fails
    await batcher.flush(); // file write fails again
    expect(chain.posts).to.equal(1);
    await batcher.flush(); // fails a third time
    await batcher.dispose(); // succeeds
    expect(chain.posts).to.equal(1);
    expect(await store.list(chain.runtimeAgentId)).to.have.length(1);
  });

  it("a receipt that can't be hashed is refused at add() and doesn't wedge the batcher", async () => {
    const chain = new FakeBatcherChain();
    const { batcher, store } = batcherWith(chain);
    expect(() => batcher.add(receipt({ usage: { input: NaN, output: 1 } }), newSalt())).to.throw(/non-finite/);
    batcher.add(receipt(), newSalt());
    await batcher.dispose();
    expect((await store.list(chain.runtimeAgentId))[0].receipts).to.have.length(1);
  });

  it("backoff after a failure is respected even when receipts keep arriving", async () => {
    const chain = new FakeBatcherChain();
    chain.mode = "reject";
    const { batcher } = batcherWith(chain, { maxReceipts: 1, maxDelayMs: 1_000 });
    batcher.add(receipt(), newSalt());
    await sleep(20);
    for (let i = 0; i < 10; i++) batcher.add(receipt(), newSalt());
    await sleep(50);
    expect(chain.posts).to.equal(1, "no retry storm");
    await batcher.dispose(); // one final attempt, then everything is saved
    expect(chain.posts).to.equal(2);
  });

  it("overflow and shutdown save receipts to pending files instead of dropping them", async () => {
    const chain = new FakeBatcherChain();
    chain.mode = "reject";
    const { batcher, pendingEntries } = batcherWith(chain, { maxQueue: 2 });
    const payment: Receipt = {
      v: 1,
      kind: "payment",
      agentId: "cd".repeat(32),
      callId: "paid-1",
      tool: "web_search",
      argsHash: "22",
      amount: "20000",
      mint: PublicKey.default.toBase58(),
      destination: PublicKey.default.toBase58(),
      startedAt: 1,
      completedAt: 1,
    };
    batcher.add(payment, newSalt(), "spend-sig");
    batcher.add(receipt(), newSalt());
    batcher.add(receipt(), newSalt()); // overflows: the oldest (the payment) spills
    await batcher.dispose();
    batcher.add(receipt(), newSalt()); // after shutdown: straight to a pending file
    await sleep(50);

    const saved = pendingEntries();
    expect(saved).to.have.length(4);
    expect(saved.some((e) => e.receipt.kind === "payment")).to.equal(true);
  });
});

describe("private RPC config (unit)", () => {
  it("expands env vars so API keys never live in the config file", () => {
    process.env.NEURON_UNIT_KEY = "k3y-abcdef-123456";
    const rpc = resolveRpc({ rpcUrl: "https://mainnet.helius-rpc.com/?api-key=${NEURON_UNIT_KEY}", rpcHeaders: { "x-token": "${NEURON_UNIT_KEY}" } });
    expect(rpc.url).to.equal("https://mainnet.helius-rpc.com/?api-key=k3y-abcdef-123456");
    expect(rpc.headers["x-token"]).to.equal("k3y-abcdef-123456");
    delete process.env.NEURON_UNIT_KEY;
  });

  it("a missing env var is an error that names the variable, not a value", () => {
    expect(() => expandEnv("https://x/?api-key=${NEURON_MISSING_VAR}", "rpcUrl")).to.throw(/NEURON_MISSING_VAR is not set/);
  });

  it("scrubs URL keys, path tokens and header secrets from any text", () => {
    const redact = rpcRedactor({
      url: "https://user:pa55word@rpc.example.com/v1/abcdefghijklmnopqrstuvwx/?api-key=SECRET123456",
      headers: { authorization: "Bearer hdr-secret-999" },
    });
    const leaked =
      "request to https://user:pa55word@rpc.example.com/v1/abcdefghijklmnopqrstuvwx/?api-key=SECRET123456 failed; auth Bearer hdr-secret-999; other ?token=zzz";
    const clean = redact(leaked);
    for (const secret of ["pa55word", "abcdefghijklmnopqrstuvwx", "SECRET123456", "hdr-secret-999", "token=zzz"]) {
      expect(clean, secret).to.not.include(secret);
    }
    expect(clean).to.include("rpc.example.com");
  });
});

// Keep the helper type referenced (Payment shape is part of the guard's API).
export type _Payment = Payment;
