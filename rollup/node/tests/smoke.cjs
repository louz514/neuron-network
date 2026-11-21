// Smoke test: unchanged @solana/web3.js 1.x, @solana/spl-token and Anchor clients
// (the repo's own node_modules) against a running neuron-node.
//
//   npm run rollup:smoke        (builds neuron-node first)
//
// Starts neuron-node with a genesis of SPL Token + ATA (+ neuron_allowance when
// target/deploy has it), a funded wallet and a faucet, runs the checks, then stops
// the node and replays its data dir.

const { spawn, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");
const assert = require("assert/strict");

const web3 = require("@solana/web3.js");
const spl = require("@solana/spl-token");
const anchor = require("@coral-xyz/anchor");
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL } = web3;

const ROLLUP = path.resolve(__dirname, "../..");
const REPO = path.resolve(ROLLUP, "..");
const BIN = process.env.NEURON_NODE_BIN || path.join(ROLLUP, "target/debug/neuron-node");
const WORK = path.join(ROLLUP, "target/smoke");
const ALLOWANCE_SO = path.join(REPO, "target/deploy/neuron_allowance.so");
const ALLOWANCE_IDL = path.join(REPO, "target/idl/neuron_allowance.json");
const ALLOWANCE_ID = "2ijbmFkxMRdwUYygdGfRwWW82zn3jjVbmZPHHsQbgKuh";
// Anchor's emit_cpi! tag: the first 8 bytes of a self-CPI carrying an event.
const EVENT_IX_TAG = Buffer.from("e445a52e51cb9a1d", "hex");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (s) => Array.from(crypto.createHash("sha256").update(s).digest());

function writeKeypair(file, kp) {
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)));
  return file;
}

/** A free port P with P + 1 free too (RPC + websocket). */
async function freePortPair() {
  const listen = (port) =>
    new Promise((resolve) => {
      const s = net.createServer();
      s.once("error", () => resolve(null));
      s.listen(port, "127.0.0.1", () => resolve(s));
    });
  for (let i = 0; i < 50; i++) {
    const a = await listen(0);
    const port = a.address().port;
    const b = await listen(port + 1);
    a.close();
    if (b) {
      b.close();
      return port;
    }
  }
  throw new Error("no free port pair");
}

let passed = 0;
async function check(name, fn) {
  const t = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    console.log(`  FAIL ${name}`);
    throw e;
  }
}

async function main() {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found: cargo build --manifest-path rollup/Cargo.toml -p neuron-node`);
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });

  const wallet = Keypair.generate();
  const faucet = Keypair.generate();
  const port = await freePortPair();
  const withAnchor = fs.existsSync(ALLOWANCE_SO) && fs.existsSync(ALLOWANCE_IDL);
  const programs = [
    { program_id: spl.TOKEN_PROGRAM_ID.toBase58(), path: path.join(ROLLUP, "fixtures/spl_token.so") },
    { program_id: spl.ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), path: path.join(ROLLUP, "fixtures/spl_associated_token_account.so") },
  ];
  if (withAnchor) programs.push({ program_id: ALLOWANCE_ID, path: ALLOWANCE_SO });
  const config = {
    data_dir: path.join(WORK, "data"),
    rpc_addr: `127.0.0.1:${port}`,
    block_time_ms: 400,
    genesis: {
      accounts: [
        { keypair: writeKeypair(path.join(WORK, "wallet.json"), wallet), lamports: 100 * LAMPORTS_PER_SOL },
        { keypair: writeKeypair(path.join(WORK, "faucet.json"), faucet), lamports: 1_000_000 * LAMPORTS_PER_SOL },
      ],
      programs,
      faucet_keypair: path.join(WORK, "faucet.json"),
    },
  };
  const configPath = path.join(WORK, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  const log = fs.openSync(path.join(WORK, "node.log"), "w");
  const node = spawn(BIN, ["--config", configPath], { stdio: ["ignore", log, log], env: { ...process.env, RUST_LOG: "info" } });
  let exited = false;
  node.on("exit", () => (exited = true));
  const stop = () => {
    if (!exited) node.kill("SIGINT");
  };
  process.on("exit", stop);

  const url = `http://127.0.0.1:${port}`;
  const connection = new Connection(url, "confirmed");
  for (let i = 0; ; i++) {
    if (exited) throw new Error(`neuron-node exited; see ${path.join(WORK, "node.log")}`);
    try {
      if ((await connection.getSlot()) >= 1) break;
    } catch (_) {}
    if (i > 100) throw new Error("neuron-node did not start");
    await sleep(100);
  }
  console.log(`neuron-node at ${url} (ws ${port + 1}), web3.js ${require("@solana/web3.js/package.json").version}`);

  const newcomer = Keypair.generate();
  const sol = (n) => Math.round(n * LAMPORTS_PER_SOL);

  await check("chain info", async () => {
    const version = await connection.getVersion();
    assert.equal(version["solana-core"], "3.0.13");
    assert.ok((await connection.getGenesisHash()).length > 30);
    const slot = await connection.getSlot("finalized");
    assert.ok((await connection.getBlockHeight()) >= slot);
    const epoch = await connection.getEpochInfo();
    assert.equal(epoch.epoch, 0);
    const { context, value } = await connection.getLatestBlockhashAndContext();
    assert.equal(value.lastValidBlockHeight, context.slot + 150);
    assert.equal((await connection.isBlockhashValid(value.blockhash)).value, true);
    assert.equal(await connection.getMinimumBalanceForRentExemption(165), 2_039_280);
    assert.deepEqual(await connection.getRecentPrioritizationFees(), []);
    const message = new Transaction({ feePayer: wallet.publicKey, recentBlockhash: value.blockhash })
      .add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: newcomer.publicKey, lamports: 1 }))
      .compileMessage();
    assert.equal((await connection.getFeeForMessage(message)).value, 5000);
    assert.equal(await connection.getBalance(wallet.publicKey), sol(100));
  });

  await check("requestAirdrop + confirmTransaction (blockheight strategy and legacy)", async () => {
    const sig = await connection.requestAirdrop(newcomer.publicKey, sol(2));
    const latest = await connection.getLatestBlockhash();
    const res = await connection.confirmTransaction({ signature: sig, ...latest }, "confirmed");
    assert.equal(res.value.err, null);
    assert.equal(await connection.getBalance(newcomer.publicKey), sol(2));
    const sig2 = await connection.requestAirdrop(newcomer.publicKey, sol(1));
    const res2 = await connection.confirmTransaction(sig2); // deprecated string form
    assert.equal(res2.value.err, null);
    assert.equal(await connection.getBalance(newcomer.publicKey), sol(3));
    const status = await connection.getSignatureStatus(sig);
    assert.equal(status.value.confirmationStatus, "finalized");
  });

  await check("sendAndConfirmTransaction (SOL transfer)", async () => {
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: newcomer.publicKey, lamports: sol(0.5) })
    );
    const sig = await web3.sendAndConfirmTransaction(connection, tx, [wallet]);
    assert.equal(await connection.getBalance(newcomer.publicKey), sol(3.5));
    assert.equal(await connection.getBalance(wallet.publicKey), sol(99.5) - 5000);
    const parsed = await connection.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0 });
    assert.equal(parsed.transaction.message.accountKeys[0].pubkey.toBase58(), wallet.publicKey.toBase58());
    assert.equal(parsed.meta.fee, 5000);
  });

  let mint, newcomerAta, mintToSig;
  await check("createMint / getOrCreateAssociatedTokenAccount / mintTo / getAccount", async () => {
    mint = await spl.createMint(connection, wallet, wallet.publicKey, null, 6);
    const info = await spl.getMint(connection, mint);
    assert.equal(info.decimals, 6);
    newcomerAta = (await spl.getOrCreateAssociatedTokenAccount(connection, wallet, mint, newcomer.publicKey)).address;
    mintToSig = await spl.mintTo(connection, wallet, mint, newcomerAta, wallet, 5_000_000n);
    const account = await spl.getAccount(connection, newcomerAta);
    assert.equal(account.amount, 5_000_000n);
    assert.equal(account.owner.toBase58(), newcomer.publicKey.toBase58());
    const balance = await connection.getTokenAccountBalance(newcomerAta);
    assert.equal(balance.value.uiAmountString, "5");
    assert.equal((await spl.getMint(connection, mint)).supply, 5_000_000n);
    // Idempotent: the second call finds the existing account.
    const again = await spl.getOrCreateAssociatedTokenAccount(connection, wallet, mint, newcomer.publicKey);
    assert.equal(again.address.toBase58(), newcomerAta.toBase58());
  });

  await check("getTransaction: logMessages, balances, innerInstructions", async () => {
    const tx = await connection.getTransaction(mintToSig, { maxSupportedTransactionVersion: 0 });
    assert.equal(tx.meta.err, null);
    assert.ok(tx.meta.logMessages.includes(`Program ${spl.TOKEN_PROGRAM_ID.toBase58()} invoke [1]`), tx.meta.logMessages);
    assert.ok(tx.meta.logMessages.some((l) => l.endsWith(" success")), tx.meta.logMessages);
    assert.equal(tx.meta.preBalances.length, tx.transaction.message.staticAccountKeys.length);
    assert.ok(tx.blockTime > 1_700_000_000);
    assert.equal(tx.version, "legacy");

    // An ATA creation: the ATA program's CPIs show up as inner instructions.
    const owner2 = Keypair.generate().publicKey;
    const ata2 = spl.getAssociatedTokenAddressSync(mint, owner2);
    const create = new Transaction().add(spl.createAssociatedTokenAccountInstruction(wallet.publicKey, ata2, owner2, mint));
    const sig = await web3.sendAndConfirmTransaction(connection, create, [wallet]);
    const created = await connection.getTransaction(sig, { maxSupportedTransactionVersion: 0 });
    const inner = created.meta.innerInstructions;
    assert.equal(inner.length, 1);
    assert.equal(inner[0].index, 0);
    const keys = created.transaction.message.staticAccountKeys.map((k) => k.toBase58());
    const invoked = inner[0].instructions.map((ix) => keys[ix.programIdIndex]);
    assert.ok(invoked.includes(spl.TOKEN_PROGRAM_ID.toBase58()) && invoked.includes(SystemProgram.programId.toBase58()), invoked);
    const parsed = await connection.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0 });
    assert.ok(parsed.meta.innerInstructions[0].instructions[0].programId instanceof PublicKey);
  });

  await check("failing transaction: preflight error carries logs", async () => {
    const dest = (await spl.getOrCreateAssociatedTokenAccount(connection, wallet, mint, wallet.publicKey)).address;
    let err;
    try {
      await spl.transfer(connection, wallet, newcomerAta, dest, newcomer, 10_000_000n);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof web3.SendTransactionError, `expected SendTransactionError, got ${err}`);
    assert.match(err.message, /Simulation failed/);
    assert.match(err.transactionError.message, /Transaction simulation failed: Error processing Instruction 0: custom program error: 0x1/);
    assert.ok(err.logs.includes("Program log: Error: insufficient funds"), err.logs);
    assert.deepEqual(await err.getLogs(connection), err.logs);
    assert.equal((await spl.getAccount(connection, newcomerAta)).amount, 5_000_000n, "nothing moved");
  });

  await check("simulateTransaction (legacy, with accounts)", async () => {
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: newcomer.publicKey, lamports: sol(1) })
    );
    const { value } = await connection.simulateTransaction(tx, [wallet], [newcomer.publicKey]);
    assert.equal(value.err, null);
    assert.ok(value.unitsConsumed > 0);
    assert.equal(value.accounts[0].lamports, sol(4.5));
    assert.equal(await connection.getBalance(newcomer.publicKey), sol(3.5), "simulation commits nothing");
  });

  await check("getProgramAccounts filters / getParsedAccountInfo / getMultipleAccountsInfo", async () => {
    const accounts = await connection.getProgramAccounts(spl.TOKEN_PROGRAM_ID, {
      filters: [{ dataSize: 165 }, { memcmp: { offset: 32, bytes: newcomer.publicKey.toBase58() } }],
    });
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].pubkey.toBase58(), newcomerAta.toBase58());
    assert.ok(Buffer.isBuffer(accounts[0].account.data));
    const mints = await connection.getProgramAccounts(spl.TOKEN_PROGRAM_ID, { filters: [{ dataSize: 82 }] });
    assert.equal(mints.length, 1);
    const parsed = await connection.getParsedAccountInfo(newcomerAta);
    assert.ok(Buffer.isBuffer(parsed.value.data), "jsonParsed is answered with raw data");
    const many = await connection.getMultipleAccountsInfo([newcomerAta, Keypair.generate().publicKey]);
    assert.equal(many[0].data.length, 165);
    assert.equal(many[1], null);
  });

  await check("onLogs and onSignature subscriptions", async () => {
    const seen = new Promise((resolve) => {
      const id = connection.onLogs(spl.TOKEN_PROGRAM_ID, (logs) => {
        connection.removeOnLogsListener(id);
        resolve(logs);
      });
    });
    await sleep(200);
    const sig = await spl.mintTo(connection, wallet, mint, newcomerAta, wallet, 1n);
    const logs = await Promise.race([seen, sleep(10_000).then(() => null)]);
    assert.ok(logs, "no logsNotification");
    assert.equal(logs.signature, sig);
    assert.equal(logs.err, null);
  });

  if (withAnchor) {
    await check("Anchor: neuron_allowance .rpc(), AnchorError from preflight logs, CPI events", async () => {
      const idl = JSON.parse(fs.readFileSync(ALLOWANCE_IDL, "utf8"));
      const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(wallet), { commitment: "confirmed" });
      const program = new anchor.Program(idl, provider);
      const usd = (n) => new anchor.BN(Math.round(n * 1_000_000));
      const agent = Keypair.generate();
      const agentId = sha256("neuron:rollup-smoke");
      const [allowance] = PublicKey.findProgramAddressSync(
        [Buffer.from("allowance"), wallet.publicKey.toBuffer(), Buffer.from(agentId)],
        program.programId
      );
      const vault = spl.getAssociatedTokenAddressSync(mint, allowance, true);
      const createSig = await program.methods
        .createAllowance(agentId, agent.publicKey, {
          periodLimit: usd(20),
          periodSeconds: new anchor.BN(7 * 24 * 3600),
          approvalThreshold: usd(10),
          restrictPayees: false,
        })
        .accountsPartial({
          owner: wallet.publicKey,
          allowance,
          mint,
          vault,
          tokenProgram: spl.TOKEN_PROGRAM_ID,
          associatedTokenProgram: spl.ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
      await spl.mintTo(connection, wallet, mint, vault, wallet, 50_000_000n);
      const acct = await program.account.allowance.fetch(allowance);
      assert.equal(acct.agent.toBase58(), agent.publicKey.toBase58());

      const spend = (amount) =>
        program.methods
          .spend(usd(amount), sha256("smoke"))
          .accountsPartial({
            agent: agent.publicKey,
            allowance,
            mint,
            vault,
            destination: newcomerAta,
            payeeEntry: null,
            tokenProgram: spl.TOKEN_PROGRAM_ID,
          })
          .signers([agent])
          .rpc();

      // Over the approval threshold: Anchor turns the preflight logs into an AnchorError.
      let err;
      try {
        await spend(12);
      } catch (e) {
        err = e;
      }
      assert.ok(err instanceof anchor.AnchorError, `expected AnchorError, got ${err}`);
      assert.equal(err.error.errorCode.code, "NeedsApproval");
      assert.equal(err.error.errorCode.number, 6002);
      assert.ok(err.logs.length > 0);

      // Within the rules: the Spent event is decoded from meta.innerInstructions (emit_cpi!).
      const sig = await spend(3);
      assert.equal((await spl.getAccount(connection, newcomerAta)).amount, 5_000_001n + 3_000_000n);
      // emit_cpi! events: self-CPIs tagged EVENT_IX_TAG in meta.innerInstructions.
      const cpiEvents = async (signature) => {
        const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        const keys = tx.transaction.message.staticAccountKeys;
        const out = [];
        for (const group of tx.meta.innerInstructions) {
          for (const ix of group.instructions) {
            const data = Buffer.from(anchor.utils.bytes.bs58.decode(ix.data));
            if (keys[ix.programIdIndex].equals(program.programId) && data.subarray(0, 8).equals(EVENT_IX_TAG)) {
              out.push(program.coder.events.decode(data.subarray(8).toString("base64")));
            }
          }
        }
        return out;
      };
      const created = await cpiEvents(createSig);
      assert.deepEqual(created.map((e) => e.name.toLowerCase()), ["allowancecreated"]);
      assert.equal(created[0].data.agent.toBase58(), agent.publicKey.toBase58());
      const spentEvents = await cpiEvents(sig);
      const spent = spentEvents.find((e) => e.name.toLowerCase() === "spent");
      assert.ok(spent, `no Spent CPI event in ${spentEvents.map((e) => e.name)}`);
      assert.equal(spent.data.amount.toString(), usd(3).toString());
    });
  } else {
    console.log("  skip Anchor check: build target/deploy/neuron_allowance.so with `anchor build`");
  }

  await check("explorer: getBlock / getBlocks / getSignaturesForAddress / getParsedTransaction", async () => {
    // Two transfers to a fresh address: its history is exactly these, newest first.
    const fresh = Keypair.generate().publicKey;
    const send = (lamports) =>
      web3.sendAndConfirmTransaction(
        connection,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: fresh, lamports })),
        [wallet]
      );
    const first = await send(sol(0.01));
    const second = await send(sol(0.02));

    const history = await connection.getSignaturesForAddress(fresh);
    assert.deepEqual(history.map((h) => h.signature), [second, first]);
    for (const h of history) {
      assert.equal(h.err, null);
      assert.equal(h.memo, null);
      assert.equal(h.confirmationStatus, "finalized");
      assert.ok(h.blockTime > 1_700_000_000);
    }
    assert.ok(history[0].slot > history[1].slot);
    assert.deepEqual((await connection.getSignaturesForAddress(fresh, { limit: 1 })).map((h) => h.signature), [second]);
    assert.deepEqual((await connection.getSignaturesForAddress(fresh, { before: second })).map((h) => h.signature), [first]);
    assert.deepEqual((await connection.getSignaturesForAddress(fresh, { until: first })).map((h) => h.signature), [second]);
    const walletHistory = await connection.getSignaturesForAddress(wallet.publicKey, { limit: 1000 });
    assert.ok(walletHistory.length >= 10, `wallet history ${walletHistory.length}`);

    // getBlock (full, legacy messages decoded by web3.js) for the block with `second`.
    const slot = history[0].slot;
    const block = await connection.getBlock(slot, { maxSupportedTransactionVersion: 0, transactionDetails: "full", rewards: false });
    assert.equal(block.parentSlot, slot - 1);
    assert.equal(block.blockHeight, slot);
    assert.equal(block.blockTime, history[0].blockTime);
    const prev = await connection.getBlock(slot - 1, { maxSupportedTransactionVersion: 0, transactionDetails: "none" });
    assert.equal(block.previousBlockhash, prev.blockhash);
    const entry = block.transactions.find((t) => t.transaction.signatures[0] === second);
    assert.ok(entry, "the transfer is in its block");
    assert.ok(entry.transaction.message.staticAccountKeys[1].equals(fresh));
    assert.equal(entry.meta.err, null);
    assert.ok(entry.meta.logMessages.length >= 2);
    // The non-standard field survives web3.js's response parsing.
    assert.match(block.neuron.stateRoot, /^[0-9a-f]{64}$/);
    assert.match(block.neuron.txRoot, /^[0-9a-f]{64}$/);

    // An empty heartbeat block (slot 1 is produced before any transaction).
    const empty = await connection.getBlock(1, { maxSupportedTransactionVersion: 0 });
    assert.deepEqual(empty.transactions, []);
    assert.equal(empty.neuron.txRoot, "0".repeat(64));

    const signatures = await connection.getBlockSignatures(slot);
    assert.ok(signatures.signatures.includes(second));
    const parsedBlock = await connection.getParsedBlock(slot, { maxSupportedTransactionVersion: 0 });
    assert.ok(parsedBlock.transactions[0].transaction.message.accountKeys[0].pubkey instanceof PublicKey);

    const blocks = await connection.getBlocks(0);
    assert.equal(blocks[0], 0);
    assert.ok(blocks.includes(slot));
    assert.deepEqual(blocks, blocks.map((_, i) => i), "every slot has a block");
    assert.deepEqual(await connection.getBlocks(slot - 1, slot), [slot - 1, slot]);
    const limited = await connection._rpcRequest("getBlocksWithLimit", [slot - 1, 2]);
    assert.deepEqual(limited.result, [slot - 1, slot]);
    let missing;
    try {
      await connection.getBlock(1_000_000_000, { maxSupportedTransactionVersion: 0 });
    } catch (e) {
      missing = e;
    }
    assert.ok(missing && /-32004/.test(String(missing.code ?? missing.message)), `expected -32004, got ${missing}`);

    const parsed = await connection.getParsedTransaction(second, { maxSupportedTransactionVersion: 0 });
    assert.ok(parsed.transaction.message.instructions[0].programId.equals(SystemProgram.programId));
    assert.equal(parsed.slot, slot);
  });

  // Stop the node and re-execute its data dir from genesis.
  node.kill("SIGINT");
  for (let i = 0; i < 100 && !exited; i++) await sleep(50);
  await check("neuron-node replay of the smoke chain", async () => {
    const out = spawnSync(BIN, ["replay", "--data-dir", config.data_dir], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /every blockhash and state root matches/);
    console.log(`       ${out.stdout.trim().split("\n")[0]}`);
  });

  console.log(`\nsmoke: ${passed} checks passed`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    console.error(`node log: ${path.join(WORK, "node.log")}`);
    process.exit(1);
  });
