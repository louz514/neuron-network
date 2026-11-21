/**
 * Failure-path tests for the agent plugin's guard and batcher, with fake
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
import { Batch, BatchFile, ModelCallReceipt, PaymentReceipt, Receipt, newSalt, receiptLeaf } from "../sdk/src";
import { BatcherChain, ReceiptBatcher } from "../plugins/agent/src/batcher";
import { SendOutcome, SettledOutcome } from "../plugins/agent/src/chain";
import { Payment, SpendGuard } from "../plugins/agent/src/guard";
import { AllowanceRail, AllowanceRailChain, AllowanceView, PayRequest, PaymentRail } from "../plugins/agent/src/rail";
import { BatchStore, PendingPayment } from "../plugins/agent/src/store";
import { ToolBeforePayload } from "../plugins/agent/src/types";
import { expandEnv, resolveRpc, rpcRedactor, validateConfig } from "../plugins/agent/src/config";

const USDC = 1_000_000;
const merchant = Keypair.generate().publicKey.toBase58();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** The on-chain account, as Anchor decodes it (for AllowanceRail). */
const allowanceState = (over: Record<string, unknown> = {}) =>
  ({
    paused: false,
    agent: PublicKey.default,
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

/** What a rail hands the guard. */
const allowanceView = (over: Partial<AllowanceView> = {}): AllowanceView => ({
  paused: false,
  agent: PublicKey.default.toBase58(),
  mint: PublicKey.default.toBase58(),
  decimals: 6,
  approvalThreshold: BigInt(10 * USDC),
  periodLimit: BigInt(20 * USDC),
  periodSeconds: BigInt(604_800),
  periodStart: BigInt(Math.floor(Date.now() / 1000)),
  spentInPeriod: BigInt(0),
  raw: null,
  ...over,
});

class FakeRail implements PaymentRail {
  id = "fake";
  state: AllowanceView | null = allowanceView();
  fetchCalls = 0;
  failFetch = false;
  fetchDelay?: Promise<void>;
  spends = 0;
  requests: PayRequest[] = [];
  outcome: () => SendOutcome = () => ({ status: "confirmed", signature: `sig${this.spends}` });

  async read() {
    this.fetchCalls += 1;
    if (this.fetchDelay) await this.fetchDelay;
    if (this.failFetch) throw new Error("fetch failed");
    return this.state;
  }
  async destinationFor(_view: AllowanceView, payTo: string) {
    return `dest-of-${payTo}`;
  }
  async pay(request: PayRequest): Promise<SendOutcome> {
    this.spends += 1;
    this.requests.push(request);
    const signature = `sig${this.spends}`;
    if (request.beforeSend) {
      try {
        await request.beforeSend(signature, 100);
      } catch (error) {
        return { status: "failed", signature, error, code: "JournalFailed" };
      }
    }
    return this.outcome();
  }
  async checkPayment(signature: string): Promise<SettledOutcome> {
    return { status: "confirmed", signature };
  }
}

function guardWith(rail: FakeRail, over: Partial<ConstructorParameters<typeof SpendGuard>[3]> = {}) {
  const journal: PendingPayment[] = [];
  const logs: string[] = [];
  const guard = new SpendGuard(rail, "ab".repeat(32), { web_search: { price: "0.02", payTo: merchant } }, {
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
    const rail = new FakeRail();
    const settle = deferred<SettledOutcome>();
    rail.outcome = () => ({ status: "unknown", signature: "sig1", lastValidBlockHeight: 100, settle: settle.promise });
    const { guard, journal } = guardWith(rail);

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
    expect(rail.spends).to.equal(1, "not charged twice");
  });

  it("a definitely-failed payment says nothing was charged", async () => {
    const rail = new FakeRail();
    rail.outcome = () => ({ status: "failed", error: new Error("fetch failed"), code: "Network" });
    const { guard } = guardWith(rail);
    const r = await guard.check(call("web_search"));
    expect((r.decision as any).reason).to.include("Nothing was charged");
  });

  it("if the payment can't be journaled, it isn't sent", async () => {
    const rail = new FakeRail();
    const { guard } = guardWith(rail, { journal: async () => Promise.reject(new Error("EACCES")) });
    const r = await guard.check(call("web_search"));
    expect(r.decision.allow).to.equal(false);
    expect((r.decision as any).reason).to.include("Couldn't record the payment receipt");
  });

  it("rides out a flaky RPC with recent state, then blocks every tool once it's too old", async () => {
    let now = 1_000_000;
    const rail = new FakeRail();
    const { guard } = guardWith(rail, { maxStalenessMs: 10_000, now: () => now });
    expect((await guard.check(call("memory_get"))).decision.allow).to.equal(true);

    rail.failFetch = true;
    now += 5_000;
    expect((await guard.check(call("memory_get"))).decision.allow).to.equal(true, "recent state");
    now += 10_000;
    const blocked = await guard.check(call("memory_get"));
    expect(blocked.decision.allow).to.equal(false, "too old to know about Pause");
    expect((blocked.decision as any).reason).to.include("Can't reach Solana");
  });

  it("concurrent calls share one allowance fetch, and a hung fetch times out", async () => {
    const rail = new FakeRail();
    const gate = deferred<void>();
    rail.fetchDelay = gate.promise;
    const { guard } = guardWith(rail, { fetchTimeoutMs: 50 });
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => guard.check(call("memory_get"))));
    expect(rail.fetchCalls).to.equal(1);
    // No state ever fetched and the fetch hung: fail closed.
    expect(results.every((r) => r.decision.allow === false)).to.equal(true);
    gate.resolve();
  });

  it("remembers a Paused rejection instead of forgetting it", async () => {
    const rail = new FakeRail();
    rail.outcome = () => ({ status: "failed", signature: "s", error: new Error("paused"), code: "Paused" });
    const { guard } = guardWith(rail, { cacheMs: 60_000 });
    await guard.check(call("memory_get")); // fills the cache (not paused)
    await guard.check(call("web_search")); // the rail says Paused
    const free = await guard.check(call("memory_get"));
    expect(free.decision.allow).to.equal(false);
    expect((free.decision as any).reason).to.include("paused");
  });

  it("tool names like 'toString' aren't mistaken for priced tools", async () => {
    const { guard } = guardWith(new FakeRail());
    for (const name of ["toString", "constructor", "__proto__"]) {
      expect((await guard.check(call(name))).decision.allow, name).to.equal(true);
    }
  });

  it("pays through whichever rail it's given, and builds the receipt from the rail's answers", async () => {
    const rail = new FakeRail();
    rail.state = allowanceView({ mint: "OtherMint1111111111111111111111111111111111", decimals: 2 });
    const { guard, journal } = guardWith(rail);
    const r = await guard.check(call("web_search"));
    expect(r.decision.allow).to.equal(true);

    const receipt = r.payment!.receipt as PaymentReceipt;
    expect(receipt.amount).to.equal("2", "0.02 at the rail's 2 decimals");
    expect(receipt.mint).to.equal("OtherMint1111111111111111111111111111111111");
    expect(receipt.destination).to.equal(`dest-of-${merchant}`);

    const [request] = rail.requests;
    expect(request.payTo).to.equal(merchant);
    expect(request.amount).to.equal(BigInt(2));
    expect(request.view).to.equal(rail.state, "the view goes back to the rail untouched");
    expect(request.memo.equals(receiptLeaf(receipt))).to.equal(true, "memo is the receipt's leaf");
    expect(journal.map((j) => j.signature)).to.deep.equal(["sig1"], "journaled before the rail sent it");
  });

  it("the guard's own rules apply before any rail is asked to pay", async () => {
    const rail = new FakeRail();
    rail.state = allowanceView({ spentInPeriod: BigInt(20 * USDC) - BigInt(10_000) });
    const { guard } = guardWith(rail);
    const over = await guard.check(call("web_search"));
    expect((over.decision as any).reason).to.include("only $0.01");
    rail.state = allowanceView({ approvalThreshold: BigInt(10_000) });
    const ask = await guard.check(call("web_search"));
    expect((ask.decision as any).reason).to.include("ask-first limit");
    rail.state = allowanceView({ paused: true });
    expect(((await guard.check(call("memory_get"))).decision as any).reason).to.include("paused");
    expect(rail.spends).to.equal(0);
  });

  it("rail failure codes turn into the same messages, whatever the rail", async () => {
    const cases: [string, string][] = [
      ["AgentKeyReplaced", "session key was replaced"],
      ["PayeeNotAllowed", "hasn't allowed payments"],
      ["InsufficientTokenFunds", "add funds"],
      ["FeePayerOutOfSol", "out of SOL"],
      ["Network", "Nothing was charged"],
    ];
    for (const [code, text] of cases) {
      const rail = new FakeRail();
      rail.outcome = () => ({ status: "failed", signature: "s", error: new Error(code), code });
      const { guard } = guardWith(rail);
      expect(((await guard.check(call("web_search"))).decision as any).reason, code).to.include(text);
    }
  });
});

describe("allowance rail (unit)", () => {
  class FakeChain implements AllowanceRailChain {
    state: any = allowanceState({ spentInPeriod: new BN(1_500_000) });
    spent: { state: any; amount: bigint; payTo: PublicKey }[] = [];
    code = "";
    async fetchAllowance() {
      return this.state;
    }
    async mintInfo() {
      return { decimals: 6, tokenProgram: TOKEN_PROGRAM_ID };
    }
    async destinationFor(_s: any, payTo: PublicKey) {
      return payTo; // stand-in for the ATA
    }
    async spend(state: any, amount: bigint, _m: Buffer, payTo: PublicKey): Promise<SendOutcome> {
      this.spent.push({ state, amount, payTo });
      return this.code ? { status: "failed", signature: "s", error: new Error(this.code), code: this.code } : { status: "confirmed", signature: "ok" };
    }
    async checkSignature(signature: string): Promise<SettledOutcome> {
      return { status: "confirmed", signature };
    }
  }

  it("reads the on-chain account into plain numbers and addresses", async () => {
    const chain = new FakeChain();
    const view = (await new AllowanceRail(chain).read())!;
    expect(view.spentInPeriod).to.equal(BigInt(1_500_000));
    expect(view.periodLimit).to.equal(BigInt(20 * USDC));
    expect(view.periodSeconds).to.equal(BigInt(604_800));
    expect(view.decimals).to.equal(6);
    expect(view.agent).to.equal(PublicKey.default.toBase58());
    expect(view.raw).to.equal(chain.state);
    chain.state = null;
    expect(await new AllowanceRail(chain).read()).to.equal(null);
  });

  it("spends with the account it read, and maps Anchor errors to rail codes", async () => {
    const chain = new FakeChain();
    const rail = new AllowanceRail(chain);
    const view = (await rail.read())!;
    expect(await rail.destinationFor(view, merchant)).to.equal(merchant);

    expect((await rail.pay({ view, amount: BigInt(5), memo: Buffer.alloc(32), payTo: merchant })).status).to.equal("confirmed");
    expect(chain.spent[0].state).to.equal(chain.state);
    expect(chain.spent[0].payTo.toBase58()).to.equal(merchant);

    for (const [anchor, code] of [["ConstraintHasOne", "AgentKeyReplaced"], ["AccountNotInitialized", "PayeeNotAllowed"], ["OverPeriodLimit", "OverPeriodLimit"]]) {
      chain.code = anchor;
      const out = await rail.pay({ view, amount: BigInt(5), memo: Buffer.alloc(32), payTo: merchant });
      expect(out.status === "failed" && out.code, anchor).to.equal(code);
    }
  });

  it("config accepts the allowance rail and refuses unknown ones", () => {
    const base = { rpcUrl: "http://127.0.0.1:8899", feePayerKeypair: "fee.json", agents: {} };
    expect(validateConfig({ ...base }).paymentRail).to.equal(undefined);
    expect(validateConfig({ ...base, paymentRail: "allowance" }).paymentRail).to.equal("allowance");
    expect(() => validateConfig({ ...base, paymentRail: "ring" })).to.throw(/paymentRail must be one of: "allowance"/);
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
