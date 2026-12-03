// End-to-end check of a story session for a chat model: a local neuron-node with the model
// placed at genesis, a scripted story appended turn by turn (llm/story.cjs), and the same
// script run on the host by `neuron-llm chat`. Every reply must match, token for token.
//
//   node llm/story-check.cjs [--model smollm2-360m-instruct] [--turns 3] [--max-new 24] [--stepper]
//
// --stepper: a separate key that controls nothing pays for the Steps, as on the live chain;
// the check then also counts who signed what.
//
// Needs the converted model (neuron-llm convert --hf smollm2-360m-instruct --ctx 2048), the
// node (cargo build --release -p neuron-node) and the program (npm run llm:build-programs).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { Keypair } = require("@solana/web3.js");
const { startLocalNode, Llm, ROLLUP, CLI } = require("./chain.cjs");
const { chatInfo, Encoder, ChatModel, StorySession } = require("./story.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
}
const MODEL = arg("model", "smollm2-360m-instruct");
const TURNS = Number(arg("turns", 3));
const MAX_NEW = Number(arg("max-new", 24));
const STEPPER = process.argv.includes("--stepper");
const script = {
  system: "You write a children's story about three friends: Lily, a curious girl who loves the stars; Ben, a brave boy who likes to build things; and Max, a funny dog who loves to play. Each answer is one or two short sentences that move the story along.",
  turns: ["The story begins: One snowy morning, the three friends went outside. What happens first?", "What does Ben say to Lily?", "What does Lily say back to Ben?", "What does Max do?"].slice(0, TURNS),
  max_new: MAX_NEW,
  temp: 1.0,
  min_p: 0.1,
  seed: 11,
  repeat: 1.15,
  repeat_window: 64,
};

async function main() {
  const info = chatInfo(MODEL);
  console.log(`${info.name}: ${info.blob_len} bytes in ${info.parts.length} accounts at genesis; session of ${info.max_seq} positions, cache in ${info.kv_parts.length} parts`);
  const address = Keypair.generate().publicKey;
  const t0 = Date.now();
  const node = await startLocalNode({ work: path.join(ROLLUP, "target/story-check"), programSo: path.join(ROLLUP, "target/deploy/neuron_llm_rollup.so"), blockTimeMs: 50, models: [{ path: info.blob, address }] });
  console.log(`node up in ${((Date.now() - t0) / 1000).toFixed(1)} s at ${node.url}`);
  const enc = new Encoder(MODEL);
  try {
    const stepPayer = STEPPER ? Keypair.generate() : null;
    const llm = new Llm(node.connection, node.payer, node.program, info, { maxTxBytes: 64 * 1024, ...(stepPayer ? { stepPayer } : {}) });
    if (stepPayer) console.log(`Steps are paid by ${stepPayer.publicKey.toBase58()}, funded with ${(await llm.fundStepPayer()) / 1e9} SOL`);
    const model = await ChatModel.at(info, node.program, address);
    const first = [info.bos, ...(await enc.encode(`system\n${script.system}<|im_end|>\n<|im_start|>user\n${script.turns[0]}<|im_end|>\n<|im_start|>assistant\n`))];
    const story = await StorySession.create(llm, model, { prompt: first, maxNew: MAX_NEW, sampling: { temp: script.temp, minP: script.min_p, seed: script.seed, repeat: script.repeat, repeatWindow: script.repeat_window } });
    const onChain = [];
    let steps = 0;
    for (let i = 0; i < script.turns.length; i++) {
      if (i > 0) await story.append(await enc.encode(`<|im_end|>\n<|im_start|>user\n${script.turns[i]}<|im_end|>\n<|im_start|>assistant\n`), MAX_NEW);
      const r = await story.run();
      const reply = story.text(r.tokens).trim();
      onChain.push(reply);
      steps += r.sent;
      console.log(`user: ${script.turns[i]}\nchain: ${reply}   (${r.tokens.length} tokens, ${r.sent} Steps in ${r.slots[1] - r.slots[0] + 1} blocks, ${(r.ms / 1000).toFixed(1)} s; ${r.nTokens} positions)`);
    }
    await story.close();
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "story-check-")), "script.json");
    fs.writeFileSync(file, JSON.stringify(script));
    const host = execFileSync(CLI, ["chat", "--hf", MODEL, "--ctx", String(info.seq_len), "--script", file], { maxBuffer: 64 << 20 }).toString();
    const replies = host.split("\n").filter((l) => l.startsWith("reply: ")).map((l) => l.slice(7).replace(/( \[cut at the limit\])?\s+\(\d+ tokens in .*$/, "").trim());
    const same = replies.length === onChain.length && replies.every((r, i) => r === onChain[i]);
    console.log(same ? `every reply matches the host (${replies.length} turns)` : `MISMATCH\nhost:\n${replies.join("\n")}`);
    let split = true;
    if (stepPayer) {
      // The payer signs the transfer to the Step payer, the session's accounts (the head, then
      // two cache parts at a time), its start, an append per later turn and its close. Every
      // Step is the Step payer's.
      const count = async (key) => (await node.connection.getSignaturesForAddress(key, { limit: 1000 })).length;
      const [byPayer, byStepper] = [await count(node.payer.publicKey), await count(stepPayer.publicKey)];
      const expected = 1 + 1 + Math.ceil(info.kv_parts.length / 2) + 1 + (script.turns.length - 1) + 1;
      // The transfer names the Step payer too, so it shows under both keys.
      split = byPayer === expected && byStepper >= 2 && byStepper <= steps + 1;
      console.log(`${split ? "the payer signed" : "WRONG SPLIT: the payer signed"} ${byPayer} transactions (${expected} expected); the Step payer paid for ${byStepper - 1} of the ${steps} Steps sent`);
    }
    process.exitCode = same && split ? 0 : 1;
  } finally {
    enc.close();
    node.stop();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
