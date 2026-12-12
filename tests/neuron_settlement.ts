import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { expect } from "chai";
import { createHash } from "crypto";
import {
  CheckpointHeader,
  SettlementRecord,
  nextSettlementChain,
  replaySettlementChain,
  rollupStatePda,
} from "../sdk/src";
import { NeuronSettlement } from "../target/types/neuron_settlement";
import { confirmedProvider, eventsOf, expectError } from "./helpers";

const h = (s: string) => createHash("sha256").update(s).digest();

describe("neuron_settlement", () => {
  const provider = confirmedProvider();
  const program = anchor.workspace.neuronSettlement as Program<NeuronSettlement>;
  const admin = (provider.wallet as anchor.Wallet).payer;
  const stranger = Keypair.generate();
  let nextChainId = 1;
  const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const programData = PublicKey.findProgramAddressSync([program.programId.toBuffer()], BPF_UPGRADEABLE_LOADER)[0];

  const initialize = (chainId: number, signer: Keypair, sequencer: PublicKey, genesis: { blockhash: Buffer; stateRoot: Buffer }) =>
    program.methods
      .initialize(new BN(chainId), sequencer, Array.from(genesis.blockhash), Array.from(genesis.stateRoot))
      .accountsPartial({
        admin: signer.publicKey,
        rollup: rollupStatePda(chainId, program.programId),
        program: program.programId,
        programData,
        systemProgram: SystemProgram.programId,
      })
      .signers(signer === admin ? [] : [signer])
      .rpc();

  async function newRollup() {
    const chainId = nextChainId++;
    const sequencer = Keypair.generate();
    const rollup = rollupStatePda(chainId, program.programId);
    const genesis = { blockhash: h(`genesis-${chainId}`), stateRoot: h(`genesis-root-${chainId}`) };
    await initialize(chainId, admin, sequencer.publicKey, genesis);
    return { chainId, sequencer, rollup, genesis };
  }

  /** A simulated rollup block linked to `prev`. */
  const block = (slot: number, prev: Buffer): CheckpointHeader & { prev: Buffer } => ({
    slot,
    blockhash: h(`block-${slot}-${prev.toString("hex")}`),
    stateRoot: h(`root-${slot}`),
    prev,
  });

  const post = (rollup: PublicKey, signer: Keypair, b: ReturnType<typeof block>) =>
    program.methods
      .postCheckpoint(new BN(b.slot.toString()), Array.from(b.blockhash), Array.from(b.stateRoot), Array.from(b.prev))
      .accountsPartial({ sequencer: signer.publicKey, rollup })
      .signers([signer])
      .rpc();

  const verify = (rollup: PublicKey, slot: number, stateRoot: Buffer) =>
    program.methods.verifyStateRoot(new BN(slot), Array.from(stateRoot)).accountsPartial({ rollup }).rpc();

  it("starts at genesis", async () => {
    const r = await newRollup();
    const s = await program.account.rollupState.fetch(r.rollup);
    expect(s.sequencer.toBase58()).to.equal(r.sequencer.publicKey.toBase58());
    expect(s.latestSlot.toNumber()).to.equal(0);
    expect(Buffer.from(s.latestBlockhash).equals(r.genesis.blockhash)).to.equal(true);
    expect(Buffer.from(s.latestStateRoot).equals(r.genesis.stateRoot)).to.equal(true);
    expect(s.checkpointCount.toNumber()).to.equal(0);
  });

  it("records a linked chain of checkpoints the SDK can replay", async () => {
    const r = await newRollup();
    const posted: CheckpointHeader[] = [];
    let prev: Buffer = r.genesis.blockhash;
    for (const slot of [10, 20, 35]) {
      const b = block(slot, prev);
      const sig = await post(r.rollup, r.sequencer, b);
      const [ev] = (await eventsOf(provider, program, sig)).filter((e) => e.name.toLowerCase() === "checkpointposted");
      expect((ev.data as any).slot.toNumber()).to.equal(slot);
      posted.push(b);
      prev = b.blockhash;
    }

    const s = await program.account.rollupState.fetch(r.rollup);
    expect(s.latestSlot.toNumber()).to.equal(35);
    expect(Buffer.from(s.latestBlockhash).equals(prev)).to.equal(true);
    expect(s.checkpointCount.toNumber()).to.equal(3);
    expect(Buffer.from(s.chain).equals(replaySettlementChain(posted))).to.equal(true);
    expect(nextSettlementChain(Buffer.alloc(32), posted[0]).equals(replaySettlementChain(posted))).to.equal(false);
    // The sequencer key only signs; the admin wallet paid every fee.
    expect(await provider.connection.getBalance(r.sequencer.publicKey)).to.equal(0);
  });

  it("rejects checkpoints that go backwards, skip a parent, or come from anyone else", async () => {
    const r = await newRollup();
    const first = block(10, r.genesis.blockhash);
    await post(r.rollup, r.sequencer, first);

    await expectError(post(r.rollup, r.sequencer, block(10, first.blockhash)), "SlotNotIncreasing");
    await expectError(post(r.rollup, r.sequencer, block(5, first.blockhash)), "SlotNotIncreasing");
    await expectError(post(r.rollup, r.sequencer, block(11, r.genesis.blockhash)), "WrongParent");
    await expectError(post(r.rollup, r.sequencer, block(11, h("made up"))), "WrongParent");
    await expectError(post(r.rollup, stranger, block(11, first.blockhash)), "ConstraintHasOne");
    await post(r.rollup, r.sequencer, block(11, first.blockhash));
  });

  it("only the admin can rotate the sequencer, pause, or hand over admin", async () => {
    const r = await newRollup();
    const next = Keypair.generate();
    const admins = (signer: Keypair) => ({ admin: signer.publicKey, rollup: r.rollup });

    await expectError(
      program.methods.setSequencer(stranger.publicKey).accountsPartial(admins(stranger)).signers([stranger]).rpc(),
      "ConstraintHasOne"
    );
    await program.methods.setSequencer(next.publicKey).accountsPartial(admins(admin)).rpc();
    const b1 = block(1, r.genesis.blockhash);
    await expectError(post(r.rollup, r.sequencer, b1), "ConstraintHasOne");
    await post(r.rollup, next, b1);

    await program.methods.setPaused(true).accountsPartial(admins(admin)).rpc();
    await expectError(post(r.rollup, next, block(2, b1.blockhash)), "Paused");
    await program.methods.setPaused(false).accountsPartial(admins(admin)).rpc();
    await post(r.rollup, next, block(2, b1.blockhash));

    // Two-step handover: propose, then the new key must accept.
    const newAdmin = Keypair.generate();
    await program.methods.proposeAdmin(newAdmin.publicKey).accountsPartial(admins(admin)).rpc();
    await expectError(
      program.methods.acceptAdmin().accountsPartial({ newAdmin: stranger.publicKey, rollup: r.rollup }).signers([stranger]).rpc(),
      "NotPendingAdmin"
    );
    await program.methods.acceptAdmin().accountsPartial({ newAdmin: newAdmin.publicKey, rollup: r.rollup }).signers([newAdmin]).rpc();
    await expectError(program.methods.setPaused(true).accountsPartial(admins(admin)).rpc(), "ConstraintHasOne");
    await program.methods.setPaused(true).accountsPartial(admins(newAdmin)).signers([newAdmin]).rpc();
  });

  it("keeps the last 8 state roots verifiable on chain", async () => {
    const r = await newRollup();
    const posted: ReturnType<typeof block>[] = [];
    let prev: Buffer = r.genesis.blockhash;
    for (let slot = 1; slot <= 10; slot++) {
      const b = block(slot, prev);
      await post(r.rollup, r.sequencer, b);
      posted.push(b);
      prev = b.blockhash;
    }
    await verify(r.rollup, 10, posted[9].stateRoot);
    await verify(r.rollup, 3, posted[2].stateRoot);
    await expectError(verify(r.rollup, 2, posted[1].stateRoot), "UnknownCheckpoint"); // rotated out
    await expectError(verify(r.rollup, 10, posted[8].stateRoot), "UnknownCheckpoint"); // wrong root
  });

  it("matches the raw byte layout the sequencer node reads", async () => {
    const r = await newRollup();
    const b = block(42, r.genesis.blockhash);
    await post(r.rollup, r.sequencer, b);
    const data = (await provider.connection.getAccountInfo(r.rollup))!.data;

    expect(data.subarray(40, 72).equals(r.sequencer.publicKey.toBuffer())).to.equal(true);
    expect(data.readBigUInt64LE(72)).to.equal(BigInt(r.chainId));
    expect(data.subarray(80, 112).equals(r.genesis.blockhash)).to.equal(true);
    expect(data.readBigUInt64LE(112)).to.equal(42n);
    expect(data.subarray(120, 152).equals(b.blockhash)).to.equal(true);
    expect(data.subarray(152, 184).equals(b.stateRoot)).to.equal(true);
    expect(data.readBigUInt64LE(184)).to.equal(1n);
    expect(data[232]).to.equal(0);
  });

  // ----- hardening (security review) -----

  it("only the program's upgrade authority can initialize a rollup", async () => {
    const chainId = nextChainId++;
    const genesis = { blockhash: h("g"), stateRoot: h("r") };
    // Fund the front-runner so the rejection is the authority check, not an empty wallet.
    await provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: stranger.publicKey, lamports: 1_000_000_000 })
      )
    );
    // A front-runner can't claim the canonical address for a chain id.
    await expectError(initialize(chainId, stranger, stranger.publicKey, genesis), "NotUpgradeAuthority");
    await initialize(chainId, admin, Keypair.generate().publicKey, genesis);
  });

  it("verification stops while paused, waits out the challenge window, and skips invalidated roots", async () => {
    const r = await newRollup();
    const adminOnly = { admin: admin.publicKey, rollup: r.rollup };
    const b1 = block(1, r.genesis.blockhash);
    const b2 = block(2, b1.blockhash);
    await post(r.rollup, r.sequencer, b1);
    await post(r.rollup, r.sequencer, b2);
    await verify(r.rollup, 1, b1.stateRoot);

    await program.methods.setPaused(true).accountsPartial(adminOnly).rpc();
    await expectError(verify(r.rollup, 1, b1.stateRoot), "Paused");
    await program.methods.setPaused(false).accountsPartial(adminOnly).rpc();

    await program.methods.setChallengePeriod(new BN(3600)).accountsPartial(adminOnly).rpc();
    const b3 = block(3, b2.blockhash);
    await post(r.rollup, r.sequencer, b3);
    await expectError(verify(r.rollup, 3, b3.stateRoot), "ChallengeWindowOpen");
    await expectError(program.methods.setChallengePeriod(new BN(-1)).accountsPartial(adminOnly).rpc(), "InvalidChallengePeriod");
    await program.methods.setChallengePeriod(new BN(0)).accountsPartial(adminOnly).rpc();
    await verify(r.rollup, 3, b3.stateRoot);

    await program.methods.invalidateCheckpoint(new BN(3)).accountsPartial(adminOnly).rpc();
    await expectError(verify(r.rollup, 3, b3.stateRoot), "UnknownCheckpoint");
    await verify(r.rollup, 2, b2.stateRoot);
  });

  it("one bogus checkpoint can't brick settlement", async () => {
    const r = await newRollup();
    const b1 = block(1, r.genesis.blockhash);
    await post(r.rollup, r.sequencer, b1);
    // A slot near u64::MAX would block every later checkpoint; it's rejected.
    await expectError(post(r.rollup, r.sequencer, block(1_000_002, b1.blockhash)), "SlotGapTooLarge");
    await post(r.rollup, r.sequencer, block(1_000_001, b1.blockhash));
  });

  it("the admin can rewind past a bad checkpoint, and the rewind is in the chain", async () => {
    const r = await newRollup();
    const adminOnly = { admin: admin.publicKey, rollup: r.rollup };
    const history: SettlementRecord[] = [];
    const b1 = block(1, r.genesis.blockhash);
    const b2 = block(2, b1.blockhash);
    const bad = block(3, b2.blockhash);
    for (const b of [b1, b2, bad]) {
      await post(r.rollup, r.sequencer, b);
      history.push(b);
    }

    await expectError(program.methods.rewind(new BN(2)).accountsPartial(adminOnly).rpc(), "MustBePaused");
    await program.methods.setPaused(true).accountsPartial(adminOnly).rpc();
    await program.methods.rewind(new BN(2)).accountsPartial(adminOnly).rpc();
    history.push({ ...b2, rewind: true });
    await program.methods.setPaused(false).accountsPartial(adminOnly).rpc();

    await expectError(verify(r.rollup, 3, bad.stateRoot), "UnknownCheckpoint");
    // The sequencer re-posts slot 3 from block 2.
    const good = { ...block(3, b2.blockhash), stateRoot: h("good root 3") };
    await post(r.rollup, r.sequencer, good);
    history.push(good);
    await verify(r.rollup, 3, good.stateRoot);

    const s = await program.account.rollupState.fetch(r.rollup);
    expect(Buffer.from(s.chain).equals(replaySettlementChain(history))).to.equal(true);
    expect(Buffer.from(s.chain).equals(replaySettlementChain(history.filter((x) => !x.rewind)))).to.equal(false);

    // Slot 3 is in the recent list twice now, the bad one and the good one. Invalidating
    // slot 3 has to reach the good one, not be spent on the one that is already invalid.
    await program.methods.invalidateCheckpoint(new BN(3)).accountsPartial(adminOnly).rpc();
    await expectError(verify(r.rollup, 3, good.stateRoot), "UnknownCheckpoint");
    await expectError(program.methods.invalidateCheckpoint(new BN(3)).accountsPartial(adminOnly).rpc(), "UnknownCheckpoint");
  });

  it("an invalidated checkpoint takes the later ones with it, and nothing is posted on top of it", async () => {
    const r = await newRollup();
    const adminOnly = { admin: admin.publicKey, rollup: r.rollup };
    const b1 = block(1, r.genesis.blockhash);
    const b2 = block(2, b1.blockhash);
    const b3 = block(3, b2.blockhash);
    for (const b of [b1, b2, b3]) await post(r.rollup, r.sequencer, b);

    // Block 3 was built on block 2, so it goes too.
    await program.methods.invalidateCheckpoint(new BN(2)).accountsPartial(adminOnly).rpc();
    await verify(r.rollup, 1, b1.stateRoot);
    await expectError(verify(r.rollup, 2, b2.stateRoot), "UnknownCheckpoint");
    await expectError(verify(r.rollup, 3, b3.stateRoot), "UnknownCheckpoint");

    // The latest checkpoint is invalid now: the sequencer can't carry on from it.
    const b4 = block(4, b3.blockhash);
    await expectError(post(r.rollup, r.sequencer, b4), "LatestInvalidated");
    // An invalidated checkpoint can't be rewound to, in either way.
    await program.methods.setPaused(true).accountsPartial(adminOnly).rpc();
    await expectError(program.methods.rewind(new BN(2)).accountsPartial(adminOnly).rpc(), "UnknownCheckpoint");
    await expectError(
      program.methods.rewindTo(new BN(2), Array.from(b2.blockhash), Array.from(b2.stateRoot)).accountsPartial(adminOnly).rpc(),
      "InvalidatedCheckpoint"
    );

    // Back to block 1, and the same blocks are posted again and verify.
    await program.methods.rewind(new BN(1)).accountsPartial(adminOnly).rpc();
    await program.methods.setPaused(false).accountsPartial(adminOnly).rpc();
    for (const b of [b2, b3, b4]) await post(r.rollup, r.sequencer, b);
    await verify(r.rollup, 2, b2.stateRoot);
    await verify(r.rollup, 4, b4.stateRoot);
  });

  it("the admin can rewind to a checkpoint that has left the recent list", async () => {
    const r = await newRollup();
    const adminOnly = { admin: admin.publicKey, rollup: r.rollup };
    const history: SettlementRecord[] = [];
    const b1 = block(1, r.genesis.blockhash);
    await post(r.rollup, r.sequencer, b1);
    history.push(b1);

    // Someone with the sequencer's key posts eight linked checkpoints for blocks the
    // rollup never made. The last good checkpoint is pushed out of the recent list.
    const forged: ReturnType<typeof block>[] = [];
    let prev = b1.blockhash;
    for (let slot = 2; slot <= 9; slot++) {
      const b = { ...block(slot, prev), stateRoot: h(`forged root ${slot}`) };
      await post(r.rollup, r.sequencer, b);
      forged.push(b);
      history.push(b);
      prev = b.blockhash;
    }

    const rewindTo = (b: CheckpointHeader, signer = admin) =>
      program.methods
        .rewindTo(new BN(b.slot.toString()), Array.from(b.blockhash), Array.from(b.stateRoot))
        .accountsPartial({ admin: signer.publicKey, rollup: r.rollup })
        .signers(signer === admin ? [] : [signer])
        .rpc();

    // The admin stops it and replaces the key, but the old rewind can't reach block 1.
    const sequencer = Keypair.generate();
    await expectError(rewindTo(b1), "MustBePaused");
    await program.methods.setPaused(true).accountsPartial(adminOnly).rpc();
    await program.methods.setSequencer(sequencer.publicKey).accountsPartial(adminOnly).rpc();
    await expectError(program.methods.rewind(new BN(1)).accountsPartial(adminOnly).rpc(), "UnknownCheckpoint");

    await expectError(rewindTo(b1, stranger), "ConstraintHasOne");
    await rewindTo(b1);
    history.push({ ...b1, rewind: true });
    await program.methods.setPaused(false).accountsPartial(adminOnly).rpc();

    let s = await program.account.rollupState.fetch(r.rollup);
    expect(s.latestSlot.toNumber()).to.equal(1);
    expect(Buffer.from(s.latestBlockhash).equals(b1.blockhash)).to.equal(true);
    expect(Buffer.from(s.latestStateRoot).equals(b1.stateRoot)).to.equal(true);
    // None of the forged checkpoints verify any more.
    for (const b of forged) await expectError(verify(r.rollup, Number(b.slot), b.stateRoot), "UnknownCheckpoint");

    // The rollup's real block 2 goes on top of block 1.
    const b2 = block(2, b1.blockhash);
    await expectError(post(r.rollup, r.sequencer, b2), "ConstraintHasOne");
    await post(r.rollup, sequencer, b2);
    history.push(b2);
    await verify(r.rollup, 2, b2.stateRoot);

    // Rewinding to a checkpoint that is in the list keeps that one, and only that one.
    const b3 = block(3, b2.blockhash);
    await post(r.rollup, sequencer, b3);
    history.push(b3);
    await program.methods.setPaused(true).accountsPartial(adminOnly).rpc();
    await rewindTo(b3);
    history.push({ ...b3, rewind: true });
    await program.methods.setPaused(false).accountsPartial(adminOnly).rpc();
    await verify(r.rollup, 3, b3.stateRoot);
    await expectError(verify(r.rollup, 2, b2.stateRoot), "UnknownCheckpoint");
    const b4 = block(4, b3.blockhash);
    await post(r.rollup, sequencer, b4);
    history.push(b4);

    // Both rewinds are in the hash chain.
    s = await program.account.rollupState.fetch(r.rollup);
    expect(Buffer.from(s.chain).equals(replaySettlementChain(history))).to.equal(true);
  });
});
