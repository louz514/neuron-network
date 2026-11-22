// Closes a neuron_llm account and returns its rent deposit: a model whose upload was never
// finished (still loading), or a session. A finalized model can't be closed: the program
// keeps it locked for good. Shows what it would do unless you pass --yes.
//
//   node llm/close.cjs <account> --cluster devnet            # dry run: kind, deposit, authority
//   node llm/close.cjs <account> --cluster devnet --yes      # close it
//
// Options: --to <address> (who gets the deposit; default the keypair's own address),
// --url <rpc>, --keypair <file> (the account's authority; default
// ~/.config/neuron/<cluster>-deployer.json), --program <id>. Accounts recorded in
// llm/weights/<cluster>-state.json (the locked model, verified story sessions the site links
// to) are refused unless you also pass --force.

const fs = require("fs");
const path = require("path");
const { Connection, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { readKeypair, REPO, SESSION_PREFIX } = require("./chain.cjs");

const CLOSE_MODEL = 5;
const CLOSE_SESSION = 6;
const URLS = { devnet: "https://api.devnet.solana.com", "mainnet-beta": "https://api.mainnet-beta.solana.com", localnet: "http://127.0.0.1:8899" };

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

/** What kind of neuron_llm account `data` is, and who may close it. */
function classify(data) {
  if (data.length >= 96 && data.subarray(0, 4).toString("latin1") === "NMDL") {
    const finalized = data.readUInt32LE(4) === 1;
    return { kind: finalized ? "finalized model" : "model (still loading)", tag: CLOSE_MODEL, authority: new PublicKey(data.subarray(16, 48)), closable: !finalized };
  }
  if (data.length >= SESSION_PREFIX + 4 && data.subarray(SESSION_PREFIX, SESSION_PREFIX + 4).toString("latin1") === "NSS1") {
    return { kind: "session", tag: CLOSE_SESSION, authority: new PublicKey(data.subarray(0, 32)), closable: true };
  }
  return { kind: "unknown", closable: false };
}

async function main() {
  const target = process.argv[2] && !process.argv[2].startsWith("--") ? new PublicKey(process.argv[2]) : null;
  if (!target) throw new Error("usage: node llm/close.cjs <account> --cluster devnet [--to <address>] [--yes]");
  const cluster = arg("cluster", "devnet");
  const url = arg("url", URLS[cluster]);
  const keys = path.join(require("os").homedir(), ".config/neuron");
  const payer = readKeypair(arg("keypair", path.join(keys, `${cluster}-deployer.json`)));
  const program = arg("program", null) ? new PublicKey(arg("program")) : readKeypair(path.join(keys, "neuron_llm-program.json")).publicKey;
  const to = arg("to", null) ? new PublicKey(arg("to")) : payer.publicKey;
  const statePath = path.join(REPO, "llm/weights", `${cluster}-state.json`);
  const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
  const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}${cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`}`;

  const connection = new Connection(url, "confirmed");
  const acct = await connection.getAccountInfo(target);
  if (!acct) throw new Error(`${target.toBase58()} doesn't exist on ${cluster}`);
  if (!acct.owner.equals(program)) throw new Error(`${target.toBase58()} isn't a neuron_llm account (owner ${acct.owner.toBase58()})`);
  const c = classify(acct.data);
  const sol = (l) => `${(l / LAMPORTS_PER_SOL).toFixed(6)} SOL`;
  console.log(`${cluster}: ${target.toBase58()}`);
  console.log(`  kind       ${c.kind}`);
  console.log(`  deposit    ${sol(acct.lamports)}`);
  if (c.authority) console.log(`  authority  ${c.authority.toBase58()}`);
  console.log(`  refund to  ${to.toBase58()}`);

  if (!c.closable) throw new Error(c.kind === "finalized model" ? "a finalized model is locked for good and can't be closed" : "not a model or session account");
  if (!c.authority.equals(payer.publicKey)) throw new Error(`only the authority can close it; the keypair is ${payer.publicKey.toBase58()}`);
  if (to.equals(target)) throw new Error("the refund can't go to the account being closed");
  const recorded = [state.model, ...(state.runs || []).map((r) => r.session)].includes(target.toBase58());
  if (recorded && arg("force", false) !== true) {
    throw new Error(`${path.relative(REPO, statePath)} records this account (the site may link to it); pass --force to close it anyway`);
  }
  if (arg("yes", false) !== true) {
    console.log("dry run: add --yes to close it");
    return;
  }

  const ix = new TransactionInstruction({
    programId: program,
    keys: [
      { pubkey: target, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([c.tag]),
  });
  let sig;
  try {
    sig = await sendAndConfirmTransaction(connection, new Transaction().add(ix), [payer], { commitment: "confirmed" });
  } catch (e) {
    if (/invalid instruction data/i.test(String(e.message || e))) {
      throw new Error(`the program deployed on ${cluster} doesn't have the close instructions yet: rebuild and upgrade it (npm run llm:build-programs, then sh llm/deploy.sh ${cluster})`);
    }
    throw e;
  }
  console.log(`closed: ${sol(acct.lamports)} returned to ${to.toBase58()}`);
  console.log(`  ${URLS[cluster] && cluster !== "localnet" ? explorer("tx", sig) : `signature ${sig}`}`);
  // run-chain.cjs resumes `loading`; a closed account can't be resumed.
  if (state.loading === target.toBase58()) {
    delete state.loading;
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  }
}

main().catch((e) => {
  console.error(`error: ${e.message || e}`);
  process.exit(1);
});
