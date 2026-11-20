import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { expect } from "chai";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { homedir, tmpdir } from "os";
import { join, resolve } from "path";
import {
  BatchFile,
  PaymentReceipt,
  ToolCallReceipt,
  agentIdFor,
  allowancePda,
  batchFromFile,
  proveReceipt,
  cpiEventsOf,
  receiptLeaf,
  receiptLogPda,
  vaultAddress,
} from "../sdk/src";
import { NeuronPluginConfig } from "../plugins/openhermit/src/config";
import { createNeuronPlugin } from "../plugins/openhermit/src/plugin";
import { BatchStore } from "../plugins/openhermit/src/store";
import {
  EventHandlers,
  ModelAfterPayload,
  PluginContext,
  ToolAfterPayload,
  ToolBeforePayload,
} from "../plugins/openhermit/src/types";
import { NeuronAllowance } from "../target/types/neuron_allowance";
import { NeuronReceipts } from "../target/types/neuron_receipts";
import { confirmedProvider } from "./helpers";

// Native dynamic import (ts-node would turn `import()` into `require`, and OpenHermit is ESM).
const esmImport = new Function("s", "return import(s)") as (s: string) => Promise<any>;

const USDC = 1_000_000;
const WEEK = new BN(7 * 24 * 60 * 60);
const weekly = (limit: number, askOver: number) => ({
  periodLimit: new BN(limit * USDC),
  periodSeconds: WEEK,
  approvalThreshold: new BN(askOver * USDC),
  restrictPayees: false,
});

describe("openhermit plugin", () => {
  const provider = confirmedProvider();
  const connection = provider.connection;
  const owner = (provider.wallet as anchor.Wallet).payer;
  const allowanceProgram = anchor.workspace.neuronAllowance as Program<NeuronAllowance>;
  const receiptsProgram = anchor.workspace.neuronReceipts as Program<NeuronReceipts>;

  const tmp = mkdtempSync(join(tmpdir(), "neuron-plugin-"));
  const store = new BatchStore(join(tmp, "receipts"));
  const merchant = Keypair.generate(); // a search / research tool provider
  const airline = Keypair.generate();
  let mint: PublicKey;
  let config: NeuronPluginConfig;

  type Assistant = { name: string; session: Keypair; allowance: PublicKey; vault: PublicKey; log: PublicKey };

  async function setupAssistant(shortName: string, rules = weekly(20, 10), fund = 50): Promise<Assistant> {
    // Prefixed so addresses never collide with assistants created by other test files.
    const name = `plugin-${shortName}`;
    const session = Keypair.generate();
    const keyPath = join(tmp, `${name}.json`);
    writeFileSync(keyPath, JSON.stringify(Array.from(session.secretKey)));
    const agentId = agentIdFor(name);
    const allowance = allowancePda(owner.publicKey, agentId);
    const vault = vaultAddress(mint, allowance);
    const log = receiptLogPda(owner.publicKey, agentId);

    await allowanceProgram.methods
      .createAllowance(Array.from(agentId), session.publicKey, rules)
      .accountsPartial({
        owner: owner.publicKey,
        allowance,
        mint,
        vault,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    await receiptsProgram.methods
      .createLog(Array.from(agentId), session.publicKey)
      .accountsPartial({ owner: owner.publicKey, log, systemProgram: SystemProgram.programId })
      .rpc();
    if (fund > 0) await mintTo(connection, owner, mint, vault, owner, BigInt(fund * USDC));

    config.agents[name] = { owner: owner.publicKey.toBase58(), sessionKeypair: keyPath };
    return { name, session, allowance, vault, log };
  }

  /** A stand-in for OpenHermit's per-agent PluginContext. */
  async function register(agentId: string, cfg = config) {
    const handlers: Partial<EventHandlers> = {};
    const logs: string[] = [];
    const ctx: PluginContext = {
      agentId,
      pluginKey: "neuron",
      logger: (m) => logs.push(m),
      on: (event, handler) => {
        (handlers as any)[event] = handler;
        return () => delete (handlers as any)[event];
      },
    };
    const dispose = await createNeuronPlugin({ config: cfg }).hooks.register(ctx);
    return { handlers: handlers as EventHandlers, logs, dispose: dispose as (() => Promise<void>) | undefined };
  }

  let seq = 0;
  const toolBefore = (agentId: string, toolName: string, args: Record<string, unknown> = { q: "flights to Toronto" }): ToolBeforePayload => ({
    agentId,
    sessionId: "session-1",
    toolName,
    toolCallId: `toolcall-${++seq}`,
    args,
  });
  const toolAfter = (b: ToolBeforePayload, result: unknown = { results: 3 }): ToolAfterPayload => ({
    ...b,
    result,
    durationMs: 120,
    ok: true,
  });
  const modelAfter = (agentId: string): ModelAfterPayload => ({
    agentId,
    sessionId: "session-1",
    turnIndex: 0,
    messages: [{ role: "user", content: "Find me a flight to Toronto under $300", timestamp: 1 }],
    callId: `modelcall-${++seq}`,
    provider: "openrouter",
    modelId: "qwen/qwen3-8b",
    systemPrompt: "You are a helpful assistant.",
    tools: [],
    startedAt: new Date(Date.now() - 900).toISOString(),
    output: { role: "assistant", content: [{ type: "text", text: "Searching 4 sites..." }] },
    usage: { input: 42, output: 7, cacheRead: 0, cacheWrite: 0 },
    stopReason: "stop",
    completedAt: new Date().toISOString(),
    durationMs: 900,
  });

  const usdcOf = async (wallet: PublicKey) => {
    try {
      const ata = getAssociatedTokenAddressSync(mint, wallet, true);
      return Number((await getAccount(connection, ata)).amount) / USDC;
    } catch {
      return 0;
    }
  };
  const vaultBalance = async (a: Assistant) => Number((await getAccount(connection, a.vault)).amount) / USDC;

  /** Rebuild every posted batch from its file and check each receipt with verify_receipt on chain. */
  async function verifyPosted(a: Assistant): Promise<BatchFile[]> {
    const files = await store.list(a.name);
    for (const f of files) {
      const batch = batchFromFile(f);
      for (let i = 0; i < batch.leafCount; i++) {
        const p = proveReceipt(batch, f.batchIndex, i);
        await receiptsProgram.methods
          .verifyReceipt(new BN(f.batchIndex), Array.from(batch.leaves[i]), i, p.proof.map((x) => Array.from(x)))
          .accountsPartial({ log: a.log })
          .rpc();
      }
    }
    return files;
  }

  before(async () => {
    mint = await createMint(connection, owner, owner.publicKey, null, 6);
    config = {
      rpcUrl: connection.rpcEndpoint,
      feePayerKeypair: process.env.ANCHOR_WALLET ?? join(homedir(), ".config/solana/id.json"),
      receiptsDir: store.dir,
      // Flush on shutdown, not on a timer, so tests are deterministic.
      batch: { maxReceipts: 50, maxDelayMs: 60_000 },
      allowanceCacheMs: 0,
      agents: {},
      tools: {
        web_search: { price: "0.02", payTo: merchant.publicKey.toBase58() },
        deep_research: { price: "9", payTo: merchant.publicKey.toBase58() },
        book_flight: { price: "274", payTo: airline.publicKey.toBase58() },
      },
    };
  });

  it("ignores agents that aren't Neuron assistants", async () => {
    const r = await register("someone-else");
    expect(Object.keys(r.handlers)).to.have.length(0);
    expect(r.dispose).to.equal(undefined);
  });

  it("turns model and tool calls into receipts that verify on chain", async () => {
    const a = await setupAssistant("receipt-bot", weekly(20, 10), 0);
    const r = await register(a.name);

    await r.handlers["model.after@v1"](modelAfter(a.name));
    const b = toolBefore(a.name, "memory_get", { key: "favorite airline" });
    expect(await r.handlers["tool.before@v1"](b)).to.deep.equal({ allow: true });
    await r.handlers["tool.after@v1"](toolAfter(b, { value: "Porter" }));
    await r.dispose!();

    const files = await verifyPosted(a);
    expect(files).to.have.length(1);
    expect(files[0].receipts.map((x) => x.kind)).to.deep.equal(["model", "tool"]);
    expect((await receiptsProgram.account.receiptLog.fetch(a.log)).receiptCount.toNumber()).to.equal(2);
    // The session key signed everything without ever holding SOL.
    expect(await connection.getBalance(a.session.publicKey)).to.equal(0);
  });

  it("pays for a priced tool from the allowance, and the payment is receipted", async () => {
    const a = await setupAssistant("shopper");
    const r = await register(a.name);
    const merchantBefore = await usdcOf(merchant.publicKey);

    const b = toolBefore(a.name, "web_search");
    expect(await r.handlers["tool.before@v1"](b)).to.deep.equal({ allow: true });
    await r.handlers["tool.after@v1"](toolAfter(b));
    await r.dispose!();

    expect(await usdcOf(merchant.publicKey)).to.be.closeTo(merchantBefore + 0.02, 1e-9);
    expect(await vaultBalance(a)).to.be.closeTo(49.98, 1e-9);

    const [file] = await verifyPosted(a);
    const payment = file.receipts.find((x) => x.kind === "payment") as PaymentReceipt;
    const tool = file.receipts.find((x) => x.kind === "tool") as ToolCallReceipt;
    expect(payment.amount).to.equal("20000");
    expect(tool.callId).to.equal(payment.callId);
    expect(tool.payment?.amount).to.equal("20000");

    // The on-chain payment's memo is the payment receipt: "Paid search tool, $0.02 ✓".
    const [spent] = (await cpiEventsOf(connection, allowanceProgram, file.payments[payment.callId])).filter(
      (e) => e.name.toLowerCase() === "spent"
    );
    expect(Buffer.from((spent.data as any).memo).equals(receiptLeaf(payment))).to.equal(true);
  });

  it("asks first instead of paying above the threshold", async () => {
    const a = await setupAssistant("traveler", weekly(20, 10), 300);
    const r = await register(a.name);

    const decision = await r.handlers["tool.before@v1"](toolBefore(a.name, "book_flight"));
    expect(decision.allow).to.equal(false);
    expect((decision as any).reason).to.include("$274.00").and.include("ask-first limit of $10.00");
    expect(await vaultBalance(a)).to.equal(300);
    await r.dispose!();
  });

  it("stops at the weekly allowance", async () => {
    const a = await setupAssistant("researcher");
    const r = await register(a.name);

    expect((await r.handlers["tool.before@v1"](toolBefore(a.name, "deep_research"))).allow).to.equal(true);
    expect((await r.handlers["tool.before@v1"](toolBefore(a.name, "deep_research"))).allow).to.equal(true);
    const third = await r.handlers["tool.before@v1"](toolBefore(a.name, "deep_research"));
    expect(third.allow).to.equal(false);
    expect((third as any).reason).to.include("only $2.00 of this week's allowance is left");
    expect(await vaultBalance(a)).to.equal(32);
    await r.dispose!();
  });

  it("Pause blocks every tool, even free ones", async () => {
    const a = await setupAssistant("pausable");
    const r = await register(a.name);
    const setPaused = (paused: boolean) =>
      allowanceProgram.methods.setPaused(paused).accountsPartial({ owner: owner.publicKey, allowance: a.allowance }).rpc();

    await setPaused(true);
    for (const tool of ["memory_get", "web_search"]) {
      const d = await r.handlers["tool.before@v1"](toolBefore(a.name, tool));
      expect(d.allow, tool).to.equal(false);
      expect((d as any).reason).to.include("paused");
    }
    await setPaused(false);
    expect((await r.handlers["tool.before@v1"](toolBefore(a.name, "memory_get"))).allow).to.equal(true);
    expect(await vaultBalance(a)).to.equal(50);
    await r.dispose!();
  });

  it("fails closed when Solana can't be reached: it can't confirm the assistant isn't paused", async () => {
    const keyPath = join(tmp, "offline.json");
    writeFileSync(keyPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
    // A private-RPC-style URL whose key comes from the environment.
    process.env.NEURON_TEST_RPC_KEY = "SECRET-rpc-key-do-not-leak-1234";
    const offline: NeuronPluginConfig = {
      ...config,
      rpcUrl: "http://127.0.0.1:9/?api-key=${NEURON_TEST_RPC_KEY}",
      agents: { offline: { owner: owner.publicKey.toBase58(), sessionKeypair: keyPath } },
    };
    const r = await register("offline", offline);

    for (const tool of ["web_search", "memory_get"]) {
      const d = await r.handlers["tool.before@v1"](toolBefore("offline", tool));
      expect(d.allow, tool).to.equal(false);
      expect((d as any).reason).to.include("Can't reach Solana");
    }
    expect(r.logs.some((l) => l.includes("couldn't verify Neuron accounts at startup"))).to.equal(true);
    // The key never reaches the logs or anything the assistant sees.
    const reasons = await Promise.all(["web_search", "memory_get"].map((t) => r.handlers["tool.before@v1"](toolBefore("offline", t))));
    const seen = [...r.logs, ...reasons.map((d) => (d as any).reason ?? "")].join("\n");
    expect(seen).to.not.include("SECRET-rpc-key-do-not-leak-1234");
    delete process.env.NEURON_TEST_RPC_KEY;
  });

  it("publishes exactly the bytes committed on chain, and keeps the salts private", async () => {
    const a = await setupAssistant("publisher", weekly(20, 10), 0);
    const r = await register(a.name);
    await r.handlers["model.after@v1"](modelAfter(a.name));
    await r.dispose!();

    const [record] = await store.list(a.name);
    const published = readFileSync(join(store.agentDir(a.name), "00000000.receipts.json"), "utf8");
    expect(createHash("sha256").update(published).digest("hex")).to.equal(record.dataHash);
    expect(published).to.not.include("salt");
    expect(record.salts).to.have.length(record.receipts.length);
  });

  it("an assistant configured with the wrong session key refuses to start", async () => {
    const a = await setupAssistant("wrong-key", weekly(20, 10), 0);
    const wrongKey = join(tmp, "wrong-key.json");
    writeFileSync(wrongKey, JSON.stringify(Array.from(Keypair.generate().secretKey)));
    const cfg: NeuronPluginConfig = { ...config, agents: { [a.name]: { owner: owner.publicKey.toBase58(), sessionKeypair: wrongKey } } };
    let err: unknown;
    try {
      await register(a.name, cfg);
    } catch (e) {
      err = e;
    }
    expect(String(err)).to.include("not this assistant's session key");
  });

  it("a paid call blocked for owner approval isn't charged again on the retry", async () => {
    const a = await setupAssistant("approval");
    const r = await register(a.name);
    const before = await usdcOf(merchant.publicKey);
    const args = { q: "flights to Toronto under $300" };

    const first = toolBefore(a.name, "web_search", args);
    expect((await r.handlers["tool.before@v1"](first)).allow).to.equal(true);
    // OpenHermit's ApprovalRequiredError, thrown inside the tool after it was paid for.
    await r.handlers["tool.after@v1"]({
      ...first,
      result: undefined,
      durationMs: 5,
      ok: false,
      error: "BLOCKED: Access to tool/web_search requires owner approval (request id: 7). The owner has been notified.",
    });

    const retry = toolBefore(a.name, "web_search", args);
    expect((await r.handlers["tool.before@v1"](retry)).allow).to.equal(true);
    await r.handlers["tool.after@v1"](toolAfter(retry));
    await r.dispose!();

    expect(await usdcOf(merchant.publicKey)).to.be.closeTo(before + 0.02, 1e-9); // paid once
    const receipts = (await verifyPosted(a)).flatMap((f) => f.receipts);
    expect(receipts.filter((x) => x.kind === "payment")).to.have.length(1);
    const tools = receipts.filter((x) => x.kind === "tool") as ToolCallReceipt[];
    expect(tools.map((t) => [t.ok, t.payment?.amount])).to.deep.equal([[false, "20000"], [true, "20000"]]);
  });

  describe("through OpenHermit's real plugin loader and event bus", () => {
    const openhermit = process.env.OPENHERMIT_DIR ?? join(homedir(), "OpenHermit");
    const loaderPath = join(openhermit, "apps/gateway/dist/plugin-manifests.js");
    const pluginsPath = join(openhermit, "apps/agent/dist/plugins.js");
    const eventsPath = join(openhermit, "apps/agent/dist/events.js");
    const pluginEntry = resolve(__dirname, "../plugins/openhermit/index.cjs");

    before(function () {
      if (![loaderPath, pluginsPath, eventsPath].every(existsSync)) this.skip();
    });

    it("loads at gateway boot, pays, blocks, and posts verifiable receipts", async () => {
      const a = await setupAssistant("hermit-agent");
      const configPath = join(tmp, "openhermit.json");
      writeFileSync(configPath, JSON.stringify(config, null, 2));
      process.env.NEURON_OPENHERMIT_CONFIG = configPath;

      const { buildPluginManifestRegistry } = await esmImport(loaderPath);
      const { attachPlugins } = await esmImport(pluginsPath);
      const { AgentEventBus } = await esmImport(eventsPath);
      const logs: string[] = [];
      const registry = await buildPluginManifestRegistry([pluginEntry], (m: string) => logs.push(m));
      expect(registry.size, logs.join("\n")).to.equal(1);

      const bus = new AgentEventBus();
      const attached = await attachPlugins(bus, { agentId: a.name, plugins: registry.manifests(), log: (m: string) => logs.push(m) });
      expect(attached.keys).to.deep.equal(["neuron"]);

      const merchantBefore = await usdcOf(merchant.publicKey);
      const search = toolBefore(a.name, "web_search");
      expect((await bus.veto("tool.before@v1", search)).allow).to.equal(true);
      await bus.emit("tool.after@v1", toolAfter(search));
      await bus.emit("model.after@v1", modelAfter(a.name));

      const flight = await bus.veto("tool.before@v1", toolBefore(a.name, "book_flight"));
      expect(flight.allow).to.equal(false);
      expect(flight.reason).to.include("ask-first");

      await attached.detach(); // runs the plugin's dispose: flushes receipts
      expect(await usdcOf(merchant.publicKey)).to.be.closeTo(merchantBefore + 0.02, 1e-9);

      const files = await verifyPosted(a);
      expect(files.flatMap((f) => f.receipts.map((x) => x.kind)).sort()).to.deep.equal(["model", "payment", "tool"]);
      expect(logs.some((l) => l.includes("Neuron active"))).to.equal(true);
    });
  });
});
