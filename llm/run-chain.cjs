// Runs the Neuron LLM on a real Solana cluster: uploads and locks the model once (remembered
// in llm/weights/<cluster>-state.json), starts a session and streams a story, every token
// computed by the deployed neuron_llm program. With --greedy, the text is checked against
// the host's integer reference.
//
//   sh llm/deploy.sh devnet          # once
//   node llm/run-chain.cjs --cluster devnet [--prompt "Once upon a time"] [--tokens 128] [--greedy]
//
// Options: --url <rpc> (instead of the cluster's public RPC), --keypair <file> (default
// ~/.config/neuron/<cluster>-deployer.json), --per-block N (default 8: Solana caps a
// writable account at 12M CU per block, ~8 Step transactions), --priority <microlamports/CU>.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { Connection, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { loadInfo, Tokenizer, Llm, stream, readKeypair, CLI, REPO, MODEL_HEADER, SESSION_PREFIX } = require("./chain.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

const URLS = { devnet: "https://api.devnet.solana.com", "mainnet-beta": "https://api.mainnet-beta.solana.com", localnet: "http://127.0.0.1:8899" };

async function main() {
  const cluster = arg("cluster", "devnet");
  const url = arg("url", URLS[cluster]);
  const keys = path.join(require("os").homedir(), ".config/neuron");
  const payer = readKeypair(arg("keypair", path.join(keys, `${cluster}-deployer.json`)));
  const program = arg("program", null) ? new PublicKey(arg("program")) : readKeypair(path.join(keys, "neuron_llm-program.json")).publicKey;
  const prompt = arg("prompt", "Once upon a time");
  const maxSeq = Number(arg("tokens", 128));
  const perBlock = Number(arg("per-block", 8));
  const greedy = arg("greedy", false) === true;
  const seed = arg("seed", null) !== null ? BigInt(arg("seed")) : crypto.randomBytes(8).readBigUInt64LE();
  const sampling = { greedy, temp: 0.8, minP: 0.1, seed };
  const statePath = path.join(REPO, "llm/weights", `${cluster}-state.json`);
  const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}${cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`}`;

  // web3.js retries every HTTP 429 on its own, which multiplies traffic against a rate limit;
  // sendAll does its own pacing and retries instead.
  const connection = new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true });
  const info = loadInfo(maxSeq);
  const tok = new Tokenizer(info);
  // Public endpoints rate-limit hard: by default, 3 sends a second and a status poll every 2 s.
  const publicRpc = !arg("url", null) && cluster !== "localnet";
  const llm = new Llm(connection, payer, program, info, {
    concurrency: Number(arg("concurrency", publicRpc ? 1 : 4)),
    sendsPerSecond: Number(arg("rate", publicRpc ? 1 : 0)),
    pollMs: Number(arg("poll-ms", publicRpc ? 5000 : 500)),
    priorityMicroLamports: Number(arg("priority", 0)),
  });

  const prog = await connection.getAccountInfo(program);
  if (!prog || !prog.executable) throw new Error(`program ${program.toBase58()} is not deployed on ${cluster}: sh llm/deploy.sh ${cluster}`);
  let state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
  const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  // A model account to finish: --model, or one a previous run created but didn't finalize.
  const resume = arg("model", null) || (state.loading && state.program === program.toBase58() ? state.loading : null);
  const haveModel = !resume && state.model && state.sha256 === info.sha256 && state.program === program.toBase58() && (await connection.getAccountInfo(new PublicKey(state.model)));

  const balance = await connection.getBalance(payer.publicKey);
  const need = (haveModel || resume ? 0 : await connection.getMinimumBalanceForRentExemption(MODEL_HEADER + info.blob_len)) + (await connection.getMinimumBalanceForRentExemption(SESSION_PREFIX + info.session_len));
  console.error(`${cluster}: program ${program.toBase58()}, payer ${payer.publicKey.toBase58()} (${(balance / LAMPORTS_PER_SOL).toFixed(3)} SOL; this run needs ~${(need / LAMPORTS_PER_SOL).toFixed(3)} SOL in deposits plus fees)`);
  if (balance < need) throw new Error("not enough SOL");

  if (!haveModel) {
    const t0 = Date.now();
    if (resume) console.error(`resuming model account ${resume}`);
    const up = await llm.uploadModel(fs.readFileSync(info.blob), {
      resume,
      onCreated: (m) => {
        state = { ...state, program: program.toBase58(), loading: m.toBase58() };
        save();
      },
      onProgress: (d, n) => process.stderr.write(`\r  upload ${d}/${n}`),
    });
    process.stderr.write("\n");
    state = { program: program.toBase58(), model: up.model.toBase58(), sha256: up.hash, uploaded: new Date().toISOString(), runs: state.runs || [] };
    save();
    console.error(`model locked on chain: ${up.writes} transactions, ${((Date.now() - t0) / 1000).toFixed(0)} s, sha256 ${up.hash}\n  ${explorer("address", state.model)}`);
  } else {
    console.error(`model (already on chain): ${explorer("address", state.model)}`);
  }
  const model = new PublicKey(state.model);

  const ids = tok.encode(prompt === true ? "" : prompt);
  const { session } = await llm.createSession(model, maxSeq, info.session_len, ids, sampling);
  console.error(`session ${session.toBase58()}: ${maxSeq} tokens, ${greedy ? "greedy" : `seed ${seed}`}, ${perBlock} Step transactions per block\n  ${explorer("address", session.toBase58())}\n`);
  const promptText = tok.decode(ids.slice(1));
  process.stdout.write(promptText);
  const r = await stream(llm, tok, session, model, { perBlock, onText: (t) => process.stdout.write(t), pollMs: publicRpc ? 1200 : 400, timeoutMs: 3_600_000 });
  process.stdout.write("\n");
  const blocks = r.slots[1] - r.slots[0];
  console.error(`\n${r.tokens} tokens in ${(r.ms / 1000).toFixed(1)} s, ${blocks} slots (${(r.tokens / Math.max(blocks, 1)).toFixed(2)} tokens per slot), ${r.sent} Step transactions sent`);

  let verified = null;
  if (greedy) {
    const want = execFileSync(CLI, ["int", "--prompt", prompt === true ? "" : prompt, "--steps", String(maxSeq)], { stdio: ["ignore", "pipe", "ignore"] }).toString().replace(/\n$/, "");
    verified = want === promptText + r.text;
    console.error(verified ? "verified: identical to the host's integer reference" : "MISMATCH with the host reference");
  }
  state.runs = [...(state.runs || []), { at: new Date().toISOString(), session: session.toBase58(), prompt, maxSeq, greedy, seed: String(seed), tokens: r.tokens, slots: r.slots, stepTxs: r.sent, verified, text: promptText + r.text }];
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
