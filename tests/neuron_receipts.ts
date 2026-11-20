import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccount,
  createMint,
  getAssociatedTokenAddressSync,
  mintTo,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { expect } from "chai";
import {
  Batch,
  BatchHeader,
  ModelCallReceipt,
  RECENT_BATCHES,
  Receipt,
  ToolCallReceipt,
  buildBatch,
  checkReceiptProof,
  hashJson,
  nextChain,
  proveReceipt,
  receiptLeaf,
  receiptsGenesisChain,
  replayChain,
  cpiEventsOf,
} from "../sdk/src";
import { NeuronAllowance } from "../target/types/neuron_allowance";
import { NeuronReceipts } from "../target/types/neuron_receipts";
import { confirmedProvider, eventsOf, expectError, sha256 } from "./helpers";

describe("neuron_receipts", () => {
  const provider = confirmedProvider();
  const program = anchor.workspace.neuronReceipts as Program<NeuronReceipts>;
  const owner = (provider.wallet as anchor.Wallet).payer;
  const stranger = Keypair.generate();

  const logPda = (agentId: number[]) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("receipts"), owner.publicKey.toBuffer(), Buffer.from(agentId)],
      program.programId
    )[0];

  // Deterministic clock so receipts are reproducible.
  let clock = Date.UTC(2026, 10, 20, 12, 0, 0);
  const tick = (ms: number) => (clock += ms);

  const modelReceipt = (agentId: string, n: number): ModelCallReceipt => ({
    v: 1,
    kind: "model",
    agentId,
    callId: `call-${n}`,
    provider: "openrouter",
    model: "qwen/qwen3-8b",
    requestHash: hashJson({ messages: [{ role: "user", content: `question ${n}` }] }),
    outputHash: hashJson({ role: "assistant", content: `answer ${n}` }),
    usage: { input: 120 + n, output: 40 + n },
    stopReason: "stop",
    startedAt: tick(1_000),
    completedAt: tick(1_500),
  });

  const toolReceipt = (
    agentId: string,
    n: number,
    payment?: ToolCallReceipt["payment"]
  ): ToolCallReceipt => ({
    v: 1,
    kind: "tool",
    agentId,
    callId: `tool-${n}`,
    tool: "web_search",
    argsHash: hashJson({ q: `flights ${n}` }),
    resultHash: hashJson({ results: n }),
    ok: true,
    startedAt: tick(500),
    completedAt: tick(700),
    ...(payment ? { payment } : {}),
  });

  async function newLog(name: string) {
    const agentId = sha256(`openhermit:${name}`);
    const authority = Keypair.generate();
    const log = logPda(agentId);
    const createSig = await program.methods
      .createLog(agentId, authority.publicKey)
      .accountsPartial({ owner: owner.publicKey, log, systemProgram: SystemProgram.programId })
      .rpc();
    return { agentId, agentIdHex: Buffer.from(agentId).toString("hex"), authority, log, createSig };
  }

  /** Post at the log's next index (or `index`, to test the guard). */
  const post = async (log: PublicKey, authority: Keypair, b: BatchHeader, index?: number) => {
    const expected = index ?? (await program.account.receiptLog.fetch(log)).batchCount.toNumber();
    return program.methods
      .postBatch(
        new BN(expected),
        Array.from(b.root),
        b.leafCount,
        new BN(b.firstAt),
        new BN(b.lastAt),
        Array.from(b.dataHash)
      )
      .accountsPartial({ authority: authority.publicKey, log })
      .signers([authority])
      .rpc();
  };

  const genesisOf = async (log: PublicKey) => Buffer.from((await program.account.receiptLog.fetch(log)).chain);

  const verifyOnChain = (
    log: PublicKey,
    batchIndex: number,
    leaf: Buffer,
    leafIndex: number,
    proof: Buffer[]
  ) =>
    program.methods
      .verifyReceipt(
        new BN(batchIndex),
        Array.from(leaf),
        leafIndex,
        proof.map((p) => Array.from(p))
      )
      .accountsPartial({ log })
      .rpc();

  const batchPostedEvents = async (sig: string) =>
    (await eventsOf(provider, program, sig))
      .filter((e) => e.name.toLowerCase() === "batchposted")
      .map((e) => e.data as any);

  it("creates an empty, constant-size log", async () => {
    const a = await newLog("empty");
    const log = await program.account.receiptLog.fetch(a.log);

    expect(log.authority.toBase58()).to.equal(a.authority.publicKey.toBase58());
    expect(log.batchCount.toNumber()).to.equal(0);
    expect(log.recent).to.have.length(RECENT_BATCHES);
    // The chain starts from a genesis value unique to this log and creation slot.
    const [created] = (await eventsOf(provider, program, a.createSig)).filter((e) => e.name.toLowerCase() === "logcreated");
    const ev = created.data as any;
    const genesis = receiptsGenesisChain(a.log.toBuffer(), owner.publicKey.toBuffer(), Buffer.from(a.agentId), ev.createdSlot.toNumber());
    expect(Buffer.from(ev.genesisChain).equals(genesis)).to.equal(true);
    expect(Buffer.from(log.chain).equals(genesis)).to.equal(true);
    expect(genesis.equals(Buffer.alloc(32))).to.equal(false);
  });

  it("posts a batch root and verifies every receipt on chain", async () => {
    const a = await newLog("batcher");
    expect(await provider.connection.getBalance(a.authority.publicKey)).to.equal(0);

    const receipts: Receipt[] = [
      modelReceipt(a.agentIdHex, 1),
      toolReceipt(a.agentIdHex, 1),
      modelReceipt(a.agentIdHex, 2),
      toolReceipt(a.agentIdHex, 2),
      modelReceipt(a.agentIdHex, 3),
    ];
    const batch = buildBatch(receipts);
    const genesis = await genesisOf(a.log);
    const sig = await post(a.log, a.authority, batch);

    const log = await program.account.receiptLog.fetch(a.log);
    expect(log.batchCount.toNumber()).to.equal(1);
    expect(log.receiptCount.toNumber()).to.equal(5);
    // The TS SDK and the program agree on the chain hash.
    expect(Buffer.from(log.chain).toString("hex")).to.equal(
      nextChain(genesis, 0, batch).toString("hex")
    );

    const [posted] = await batchPostedEvents(sig);
    expect(Buffer.from(posted.root).equals(batch.root)).to.equal(true);
    expect(Buffer.from(posted.dataHash).equals(batch.dataHash)).to.equal(true);

    for (let i = 0; i < receipts.length; i++) {
      const p = proveReceipt(batch, 0, i);
      expect(checkReceiptProof(p), `off-chain #${i}`).to.equal(true);
      await verifyOnChain(a.log, 0, receiptLeaf(p.receipt), i, p.proof);
    }
  });

  it("rejects a tampered receipt, a wrong position and an unknown batch", async () => {
    const a = await newLog("tamper");
    const batch = buildBatch([
      modelReceipt(a.agentIdHex, 1),
      modelReceipt(a.agentIdHex, 2),
      toolReceipt(a.agentIdHex, 3),
    ]);
    await post(a.log, a.authority, batch);

    const p = proveReceipt(batch, 0, 1);
    const forged: ModelCallReceipt = {
      ...(p.receipt as ModelCallReceipt),
      outputHash: hashJson({ role: "assistant", content: "something else" }),
    };
    expect(checkReceiptProof({ ...p, receipt: forged })).to.equal(false);
    await expectError(verifyOnChain(a.log, 0, receiptLeaf(forged), 1, p.proof), "InvalidProof");
    await expectError(verifyOnChain(a.log, 0, receiptLeaf(p.receipt), 0, p.proof), "InvalidProof");
    await expectError(
      verifyOnChain(a.log, 1, receiptLeaf(p.receipt), 1, p.proof),
      "BatchNotRecent"
    );
  });

  it("only the authority can post, and rotating it revokes the old key", async () => {
    const a = await newLog("rotate");
    const batch = buildBatch([modelReceipt(a.agentIdHex, 1)]);

    await expectError(post(a.log, stranger, batch), "ConstraintHasOne");
    const next = Keypair.generate();
    await program.methods
      .setAuthority(next.publicKey)
      .accountsPartial({ owner: owner.publicKey, log: a.log })
      .rpc();
    await expectError(post(a.log, a.authority, batch), "ConstraintHasOne");
    await post(a.log, next, batch);
  });

  it("a retried or racing post can't create a duplicate batch", async () => {
    const a = await newLog("duplicate");
    const batch = buildBatch([modelReceipt(a.agentIdHex, 1)]);
    await post(a.log, a.authority, batch, 0);
    // The same post again (a retry after an unclear timeout) names index 0, which is taken.
    await expectError(post(a.log, a.authority, batch, 0), "UnexpectedBatchIndex");
    await expectError(post(a.log, a.authority, batch, 5), "UnexpectedBatchIndex");
    const log = await program.account.receiptLog.fetch(a.log);
    expect(log.batchCount.toNumber()).to.equal(1);
    expect(log.receiptCount.toNumber()).to.equal(1);
  });

  it("rejects empty batches and backwards time ranges", async () => {
    const a = await newLog("invalid");
    const batch = buildBatch([modelReceipt(a.agentIdHex, 1)]);

    await expectError(post(a.log, a.authority, { ...batch, leafCount: 0 }), "EmptyBatch");
    await expectError(
      post(a.log, a.authority, { ...batch, firstAt: batch.lastAt + 1 }),
      "InvalidTimeRange"
    );
  });

  it("keeps the last 8 roots on chain, and the hash chain proves every older batch", async () => {
    const a = await newLog("history");
    const genesis = await genesisOf(a.log);
    const total = RECENT_BATCHES + 2;
    const batches: Batch[] = [];
    const posted: any[] = [];
    for (let i = 0; i < total; i++) {
      const b = buildBatch([modelReceipt(a.agentIdHex, i), toolReceipt(a.agentIdHex, i)]);
      posted.push(...(await batchPostedEvents(await post(a.log, a.authority, b))));
      batches.push(b);
    }

    // The oldest batches have rotated out of the on-chain ring...
    const oldest = proveReceipt(batches[0], 0, 0);
    await expectError(
      verifyOnChain(a.log, 0, receiptLeaf(oldest.receipt), 0, oldest.proof),
      "BatchNotRecent"
    );
    // ...the newest still verify directly on chain...
    const newest = proveReceipt(batches[total - 1], total - 1, 1);
    await verifyOnChain(a.log, total - 1, receiptLeaf(newest.receipt), 1, newest.proof);

    // ...and replaying the BatchPosted events reproduces the on-chain chain, so
    // batch 0's root is provably the one that was posted.
    const headers: BatchHeader[] = posted.map((e) => ({
      root: Buffer.from(e.root),
      leafCount: e.leafCount,
      firstAt: e.firstAt.toNumber(),
      lastAt: e.lastAt.toNumber(),
      dataHash: Buffer.from(e.dataHash),
    }));
    const log = await program.account.receiptLog.fetch(a.log);
    expect(replayChain(headers, genesis).equals(Buffer.from(log.chain))).to.equal(true);
    expect(headers[0].root.equals(batches[0].root)).to.equal(true);
    expect(checkReceiptProof(oldest)).to.equal(true);

    // Dropping or editing any historical batch breaks the replay.
    expect(replayChain(headers.slice(1), genesis).equals(Buffer.from(log.chain))).to.equal(false);
    const edited = headers.map((h, i) => (i === 3 ? { ...h, leafCount: h.leafCount + 1 } : h));
    expect(replayChain(edited, genesis).equals(Buffer.from(log.chain))).to.equal(false);
    // ...and so does replaying from the wrong starting point.
    expect(replayChain(headers, Buffer.alloc(32)).equals(Buffer.from(log.chain))).to.equal(false);
  });

  it("a payment's memo is its receipt, so every spend gets a verified checkmark", async () => {
    const allowanceProgram = anchor.workspace.neuronAllowance as Program<NeuronAllowance>;
    const connection = provider.connection;
    const mint = await createMint(connection, owner, owner.publicKey, null, 6);
    const merchant = Keypair.generate();
    const merchantUsdc = await createAssociatedTokenAccount(connection, owner, mint, merchant.publicKey);

    // One assistant, one session key: it pays from its allowance and posts its receipts.
    const a = await newLog("checkmark");
    const agentKey = a.authority;
    const allowance = PublicKey.findProgramAddressSync(
      [Buffer.from("allowance"), owner.publicKey.toBuffer(), Buffer.from(a.agentId)],
      allowanceProgram.programId
    )[0];
    const vault = getAssociatedTokenAddressSync(mint, allowance, true);
    await allowanceProgram.methods
      .createAllowance(a.agentId, agentKey.publicKey, {
        periodLimit: new BN(20_000_000),
        periodSeconds: new BN(7 * 24 * 60 * 60),
        approvalThreshold: new BN(10_000_000),
        restrictPayees: false,
      })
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
    await mintTo(connection, owner, mint, vault, owner, 50_000_000n);

    // "Paid search tool, $0.02": the receipt describes the call and the payment,
    // and its leaf hash goes on chain as the payment memo.
    const receipt = toolReceipt(a.agentIdHex, 7, {
      amount: "20000",
      mint: mint.toBase58(),
      destination: merchantUsdc.toBase58(),
    });
    const spendSig = await allowanceProgram.methods
      .spend(new BN(20_000), Array.from(receiptLeaf(receipt)))
      .accountsPartial({
        agent: agentKey.publicKey,
        allowance,
        mint,
        vault,
        destination: merchantUsdc,
        payeeEntry: null,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([agentKey])
      .rpc();

    const batch = buildBatch([modelReceipt(a.agentIdHex, 7), receipt, modelReceipt(a.agentIdHex, 8)]);
    await post(a.log, agentKey, batch);

    // The activity feed reads the Spent event and checks its memo against the receipt log.
    const [spent] = (await cpiEventsOf(provider.connection, allowanceProgram, spendSig)).filter(
      (e) => e.name.toLowerCase() === "spent"
    );
    const memo = Buffer.from((spent.data as any).memo);
    const leafIndex = batch.leaves.findIndex((l) => l.equals(memo));
    expect(leafIndex).to.equal(1);

    const p = proveReceipt(batch, 0, leafIndex);
    await verifyOnChain(a.log, 0, memo, leafIndex, p.proof);
    expect((p.receipt as ToolCallReceipt).payment?.amount).to.equal("20000");
  });
});
