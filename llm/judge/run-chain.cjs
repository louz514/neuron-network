// Runs the spend judge on a real Solana cluster: uploads and locks the judge model once
// (remembered in llm/weights/<cluster>-judge-state.json), then sends each request as a judge
// session on the deployed neuron_llm program and checks that every on-chain answer is
// identical to the host's integer answer. Each session is closed afterwards, which returns
// its deposit (the requests and verdicts stay in the transaction logs).
//
//   solana-test-validator --bpf-program <program id> rollup/target/deploy/neuron_llm.so --reset
//   node llm/judge/run-chain.cjs --cluster localnet --keypair <file> --program <program id>
//   node llm/judge/run-chain.cjs --cluster devnet [--limit 6]
//
// Options: --url <rpc>, --keypair <file> (default ~/.config/neuron/<cluster>-deployer.json),
// --program <id> (default the neuron_llm program key in ~/.config/neuron), --file (requests,
// default judge/handwritten-dev.tsv), --limit N, --per-block N (default 8: Solana caps a
// writable account at 12M compute units per block), --keep (don't close the sessions).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { Connection, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { loadInfo, Tokenizer, Llm, stream, readKeypair, sleep, CLI, REPO, MODEL_HEADER } = require("../chain.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

const URLS = { devnet: "https://api.devnet.solana.com", "mainnet-beta": "https://api.mainnet-beta.solana.com", localnet: "http://127.0.0.1:8899" };

async function main() {
  const cluster = arg("cluster", "localnet");
  const url = arg("url", URLS[cluster]);
  const keys = path.join(os.homedir(), ".config/neuron");
  const payer = readKeypair(arg("keypair", path.join(keys, `${cluster}-deployer.json`)));
  const program = arg("program", null) ? new PublicKey(arg("program")) : readKeypair(path.join(keys, "neuron_llm-program.json")).publicKey;
  const perBlock = Number(arg("per-block", 8));
  const keep = arg("keep", false) === true;
  const publicRpc = !arg("url", null) && cluster !== "localnet";
  const statePath = path.join(REPO, "llm/weights", `${cluster}-judge-state.json`);
  const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}${cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`}`;

  const connection = new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true });
  const info = loadInfo(64, "judge");
  const tok = new Tokenizer(info);
  let requests = JSON.parse(execFileSync(CLI, ["judge-prompts", "--file", arg("file", "judge/handwritten-dev.tsv")], { maxBuffer: 64 << 20 }).toString());
  if (arg("limit", null)) requests = requests.slice(0, Number(arg("limit")));
  const llm = new Llm(connection, payer, program, info, {
    concurrency: publicRpc ? 1 : 4,
    sendsPerSecond: publicRpc ? 1 : 0,
    pollMs: publicRpc ? 5000 : 400,
  });

  const prog = await connection.getAccountInfo(program);
  if (!prog || !prog.executable) throw new Error(`program ${program.toBase58()} is not deployed on ${cluster}`);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  let state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
  const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  const haveModel = state.model && state.sha256 === info.sha256 && state.program === program.toBase58() && (await connection.getAccountInfo(new PublicKey(state.model)));
  const balance0 = await connection.getBalance(payer.publicKey);
  console.error(`${cluster}: program ${program.toBase58()}, payer ${payer.publicKey.toBase58()} (${(balance0 / LAMPORTS_PER_SOL).toFixed(4)} SOL)`);

  if (!haveModel) {
    const deposit = await connection.getMinimumBalanceForRentExemption(MODEL_HEADER + info.blob_len);
    console.error(`uploading the judge (${info.blob_len} bytes, deposit ${(deposit / LAMPORTS_PER_SOL).toFixed(4)} SOL)`);
    const t0 = Date.now();
    const up = await llm.uploadModel(fs.readFileSync(info.blob), {
      onCreated: (m) => {
        state = { program: program.toBase58(), loading: m.toBase58() };
        save();
      },
      onProgress: (d, n) => process.stderr.write(`\r  upload ${d}/${n}`),
    });
    process.stderr.write("\n");
    state = { program: program.toBase58(), model: up.model.toBase58(), sha256: up.hash, uploaded: new Date().toISOString(), writes: up.writes, runs: [] };
    save();
    console.error(`judge locked on chain: ${up.writes} transactions, ${((Date.now() - t0) / 1000).toFixed(0)} s, sha256 ${up.hash}\n  ${explorer("address", state.model)}`);
  } else {
    console.error(`judge (already on chain): ${explorer("address", state.model)}`);
  }
  const model = new PublicKey(state.model);

  const results = [];
  for (const [i, q] of requests.entries()) {
    llm.info.tokens_offset = q.tokens_offset; // where this session length keeps its tokens
    const { session } = await llm.createSession(model, q.max_seq, q.session_len, q.prompt, { greedy: true });
    const r = await stream(llm, tok, session, model, { perBlock, pollMs: publicRpc ? 1500 : 200, timeoutMs: 900_000 });
    // stream() watches the "processed" view; read the answer once "confirmed" has caught up.
    let s;
    for (let tries = 0; ; tries++) {
      s = await llm.read(session, "confirmed");
      if (s.done) break;
      if (tries > 120) throw new Error(`session ${session.toBase58()} isn't done at confirmed`);
      await sleep(publicRpc ? 2000 : 250);
    }
    const got = s.tokens.slice(s.nPrompt);
    const same = JSON.stringify(got) === JSON.stringify(q.host_tokens);
    // Step transactions that did work: a Step sent after the session finished runs no units
    // and still succeeds, so count the ones whose summary log ran at least one unit.
    const sigs = (await connection.getSignaturesForAddress(session, { limit: 1000 }, "confirmed")).filter((x) => x.err === null).map((x) => x.signature);
    let steps = 0;
    for (let k = 0; k < sigs.length; k += 25) {
      const txs = await connection.getTransactions(sigs.slice(k, k + 25), { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      for (const t of txs) if (t && (t.meta.logMessages || []).some((l) => /Program log: units [1-9]/.test(l))) steps++;
      if (publicRpc) await sleep(1500);
    }
    const verdict = got.length && got[0] === 259 ? "approve" : got.length && got[0] === 261 ? "block" : "ask";
    console.log(`${String(i + 1).padStart(3)} ${q.label.padEnd(7)} -> ${verdict.padEnd(7)} ${same ? "same as host" : "MISMATCH"}  ${String(steps).padStart(2)} step txs, ${r.slots[1] - r.slots[0]} slots  ${q.reason}`);
    if (!keep) {
      const close = llm.ix(6, Buffer.alloc(0), [
        { pubkey: session, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      ]);
      // CloseSession: [session w, authority s, recipient w]; the payer is both.
      close.keys.push({ pubkey: payer.publicKey, isSigner: false, isWritable: true });
      await llm.sendAll([() => [[close], []]], "close session", { resendMs: 30_000 });
    }
    results.push({ session: session.toBase58(), label: q.label, verdict, host: q.host_verdict, same, steps, slots: r.slots[1] - r.slots[0], tokens: q.prompt.length, reason: q.reason });
  }

  const n = results.length;
  const same = results.filter((r) => r.same).length;
  const right = results.filter((r) => r.verdict === r.label).length;
  const steps = results.reduce((a, r) => a + r.steps, 0);
  const balance1 = await connection.getBalance(payer.publicKey);
  console.error(
    `\n${n} requests: ${same} of ${n} answers identical to the host, ${right} of ${n} verdicts right; ` +
      `${(steps / n).toFixed(1)} step transactions per decision (at most ${Math.max(...results.map((r) => r.steps))}), ` +
      `${(results.reduce((a, r) => a + r.slots, 0) / n).toFixed(1)} slots per decision; spent ${((balance0 - balance1) / LAMPORTS_PER_SOL).toFixed(5)} SOL${haveModel ? "" : " including the model deposit"}`
  );
  state.runs = [...(state.runs || []), { at: new Date().toISOString(), requests: n, same, right, stepsPerDecision: steps / n, results }];
  save();
  if (same !== n) process.exit(1);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
