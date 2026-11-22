// Live run: the Neuron LLM on a throwaway neuron-node, streaming a story while every block
// is kept full of Step transactions.
//
//   npm run llm:live [-- --prompt "Once upon a time" --tokens 256 --per-block 34 --greedy --seed 7
//                       --model stories15M]

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { loadInfo, Tokenizer, startLocalNode, Llm, stream, ROLLUP } = require("./chain.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

async function main() {
  const prompt = arg("prompt", "Once upon a time");
  const maxSeq = Number(arg("tokens", 256));
  const perBlock = Number(arg("per-block", 34));
  const greedy = arg("greedy", false) === true;
  const seed = arg("seed", null) !== null ? BigInt(arg("seed")) : crypto.randomBytes(8).readBigUInt64LE();
  const sampling = { greedy, temp: Number(arg("temp", 0.8)), minP: Number(arg("min-p", 0.1)), seed };

  const info = loadInfo(maxSeq, arg("model", "stories260K"));
  const tok = new Tokenizer(info);
  const node = await startLocalNode({ work: path.join(ROLLUP, "target/llm-live"), programSo: path.join(ROLLUP, "target/deploy/neuron_llm_rollup.so") });
  // The Neuron rollup admits transactions up to 64 KiB: model uploads use big writes.
  const llm = new Llm(node.connection, node.payer, node.program, info, { maxTxBytes: 64 * 1024 });

  const t0 = Date.now();
  const up = await llm.uploadModel(fs.readFileSync(info.blob));
  const parts = up.parts ? `, ${up.parts.length + 1} accounts` : "";
  console.error(`model ${info.name}: ${info.blob_len} bytes${parts} in ${up.writes} transactions, ${((Date.now() - t0) / 1000).toFixed(1)} s, fingerprint ${up.hash.slice(0, 16)}… (locked on chain)`);
  const ids = tok.encode(prompt === true ? "" : prompt);
  const { session } = await llm.createSession(up.model, maxSeq, info.session_len, ids, sampling);
  console.error(`session: ${maxSeq} tokens, ${greedy ? "greedy" : `temp ${sampling.temp}, min-p ${sampling.minP}, seed ${seed}`}, ${perBlock} Step transactions per block\n`);

  process.stdout.write(tok.decode(ids.slice(1)));
  const r = await stream(llm, tok, session, up.model, { perBlock, onText: (t) => process.stdout.write(t) });
  process.stdout.write("\n");
  const blocks = r.slots[1] - r.slots[0];
  console.error(
    `\n${r.tokens} tokens in ${(r.ms / 1000).toFixed(2)} s (${(r.tokens / (r.ms / 1000)).toFixed(1)} tokens/s from the first token), ` +
      `${blocks} blocks (${(r.tokens / Math.max(blocks, 1)).toFixed(1)} tokens per block), ${r.sent} Step transactions sent, ` +
      `stop: ${r.done === 1 ? "end of story" : "session full"}`
  );
  node.stop();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
