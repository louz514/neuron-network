import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  NATIVE_MINT,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { expect } from "chai";
import { createHash, randomBytes } from "crypto";
import {
  accountLeaf,
  bridgeAssetPda,
  bridgePda,
  bridgeVaultPda,
  claimPda,
  depositInstructions,
  depositPda,
  encodeWithdrawalAccount,
  finalizeWithdrawalArgs,
  finalizeWithdrawalInstruction,
  hashNode,
  merkleProof,
  merkleRoot,
  nextDepositChain,
  rollupBridgePda,
  rollupStatePda,
  rollupWithdrawInstruction,
  settledCheckpoints,
  verifyMerkleProof,
  withdrawalHash,
  withdrawalPda,
  WithdrawalRecord,
  wrappedMintPda,
} from "../sdk/src";
import { NeuronBridge } from "../target/types/neuron_bridge";
import { NeuronSettlement } from "../target/types/neuron_settlement";
import { confirmedProvider, eventsOf, expectError } from "./helpers";

const h = (s: string) => createHash("sha256").update(s).digest();
const USDC = 1_000_000;

/** Fails unless `p` rejects with `needle` in its message or logs. */
async function expectFailure(p: Promise<unknown>, needle: string) {
  let err: any;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  if (!err) expect.fail(`expected a failure mentioning ${needle}`);
  const text = `${err?.message ?? err} ${(err?.logs ?? err?.transactionLogs ?? []).join("\n")}`;
  expect(text, text).to.include(needle);
}

describe("neuron_bridge", () => {
  const provider = confirmedProvider();
  const conn = provider.connection;
  const program = anchor.workspace.neuronBridge as Program<NeuronBridge>;
  const settlement = anchor.workspace.neuronSettlement as Program<NeuronSettlement>;
  const admin = (provider.wallet as anchor.Wallet).payer;
  const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const programData = (id: PublicKey) => PublicKey.findProgramAddressSync([id.toBuffer()], LOADER)[0];

  const CHAIN_ID = 7_001; // other suites use small chain ids on the same validator
  const OTHER_CHAIN_ID = 7_002;
  const bridge = bridgePda(CHAIN_ID, program.programId);
  const rollup = rollupStatePda(CHAIN_ID, settlement.programId);
  const rollupBridge = rollupBridgePda(CHAIN_ID, program.programId);
  const genesis = { blockhash: h("bridge-genesis"), stateRoot: h("bridge-genesis-root") };

  const sequencer = Keypair.generate();
  const relayer = Keypair.generate();
  const alice = Keypair.generate(); // deposits on Solana, withdraws on the rollup
  const bob = Keypair.generate(); // withdrawal recipient on Solana
  const stranger = Keypair.generate();
  let usdc: PublicKey;
  let aliceUsdc: PublicKey;

  /** Signed by `signers` only (the first pays), with program errors parsed like `.rpc()`. */
  const send = async (ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair = signers[0] ?? admin) => {
    const tx = new Transaction().add(...ixs);
    const latest = await conn.getLatestBlockhash();
    tx.feePayer = payer.publicKey;
    tx.recentBlockhash = latest.blockhash;
    tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
    try {
      const signature = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
      await conn.confirmTransaction({ signature, ...latest }, "confirmed");
      return signature;
    } catch (e: any) {
      const logs: string[] | undefined = e?.logs ?? e?.transactionLogs;
      const parsed = logs ? anchor.AnchorError.parse(logs) : null;
      throw parsed ?? e;
    }
  };
  const tokenAmount = async (account: PublicKey) => Number((await getAccount(conn, account)).amount);

  // Settlement: checkpoints posted by our sequencer key.
  let prevBlockhash = genesis.blockhash;
  const postCheckpoint = async (slot: number, stateRoot: Buffer) => {
    const blockhash = h(`block-${slot}`);
    await settlement.methods
      .postCheckpoint(new BN(slot), Array.from(blockhash), Array.from(stateRoot), Array.from(prevBlockhash))
      .accountsPartial({ sequencer: sequencer.publicKey, rollup })
      .signers([sequencer])
      .rpc();
    prevBlockhash = blockhash;
  };
  const setChallengePeriod = (seconds: number) =>
    settlement.methods.setChallengePeriod(new BN(seconds)).accountsPartial({ admin: admin.publicKey, rollup }).rpc();

  const initializeBridge = (signer: Keypair, rollupState = rollup, chainId = CHAIN_ID) =>
    program.methods
      .initialize(new BN(chainId))
      .accountsPartial({
        admin: signer.publicKey,
        bridge: bridgePda(chainId, program.programId),
        rollup: rollupState,
        program: program.programId,
        programData: programData(program.programId),
        systemProgram: SystemProgram.programId,
      })
      .signers(signer === admin ? [] : [signer])
      .rpc();

  const registerAsset = (signer: Keypair, mint: PublicKey, cap: number) =>
    program.methods
      .registerAsset(new BN(cap))
      .accountsPartial({
        admin: signer.publicKey,
        bridge,
        mint,
        asset: bridgeAssetPda(bridge, mint, program.programId),
        vault: bridgeVaultPda(bridge, mint, program.programId),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers(signer === admin ? [] : [signer])
      .rpc();

  const deposit = async (depositor: Keypair, mint: PublicKey, amount: number, recipient: PublicKey) => {
    const { instructions, index } = await depositInstructions(program, {
      chainId: CHAIN_ID,
      mint,
      amount,
      depositor: depositor.publicKey,
      recipient,
    });
    const signature = await send(instructions, [depositor]);
    return { signature, index };
  };

  const setPaused = (paused: boolean, signer = admin) =>
    program.methods
      .setPaused(paused)
      .accountsPartial({ admin: signer.publicKey, bridge })
      .signers(signer === admin ? [] : [signer])
      .rpc();

  before(async () => {
    for (const kp of [alice, bob, stranger, relayer, sequencer]) {
      const sig = await conn.requestAirdrop(kp.publicKey, 20 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction({ signature: sig, ...(await conn.getLatestBlockhash()) }, "confirmed");
    }
    usdc = await createMint(conn, admin, admin.publicKey, null, 6);
    aliceUsdc = (await getOrCreateAssociatedTokenAccount(conn, admin, usdc, alice.publicKey)).address;
    await mintTo(conn, admin, usdc, aliceUsdc, admin, 1_000 * USDC);
  });

  it("initializes only for the upgrade authority, and only once settlement exists", async () => {
    await expectError(initializeBridge(admin), "AccountNotInitialized");
    await settlement.methods
      .initialize(new BN(CHAIN_ID), sequencer.publicKey, Array.from(genesis.blockhash), Array.from(genesis.stateRoot))
      .accountsPartial({
        admin: admin.publicKey,
        rollup,
        program: settlement.programId,
        programData: programData(settlement.programId),
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    await expectError(initializeBridge(stranger), "NotUpgradeAuthority");
    await initializeBridge(admin);

    const b = await program.account.bridge.fetch(bridge);
    expect(b.admin.toBase58()).to.equal(admin.publicKey.toBase58());
    expect(b.rollup.toBase58()).to.equal(rollup.toBase58(), "pins the settlement state");
    expect(b.chainId.toNumber()).to.equal(CHAIN_ID);
    expect(b.depositCount.toNumber()).to.equal(0);
    expect(b.paused).to.equal(false);
  });

  it("lets only the admin register an asset", async () => {
    await expectError(registerAsset(stranger, usdc, 500 * USDC), "ConstraintHasOne");
    await registerAsset(admin, usdc, 500 * USDC);
    const asset = await program.account.asset.fetch(bridgeAssetPda(bridge, usdc, program.programId));
    expect(asset.mint.toBase58()).to.equal(usdc.toBase58());
    expect(asset.decimals).to.equal(6);
    expect(asset.depositCap.toNumber()).to.equal(500 * USDC);
    const vault = await getAccount(conn, asset.vault);
    expect(vault.owner.toBase58()).to.equal(bridge.toBase58(), "the bridge PDA owns the vault");
  });

  it("locks deposits in the vault, numbered and chained like the rollup expects", async () => {
    const first = await deposit(alice, usdc, 100 * USDC, alice.publicKey);
    const second = await deposit(alice, usdc, 50 * USDC, alice.publicKey);
    expect(first.index).to.equal(0n);
    expect(second.index).to.equal(1n);

    let chain: Buffer = Buffer.alloc(32);
    for (const [i, amount] of [
      [0, 100 * USDC],
      [1, 50 * USDC],
    ]) {
      const d = await program.account.deposit.fetch(depositPda(bridge, i, program.programId));
      chain = nextDepositChain(chain, { index: i, depositor: alice.publicKey, recipient: alice.publicKey, mint: usdc, amount, decimals: 6 });
      expect(d.index.toNumber()).to.equal(i);
      expect(d.amount.toNumber()).to.equal(amount);
      expect(d.recipient.toBase58()).to.equal(alice.publicKey.toBase58());
      expect(d.decimals).to.equal(6);
      expect(Buffer.from(d.chain).equals(chain), "SDK mirrors the chain").to.equal(true);
    }
    const b = await program.account.bridge.fetch(bridge);
    expect(b.depositCount.toNumber()).to.equal(2);
    expect(Buffer.from(b.depositChain).equals(chain)).to.equal(true);
    expect(await tokenAmount(bridgeVaultPda(bridge, usdc, program.programId))).to.equal(150 * USDC);
    expect(await tokenAmount(aliceUsdc)).to.equal(850 * USDC);

    const [ev] = (await eventsOf(provider, program, second.signature)).filter((e) => e.name.toLowerCase() === "deposited");
    expect((ev.data as any).index.toNumber()).to.equal(1);
  });

  it("enforces the deposit cap, amounts, recipients and the pause switch", async () => {
    await expectError(deposit(alice, usdc, 400 * USDC, alice.publicKey), "DepositCapExceeded");
    await expectError(deposit(alice, usdc, 0, alice.publicKey), "ZeroAmount");
    await expectError(deposit(alice, usdc, USDC, PublicKey.default), "InvalidRecipient");
    await expectError(setPaused(true, stranger), "ConstraintHasOne");
    await setPaused(true);
    await expectError(deposit(alice, usdc, USDC, alice.publicKey), "Paused");
    await setPaused(false);

    const asset = bridgeAssetPda(bridge, usdc, program.programId);
    await program.methods.setDepositCap(new BN(1_000 * USDC)).accountsPartial({ admin: admin.publicKey, bridge, asset }).rpc();
    expect((await program.account.asset.fetch(asset)).depositCap.toNumber()).to.equal(1_000 * USDC);

    // A mint nobody registered has no asset account.
    const other = await createMint(conn, admin, admin.publicKey, null, 6);
    await getOrCreateAssociatedTokenAccount(conn, admin, other, alice.publicKey);
    await expectError(deposit(alice, other, USDC, alice.publicKey), "AccountNotInitialized");
  });

  it("bridges SOL as wrapped SOL", async () => {
    await registerAsset(admin, NATIVE_MINT, 10 * LAMPORTS_PER_SOL);
    const before = await conn.getBalance(alice.publicKey);
    const { index } = await deposit(alice, NATIVE_MINT, LAMPORTS_PER_SOL, alice.publicKey);
    expect(await tokenAmount(bridgeVaultPda(bridge, NATIVE_MINT, program.programId))).to.equal(LAMPORTS_PER_SOL);
    expect(before - (await conn.getBalance(alice.publicKey))).to.be.greaterThan(LAMPORTS_PER_SOL);
    const d = await program.account.deposit.fetch(depositPda(bridge, index, program.programId));
    expect(d.mint.toBase58()).to.equal(NATIVE_MINT.toBase58());
    expect(d.decimals).to.equal(9);
  });

  // ---- the rollup side, run here (same program): relay, then withdraw ----

  const relay = (signer: Keypair, d: Awaited<ReturnType<typeof program.account.deposit.fetch>>) => {
    const wrappedMint = wrappedMintPda(rollupBridge, d.mint, program.programId);
    return program.methods
      .rollupRelayDeposit({
        index: d.index,
        depositor: d.depositor,
        recipient: d.recipient,
        mint: d.mint,
        amount: d.amount,
        decimals: d.decimals,
        chain: d.chain,
      })
      .accountsPartial({
        relayer: signer.publicKey,
        rollupBridge,
        wrappedMint,
        recipient: d.recipient,
        recipientToken: getAssociatedTokenAddressSync(wrappedMint, d.recipient, true),
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([signer])
      .rpc();
  };

  const rollupInitialize = (signer: Keypair) =>
    program.methods
      .rollupInitialize(new BN(CHAIN_ID), relayer.publicKey)
      .accountsPartial({
        admin: signer.publicKey,
        rollupBridge,
        program: program.programId,
        programData: programData(program.programId),
        systemProgram: SystemProgram.programId,
      })
      .signers(signer === admin ? [] : [signer])
      .rpc();

  const withdraw = async (amount: number, recipient: PublicKey) => {
    const { instruction, withdrawal, index } = await rollupWithdrawInstruction(program, {
      chainId: CHAIN_ID,
      mint: usdc,
      amount,
      sender: alice.publicKey,
      recipient,
    });
    await send([instruction], [alice]);
    const w = await program.account.withdrawal.fetch(withdrawal);
    const record: WithdrawalRecord = { index: w.index, sender: w.sender, recipient: w.recipient, mint: w.mint, amount: w.amount, slot: w.slot, bump: w.bump };
    const info = (await conn.getAccountInfo(withdrawal))!;
    expect(index).to.equal(BigInt(w.index.toString()));
    return { withdrawal, record, lamports: info.lamports, data: info.data };
  };

  let first: Awaited<ReturnType<typeof withdraw>>;
  it("runs the rollup side: initialize, relay deposits in order, withdraw", async () => {
    await expectError(rollupInitialize(stranger), "NotUpgradeAuthority");
    await rollupInitialize(admin);

    const d0 = await program.account.deposit.fetch(depositPda(bridge, 0, program.programId));
    const d1 = await program.account.deposit.fetch(depositPda(bridge, 1, program.programId));
    await expectError(relay(stranger, d0), "NotRelayer");
    await expectError(relay(relayer, d1), "DepositOutOfOrder");
    await expectError(relay(relayer, { ...d0, amount: new BN(1) }), "DepositChainMismatch");
    await relay(relayer, d0);
    await relay(relayer, d1);
    await expectError(relay(relayer, d0), "DepositOutOfOrder");

    const wrapped = wrappedMintPda(rollupBridge, usdc, program.programId);
    const aliceWrapped = getAssociatedTokenAddressSync(wrapped, alice.publicKey, true);
    expect(await tokenAmount(aliceWrapped)).to.equal(150 * USDC);
    const rb = await program.account.rollupBridge.fetch(rollupBridge);
    const b = await program.account.bridge.fetch(bridge);
    expect(rb.nextDeposit.toNumber()).to.equal(2);
    expect(Buffer.from(rb.depositChain).equals(Buffer.from(d1.chain))).to.equal(true, "the rollup's chain after 2 deposits");
    expect(b.depositCount.toNumber()).to.be.greaterThan(2, "the SOL deposit is still waiting; that's fine");

    const w = (first = await withdraw(60 * USDC, bob.publicKey));
    expect(w.data.equals(encodeWithdrawalAccount(w.record)), "SDK encodes the record as the program writes it").to.equal(true);
    expect(w.record.recipient.toBase58()).to.equal(bob.publicKey.toBase58());
    expect(await tokenAmount(aliceWrapped)).to.equal(90 * USDC);
    expect(withdrawalPda(CHAIN_ID, 0, program.programId)[1]).to.equal(w.record.bump);
  });

  // ---- Solana side: pay withdrawals proven against settled roots ----

  /** A state root with `leaf` at `index` among random accounts, and its proof. */
  const treeWith = (leaf: Buffer, index: number, count: number) => {
    const leaves = Array.from({ length: count }, (_, i) => (i === index ? leaf : randomBytes(32)));
    return { root: merkleRoot(leaves), proof: merkleProof(leaves, index), leafIndex: index, leafCount: count };
  };
  const bobUsdc = () => getAssociatedTokenAddressSync(usdc, bob.publicKey);
  const finalize = async (payer: Keypair, record: WithdrawalRecord, args: ReturnType<typeof finalizeWithdrawalArgs>, recipientToken?: PublicKey) =>
    send(
      [
        createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, bobUsdc(), bob.publicKey, usdc),
        await finalizeWithdrawalInstruction(program, { chainId: CHAIN_ID, payer: payer.publicKey, withdrawal: record, args, recipientToken, settlementProgramId: settlement.programId }),
      ],
      [payer]
    );

  it("pays a withdrawal proven against a settled state root, exactly once, to its recipient", async () => {
    const leaf = accountLeaf(first.withdrawal, first.lamports, program.programId, false, first.data);
    const tree = treeWith(leaf, 11, 37);
    expect(verifyMerkleProof(leaf, tree.leafIndex, tree.leafCount, tree.proof, tree.root)).to.equal(true);
    await postCheckpoint(10, tree.root);
    const args = finalizeWithdrawalArgs(CHAIN_ID, first.record, { slot: 10, stateRoot: tree.root, ...tree, lamports: first.lamports });

    // Inside the challenge window, settlement refuses the root.
    await setChallengePeriod(3_600);
    expect(settledCheckpoints(await settlement.account.rollupState.fetch(rollup), Math.floor(Date.now() / 1000))).to.have.length(0);
    await expectFailure(finalize(stranger, first.record, args), "ChallengeWindowOpen");
    await setChallengePeriod(0);
    const settled = settledCheckpoints(await settlement.account.rollupState.fetch(rollup), Math.floor(Date.now() / 1000) + 5);
    expect(settled.map((c) => c.slot)).to.deep.equal([10]);

    // Anyone may finalize (a stranger pays the fees); bob is paid.
    const vaultBefore = await tokenAmount(bridgeVaultPda(bridge, usdc, program.programId));
    const sig = await finalize(stranger, first.record, args);
    expect(await tokenAmount(bobUsdc())).to.equal(60 * USDC);
    expect(vaultBefore - (await tokenAmount(bridgeVaultPda(bridge, usdc, program.programId)))).to.equal(60 * USDC);
    const claim = await program.account.claim.fetch(claimPda(bridge, withdrawalHash(CHAIN_ID, first.record), program.programId));
    expect(claim.amount.toNumber()).to.equal(60 * USDC);
    expect(claim.checkpointSlot.toNumber()).to.equal(10);
    expect((await program.account.bridge.fetch(bridge)).withdrawalCount.toNumber()).to.equal(1);
    const [ev] = (await eventsOf(provider, program, sig)).filter((e) => e.name.toLowerCase() === "withdrawalfinalized");
    expect((ev.data as any).recipient.toBase58()).to.equal(bob.publicKey.toBase58());

    // The same withdrawal can't be paid twice, even against a newer root.
    await expectFailure(finalize(stranger, first.record, args), "already in use");
    const again = treeWith(leaf, 3, 9);
    await postCheckpoint(15, again.root);
    await expectFailure(
      finalize(stranger, first.record, finalizeWithdrawalArgs(CHAIN_ID, first.record, { slot: 15, stateRoot: again.root, ...again, lamports: first.lamports })),
      "already in use"
    );
  });

  it("refuses tampered withdrawals, other recipients, unknown or invalidated roots, and a paused bridge", async () => {
    const w = await withdraw(10 * USDC, bob.publicKey);
    const leaf = accountLeaf(w.withdrawal, w.lamports, program.programId, false, w.data);
    const tree = treeWith(leaf, 0, 5);
    await postCheckpoint(20, tree.root);
    const good = finalizeWithdrawalArgs(CHAIN_ID, w.record, { slot: 20, stateRoot: tree.root, ...tree, lamports: w.lamports });

    // More than was burned: the rebuilt record isn't the one in the tree.
    const inflated = { ...w.record, amount: 11 * USDC };
    await expectError(finalize(stranger, inflated, finalizeWithdrawalArgs(CHAIN_ID, inflated, { slot: 20, stateRoot: tree.root, ...tree, lamports: w.lamports })), "InvalidProof");
    // A claim marker that isn't this withdrawal's.
    await expectError(finalize(stranger, w.record, { ...good, withdrawalHash: Array.from(randomBytes(32)) }), "WrongWithdrawalHash");
    // Paid to someone else's token account.
    const strangerUsdc = (await getOrCreateAssociatedTokenAccount(conn, admin, usdc, stranger.publicKey)).address;
    await expectError(finalize(stranger, w.record, good, strangerUsdc), "WrongWithdrawalHash");
    const redirected = { ...w.record, recipient: stranger.publicKey };
    await expectError(
      finalize(stranger, redirected, finalizeWithdrawalArgs(CHAIN_ID, redirected, { slot: 20, stateRoot: tree.root, ...tree, lamports: w.lamports }), strangerUsdc),
      "InvalidProof"
    );
    // A root settlement never recorded.
    const unposted = treeWith(leaf, 1, 4);
    await expectFailure(finalize(stranger, w.record, finalizeWithdrawalArgs(CHAIN_ID, w.record, { slot: 20, stateRoot: unposted.root, ...unposted, lamports: w.lamports })), "UnknownCheckpoint");
    // Another rollup's settlement state.
    const otherRollup = rollupStatePda(OTHER_CHAIN_ID, settlement.programId);
    await settlement.methods
      .initialize(new BN(OTHER_CHAIN_ID), sequencer.publicKey, Array.from(genesis.blockhash), Array.from(tree.root))
      .accountsPartial({ admin: admin.publicKey, rollup: otherRollup, program: settlement.programId, programData: programData(settlement.programId), systemProgram: SystemProgram.programId })
      .rpc();
    const ix = await finalizeWithdrawalInstruction(program, { chainId: CHAIN_ID, payer: stranger.publicKey, withdrawal: w.record, args: good, settlementProgramId: settlement.programId });
    ix.keys.find((k) => k.pubkey.equals(rollup))!.pubkey = otherRollup;
    await expectError(send([createAssociatedTokenAccountIdempotentInstruction(stranger.publicKey, bobUsdc(), bob.publicKey, usdc), ix], [stranger]), "WrongRollup");
    // Paused.
    await setPaused(true);
    await expectError(finalize(stranger, w.record, good), "Paused");
    await setPaused(false);
    // Invalidated by the admin: refused. Settlement goes back to the checkpoint before it,
    // and a later checkpoint with the same record works.
    const settlementAdmin = { admin: admin.publicKey, rollup };
    await settlement.methods.invalidateCheckpoint(new BN(20)).accountsPartial(settlementAdmin).rpc();
    await expectFailure(finalize(stranger, w.record, good), "UnknownCheckpoint");
    await settlement.methods.setPaused(true).accountsPartial(settlementAdmin).rpc();
    await settlement.methods.rewind(new BN(15)).accountsPartial(settlementAdmin).rpc();
    await settlement.methods.setPaused(false).accountsPartial(settlementAdmin).rpc();
    prevBlockhash = h("block-15");
    const later = treeWith(leaf, 6, 8);
    await postCheckpoint(30, later.root);
    const before = await tokenAmount(bobUsdc());
    await finalize(stranger, w.record, finalizeWithdrawalArgs(CHAIN_ID, w.record, { slot: 30, stateRoot: later.root, ...later, lamports: w.lamports }));
    expect((await tokenAmount(bobUsdc())) - before).to.equal(10 * USDC);
  });

  it("fits an 18-level proof (a 262,144-account rollup) in one transaction", async () => {
    const w = await withdraw(USDC, bob.publicKey);
    const leaf = accountLeaf(w.withdrawal, w.lamports, program.programId, false, w.data);
    // A full tree of 2^depth leaves: fold the leaf with random siblings.
    const pathTo = (depth: number) => {
      const proof = Array.from({ length: depth }, () => randomBytes(32));
      const leafIndex = 0b101101011010110101 & ((1 << depth) - 1);
      let node = leaf;
      proof.forEach((s, level) => (node = (leafIndex >> level) & 1 ? hashNode(s, node) : hashNode(node, s)));
      return { root: node, proof, leafIndex, leafCount: 2 ** depth };
    };
    const sizeOf = async (depth: number) => {
      const p = pathTo(depth);
      const ix = await finalizeWithdrawalInstruction(program, {
        chainId: CHAIN_ID,
        payer: stranger.publicKey,
        withdrawal: w.record,
        args: finalizeWithdrawalArgs(CHAIN_ID, w.record, { slot: 40, stateRoot: p.root, ...p, lamports: w.lamports }),
        settlementProgramId: settlement.programId,
      });
      const tx = new Transaction().add(ix);
      tx.feePayer = stranger.publicKey;
      tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
      try {
        return tx.serializeMessage().length + 1 + 64;
      } catch {
        return Infinity;
      }
    };
    let maxDepth = 0;
    for (let d = 16; d <= 24; d++) if ((await sizeOf(d)) <= 1232) maxDepth = d;
    console.log(`      finalize_withdrawal fits proofs up to ${maxDepth} levels (${(2 ** maxDepth).toLocaleString()} rollup accounts)`);
    expect(maxDepth).to.be.at.least(18);

    const p = pathTo(18);
    await postCheckpoint(40, p.root);
    const tx = new Transaction().add(
      await finalizeWithdrawalInstruction(program, {
        chainId: CHAIN_ID,
        payer: stranger.publicKey,
        withdrawal: w.record,
        args: finalizeWithdrawalArgs(CHAIN_ID, w.record, { slot: 40, stateRoot: p.root, ...p, lamports: w.lamports }),
        settlementProgramId: settlement.programId,
      })
    );
    tx.feePayer = stranger.publicKey;
    const before = await tokenAmount(bobUsdc());
    const sig = await send(tx.instructions, [stranger]);
    expect((await tokenAmount(bobUsdc())) - before).to.equal(USDC);
    const meta = (await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))!.meta!;
    console.log(`      18-level finalize: ${meta.computeUnitsConsumed?.toLocaleString()} compute units`);
  });
});
