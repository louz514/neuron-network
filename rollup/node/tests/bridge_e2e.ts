/**
 * The bridge end to end: solana-test-validator with neuron_settlement and
 * neuron_bridge, and a real neuron-node (bridge program at genesis, settlement
 * poster, deposit relayer).
 *
 *   deposit USDC on Solana → relayer mints it on the rollup → withdraw on the
 *   rollup → checkpoint settles → finalize on Solana with the node's account proof
 *
 * then a node restart (replay rebuilds the proof snapshots, the relayer resyncs) and
 * a second round trip. Every key is generated here.
 *
 *   npm run rollup:bridge-e2e   (needs `anchor build` and Solana CLI 3.0.13)
 */
import * as anchor from "@coral-xyz/anchor";
import { BN } from "@coral-xyz/anchor";
import { createMint, getAccount, getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount, mintTo, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { expect } from "chai";
import { ChildProcess, execFileSync, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import {
  bridgeAssetPda,
  bridgePda,
  bridgeProgram,
  bridgeVaultPda,
  depositInstructions,
  finalizeWithdrawalInstructions,
  getAccountProof,
  getProofSnapshots,
  rollupBridgePda,
  rollupStatePda,
  rollupWithdrawInstruction,
  settlementProgram,
  withdrawalPda,
  wrappedMintPda,
} from "../../../sdk/src";

const REPO = path.resolve(__dirname, "../../..");
const DIR = path.join(REPO, "rollup/target/bridge-e2e");
const SOLANA_BIN = process.env.SOLANA_BIN ?? path.join(process.env.HOME!, ".local/share/solana/install/active_release/bin");
const NODE_BIN = path.join(REPO, "rollup/target/debug/neuron-node");
const VALIDATOR_PORT = 18_899;
const ROLLUP_PORT = 18_999;
const CHAIN_ID = 42;
const USDC = 1_000_000;
const CHALLENGE_SECONDS = 2;
const SOLANA_URL = `http://127.0.0.1:${VALIDATOR_PORT}`;
const ROLLUP_URL = `http://127.0.0.1:${ROLLUP_PORT}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(what: string, timeoutMs: number, f: () => Promise<T | undefined | null | false>): Promise<T> {
  const start = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await f();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}${last ? `: ${last}` : ""}`);
    await sleep(250);
  }
}
const writeKey = (name: string, kp: Keypair) => {
  const p = path.join(DIR, `${name}.json`);
  fs.writeFileSync(p, JSON.stringify(Array.from(kp.secretKey)));
  return p;
};
const provider = (connection: Connection, kp: Keypair) =>
  new anchor.AnchorProvider(connection, new anchor.Wallet(kp), { commitment: "confirmed", preflightCommitment: "confirmed" });

async function send(connection: Connection, ixs: TransactionInstruction[], signers: Keypair[]) {
  const tx = new Transaction().add(...ixs);
  const latest = await connection.getLatestBlockhash("confirmed");
  tx.feePayer = signers[0].publicKey;
  tx.recentBlockhash = latest.blockhash;
  tx.sign(...signers);
  const signature = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
  await connection.confirmTransaction({ signature, ...latest }, "confirmed");
  return signature;
}

describe("bridge end to end (validator + neuron-node)", function () {
  this.timeout(600_000);
  const procs: ChildProcess[] = [];
  const admin = Keypair.generate(); // upgrade authority of both programs, on both chains
  const sequencer = Keypair.generate();
  const relayer = Keypair.generate();
  const faucet = Keypair.generate();
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  const solana = new Connection(SOLANA_URL, "confirmed");
  const rollupConn = new Connection(ROLLUP_URL, "confirmed");
  const bridge = bridgeProgram(provider(solana, admin));
  const settlement = settlementProgram(provider(solana, admin));
  const rollupBridge = bridgeProgram(provider(rollupConn, admin));
  let usdc: PublicKey;
  let config: string;
  let node: ChildProcess | undefined;

  const startNode = (log: string) => {
    const out = fs.openSync(path.join(DIR, log), "w");
    node = spawn(NODE_BIN, ["--config", config], { stdio: ["ignore", out, out], env: { ...process.env, RUST_LOG: "info" } });
    procs.push(node);
  };
  const stopNode = async () => {
    node?.kill("SIGINT");
    await new Promise((r) => node?.once("exit", r));
    node = undefined;
  };
  const wrappedBalance = async (owner: PublicKey) => {
    const mint = wrappedMintPda(rollupBridgePda(CHAIN_ID), usdc);
    const info = await rollupConn.getAccountInfo(getAssociatedTokenAddressSync(mint, owner, true));
    return info ? Number(info.data.readBigUInt64LE(64)) : 0;
  };
  const solanaUsdc = async (owner: PublicKey) => {
    try {
      return Number((await getAccount(solana, getAssociatedTokenAddressSync(usdc, owner))).amount);
    } catch {
      return 0;
    }
  };
  /** Withdraw on the rollup, then wait until Solana pays it. */
  const roundTrip = async (amount: number) => {
    const { instruction, index } = await rollupWithdrawInstruction(rollupBridge, {
      chainId: CHAIN_ID,
      mint: usdc,
      amount,
      sender: alice.publicKey,
      recipient: bob.publicKey,
    });
    await send(rollupConn, [instruction], [alice]);
    const started = Date.now();
    const built = await waitFor("a settled checkpoint with the withdrawal", 90_000, () =>
      finalizeWithdrawalInstructions({
        bridge,
        settlement,
        rollup: rollupBridge,
        rollupRpcUrl: ROLLUP_URL,
        chainId: CHAIN_ID,
        index,
        payer: bob.publicKey,
      })
    );
    const before = await solanaUsdc(bob.publicKey);
    await send(solana, built.instructions, [bob]);
    expect((await solanaUsdc(bob.publicKey)) - before).to.equal(amount);
    console.log(`      withdrawal ${index}: paid on Solana ${((Date.now() - started) / 1000).toFixed(1)}s after the rollup burn (checkpoint slot ${built.checkpointSlot})`);
    return { index, built };
  };

  before(async () => {
    for (const bin of [path.join(SOLANA_BIN, "solana-test-validator"), NODE_BIN]) {
      if (!fs.existsSync(bin)) throw new Error(`${bin} missing (cargo build -p neuron-node; Solana CLI; or set SOLANA_BIN)`);
    }
    for (const so of ["neuron_settlement", "neuron_bridge"]) {
      if (!fs.existsSync(path.join(REPO, `target/deploy/${so}.so`))) throw new Error(`target/deploy/${so}.so missing: run anchor build`);
    }
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });

    const out = fs.openSync(path.join(DIR, "validator.log"), "w");
    procs.push(
      spawn(
        path.join(SOLANA_BIN, "solana-test-validator"),
        [
          "--reset", "--quiet", "--ledger", path.join(DIR, "ledger"),
          "--rpc-port", String(VALIDATOR_PORT), "--faucet-port", "19900", "--gossip-port", "18001", "--dynamic-port-range", "18010-18060",
          "--mint", admin.publicKey.toBase58(),
          "--upgradeable-program", settlement.programId.toBase58(), path.join(REPO, "target/deploy/neuron_settlement.so"), admin.publicKey.toBase58(),
          "--upgradeable-program", bridge.programId.toBase58(), path.join(REPO, "target/deploy/neuron_bridge.so"), admin.publicKey.toBase58(),
        ],
        { stdio: ["ignore", out, out] }
      )
    );
    await waitFor("validator", 90_000, () => solana.getLatestBlockhash().then(() => true));
    for (const kp of [sequencer, alice, bob]) {
      await send(solana, [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: kp.publicKey, lamports: 10 * LAMPORTS_PER_SOL })], [admin]);
    }
    usdc = await createMint(solana, admin, admin.publicKey, null, 6);
    const aliceUsdc = await getOrCreateAssociatedTokenAccount(solana, admin, usdc, alice.publicKey);
    await mintTo(solana, admin, usdc, aliceUsdc.address, admin, 1_000 * USDC);

    // The rollup: bridge program at genesis (upgrade authority = admin), settlement, relayer.
    const key = (name: string, kp: Keypair) => writeKey(name, kp);
    config = path.join(DIR, "rollup.toml");
    fs.writeFileSync(
      config,
      `data_dir = "data"
rpc_addr = "127.0.0.1:${ROLLUP_PORT}"
block_time_ms = 100
empty_block_ms = 200

[genesis]
faucet_keypair = "${key("faucet", faucet)}"
accounts = [
  { keypair = "${path.join(DIR, "faucet.json")}", lamports = 1_000_000_000_000 },
  { keypair = "${key("relayer", relayer)}", lamports = 10_000_000_000 },
  { keypair = "${key("admin", admin)}", lamports = 10_000_000_000 },
  { keypair = "${key("alice", alice)}", lamports = 10_000_000_000 },
]

[[genesis.programs]]
program_id = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
path = "${path.join(REPO, "rollup/fixtures/spl_token.so")}"

[[genesis.programs]]
program_id = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
path = "${path.join(REPO, "rollup/fixtures/spl_associated_token_account.so")}"

[[genesis.programs]]
program_id = "${bridge.programId.toBase58()}"
path = "${path.join(REPO, "target/deploy/neuron_bridge.so")}"
upgrade_authority = "${admin.publicKey.toBase58()}"

[settlement]
solana_rpc_url = "${SOLANA_URL}"
chain_id = ${CHAIN_ID}
sequencer_keypair = "${key("sequencer", sequencer)}"
every_blocks = 5

[bridge]
relayer_keypair = "${path.join(DIR, "relayer.json")}"
poll_ms = 500
`
    );
    const init = execFileSync(NODE_BIN, ["init-settlement", "--config", config, "--admin", path.join(DIR, "admin.json")]).toString();
    expect(init).to.include("initialized rollup");
    await settlement.methods
      .setChallengePeriod(new BN(CHALLENGE_SECONDS))
      .accountsPartial({ admin: admin.publicKey, rollup: rollupStatePda(CHAIN_ID) })
      .rpc();

    // The Solana bridge, pinned to that settlement state, accepting USDC.
    const programData = PublicKey.findProgramAddressSync([bridge.programId.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];
    await bridge.methods
      .initialize(new BN(CHAIN_ID))
      .accountsPartial({ admin: admin.publicKey, bridge: bridgePda(CHAIN_ID), rollup: rollupStatePda(CHAIN_ID), program: bridge.programId, programData, systemProgram: SystemProgram.programId })
      .rpc();
    const b = bridgePda(CHAIN_ID);
    await bridge.methods
      .registerAsset(new BN(10_000 * USDC))
      .accountsPartial({ admin: admin.publicKey, bridge: b, mint: usdc, asset: bridgeAssetPda(b, usdc), vault: bridgeVaultPda(b, usdc), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
      .rpc();

    startNode("node-1.log");
    await waitFor("rollup node", 60_000, () => rollupConn.getSlot().then((s) => s > 1));
    // Only the genesis upgrade authority can set up the rollup half.
    const rollupProgramData = PublicKey.findProgramAddressSync([bridge.programId.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];
    const ix = await rollupBridge.methods
      .rollupInitialize(new BN(CHAIN_ID), relayer.publicKey)
      .accountsPartial({ admin: admin.publicKey, rollupBridge: rollupBridgePda(CHAIN_ID), program: bridge.programId, programData: rollupProgramData, systemProgram: SystemProgram.programId })
      .instruction();
    await send(rollupConn, [ix], [admin]);
  });

  after(async () => {
    for (const p of procs) p.kill("SIGKILL");
  });

  it("deposits on Solana arrive on the rollup, in order and with the same deposit chain", async () => {
    for (const amount of [100 * USDC, 25 * USDC]) {
      const { instructions } = await depositInstructions(bridge, { chainId: CHAIN_ID, mint: usdc, amount, depositor: alice.publicKey, recipient: alice.publicKey });
      await send(solana, instructions, [alice]);
    }
    const started = Date.now();
    await waitFor("the relayer to mint 125 USDC on the rollup", 90_000, async () => (await wrappedBalance(alice.publicKey)) === 125 * USDC);
    console.log(`      2 deposits minted on the rollup ${((Date.now() - started) / 1000).toFixed(1)}s after landing on Solana (relayer reads finalized)`);
    const l1 = await bridge.account.bridge.fetch(bridgePda(CHAIN_ID));
    const l2 = await rollupBridge.account.rollupBridge.fetch(rollupBridgePda(CHAIN_ID));
    expect(l2.nextDeposit.toNumber()).to.equal(2);
    expect(Buffer.from(l2.depositChain).equals(Buffer.from(l1.depositChain))).to.equal(true, "both chains committed to the same deposits");
  });

  it("a rollup withdrawal is paid on Solana from the node's proof against a settled checkpoint", async () => {
    const { index, built } = await roundTrip(40 * USDC);
    expect(await wrappedBalance(alice.publicKey)).to.equal(85 * USDC);
    const vault = Number((await getAccount(solana, bridgeVaultPda(bridgePda(CHAIN_ID), usdc))).amount);
    expect(vault).to.equal(85 * USDC, "the vault backs exactly what's left on the rollup");
    // Paying it again fails: the claim marker exists.
    let failed = false;
    try {
      await send(solana, built.instructions, [bob]);
    } catch (e) {
      failed = String(e).includes("already in use");
    }
    expect(failed, "a second finalize is refused").to.equal(true);
    expect(index).to.equal(0n);
  });

  it("after a restart, replay rebuilds the proof snapshots and the bridge keeps working", async () => {
    await stopNode();
    startNode("node-2.log");
    await waitFor("rollup node after restart", 60_000, () => rollupConn.getSlot().then((s) => s > 0));
    const snapshots = await waitFor("proof snapshots", 30_000, async () => {
      const s = await getProofSnapshots(ROLLUP_URL);
      return s.length > 0 && s;
    });
    // The first withdrawal is still provable at the newest snapshot.
    const proof = await getAccountProof(ROLLUP_URL, withdrawalPda(CHAIN_ID, 0)[0]);
    expect(proof.slot).to.equal(snapshots[snapshots.length - 1].slot);
    const log = fs.readFileSync(path.join(DIR, "node-2.log"), "utf8");
    expect(log).to.include("replayed");
    expect(log).to.include("settlement: synced");

    const { instructions } = await depositInstructions(bridge, { chainId: CHAIN_ID, mint: usdc, amount: 5 * USDC, depositor: alice.publicKey, recipient: alice.publicKey });
    await send(solana, instructions, [alice]);
    await waitFor("the third deposit", 90_000, async () => (await wrappedBalance(alice.publicKey)) === 90 * USDC);
    await roundTrip(30 * USDC);
    expect(await solanaUsdc(bob.publicKey)).to.equal(70 * USDC);
    expect(await solanaUsdc(alice.publicKey)).to.equal(870 * USDC);
  });
});
