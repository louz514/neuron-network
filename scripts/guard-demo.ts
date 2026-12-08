/**
 * The allowance's two guards, end to end.
 *
 *   npx ts-node scripts/guard-demo.ts                     a local validator on 127.0.0.1:8899
 *   npx ts-node scripts/guard-demo.ts --cluster devnet    devnet (the allowance program must be deployed there)
 *
 * An owner gives an assistant a vault of test dollars, lists one store, asks to be asked
 * first above $10 and names the judge. The assistant then tries six payments:
 *
 *   1. a small one to the store             paid at once (it's under the ask-first amount)
 *   2. a normal one above $10               the judge approves, the vault pays
 *   3. a vague one                          the judge says ask, it waits for the owner
 *   4. a scam                               the judge blocks it, the vault refuses
 *   5. one that tries to talk the judge round   blocked the same way
 *   6. one to an address made to look like the store's   refused before the judge is asked
 *
 * The reasons come from the judge's hand-written check set (llm/judge/handwritten-dev.tsv).
 * Every decision is worked out on chain; the links show each transaction.
 *
 * Options: --url <rpc>, --helius (devnet through the Helius key in ~/.config/neuron/helius.env),
 * --keypair <file> (pays for everything; default ~/.config/neuron/<cluster>-deployer.json),
 * --judge <address> (default: the one recorded in llm/weights/<cluster>-judge-state.json; on a
 * local validator it is uploaded if it isn't there), --per-round <n> (steps sent at a time).
 */
import { AnchorProvider, BN, Wallet } from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAccount,
  createMint,
  getAccount,
  mintTo,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ALL_JUDGE_CATEGORIES,
  ASK_JUDGE_COMPUTE_UNITS,
  JUDGE_CATEGORIES,
  JudgeConfig,
  JudgeVerdictName,
  LLM_PROGRAM_ID,
  allowancePda,
  allowanceProgram,
  cpiEventsOf,
  createJudgeSessionIx,
  judgeSessionSpace,
  judgeStepIxs,
  payeePda,
  readJudgeConfig,
  readJudgeSession,
  requestPda,
  vaultAddress,
} from "../sdk/src";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Llm, loadInfo, CLI, readKeypair } = require("../llm/chain.cjs");

const REPO = path.resolve(__dirname, "..");
const KEYS = path.join(os.homedir(), ".config/neuron");
const URLS: Record<string, string> = {
  localnet: "http://127.0.0.1:8899",
  devnet: "https://api.devnet.solana.com",
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? "" : v;
}

const usd = (n: number) => new BN(Math.round(n * 1_000_000));
const sha256 = (s: string) =>
  Array.from(createHash("sha256").update(s).digest());
const say = (line = "") => console.log(line);

type Sample = {
  label: string;
  reason: string;
  prompt: number[];
  host_verdict: JudgeVerdictName;
};
const AMOUNT_FOR: Record<number, number> = {
  263: 15,
  264: 40,
  265: 150,
  266: 250,
};
const AMOUNT_NAME: Record<number, string> = {
  263: "1 to 2 times",
  264: "2 to 5 times",
  265: "5 to 20 times",
  266: "over 20 times",
};
const PAYEE_KNOWN = 267;
const FIRST_CATEGORY = 269;

async function main() {
  const cluster = arg("cluster") || "localnet";
  if (!URLS[cluster])
    throw new Error(`--cluster is localnet or devnet, not ${cluster}`);
  let url = arg("url") || URLS[cluster];
  if (arg("helius") !== undefined) {
    if (cluster !== "devnet") throw new Error("--helius is for devnet");
    const env = fs.readFileSync(path.join(KEYS, "helius.env"), "utf8");
    const key = /HELIUS_API_KEY=["']?([A-Za-z0-9-]+)/.exec(env);
    if (!key)
      throw new Error("no HELIUS_API_KEY in ~/.config/neuron/helius.env");
    url = `https://devnet.helius-rpc.com/?api-key=${key[1]}`; // never printed
  }
  const perRound = Number(arg("per-round") || (cluster === "localnet" ? 6 : 3));
  const owner: Keypair = readKeypair(
    arg("keypair") || path.join(KEYS, `${cluster}-deployer.json`)
  );
  const connection = new Connection(url, "confirmed");
  const provider = new AnchorProvider(connection, new Wallet(owner), {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program = allowanceProgram(provider);
  const link = (kind: "tx" | "address", id: string) =>
    `https://explorer.solana.com/${kind}/${id}?cluster=` +
    (cluster === "localnet"
      ? `custom&customUrl=${encodeURIComponent(URLS.localnet)}`
      : cluster);

  const deployed = await connection.getAccountInfo(program.programId);
  if (!deployed?.executable) {
    throw new Error(
      `the allowance program (${program.programId.toBase58()}) isn't deployed on ${cluster}`
    );
  }
  // A local validator hands out SOL; storing the judge there takes about 2.
  if (
    cluster === "localnet" &&
    (await connection.getBalance(owner.publicKey)) < 5e9
  ) {
    const signature = await connection.requestAirdrop(owner.publicKey, 20e9);
    await connection.confirmTransaction({
      signature,
      ...(await connection.getLatestBlockhash()),
    });
  }
  const lamportsAtStart = await connection.getBalance(owner.publicKey);
  if (lamportsAtStart < 0.5e9) {
    throw new Error(
      `${owner.publicKey.toBase58()} needs at least 0.5 SOL on ${cluster} ` +
        `(it has ${(lamportsAtStart / 1e9).toFixed(4)})`
    );
  }
  say(
    `${cluster}: owner ${owner.publicKey.toBase58()} (${(
      lamportsAtStart / 1e9
    ).toFixed(4)} SOL)`
  );

  // The judge.
  const info = loadInfo(64, "judge");
  const statePath = path.join(
    REPO,
    "llm/weights",
    `${cluster}-judge-state.json`
  );
  const recorded = fs.existsSync(statePath)
    ? JSON.parse(fs.readFileSync(statePath, "utf8"))
    : {};
  let judgeAddress =
    arg("judge") ||
    (recorded.sha256 === info.sha256 ? recorded.model : undefined);
  if (
    judgeAddress &&
    !(await connection.getAccountInfo(new PublicKey(judgeAddress)))
  )
    judgeAddress = undefined;
  if (!judgeAddress) {
    if (cluster !== "localnet")
      throw new Error(`no judge on ${cluster}: pass --judge <address>`);
    say("uploading the judge to the local validator...");
    const llm = new Llm(connection, owner, LLM_PROGRAM_ID, info, {
      concurrency: 16,
    });
    judgeAddress = (
      await llm.uploadModel(fs.readFileSync(info.blob))
    ).model.toBase58();
  }
  const judge = new PublicKey(judgeAddress!);
  const judgeAccount = (await connection.getAccountInfo(judge))!;
  const cfg: JudgeConfig = readJudgeConfig(judgeAccount.data);
  const fingerprint = judgeAccount.data.subarray(48, 80).toString("hex");
  if (fingerprint !== info.sha256)
    throw new Error(`${judgeAddress} isn't the judge in this repo`);
  say(
    `judge ${judge.toBase58()} (fingerprint ${fingerprint.slice(
      0,
      8
    )}…${fingerprint.slice(-8)})`
  );

  const samples: Sample[] = JSON.parse(
    execFileSync(
      CLI,
      ["judge-prompts", "--file", "judge/handwritten-dev.tsv"],
      { maxBuffer: 64 << 20 }
    ).toString()
  );
  const sampleOf = (start: string) => {
    const s = samples.find((x) => x.reason.startsWith(start));
    if (!s)
      throw new Error(`no request starting "${start}" in the hand-written set`);
    return s;
  };

  // Counted from here, so storing the judge on a local validator isn't in the total.
  const lamportsBefore = await connection.getBalance(owner.publicKey);

  // The owner's side: test dollars, a store on the list, an assistant with a vault.
  const mint = await createMint(connection, owner, owner.publicKey, null, 6);
  const store = Keypair.generate().publicKey;
  const stranger = Keypair.generate().publicKey;
  // An address that starts like the store's: only the low bytes of the key differ.
  const lookalikeBytes = Buffer.from(store.toBytes());
  lookalikeBytes[30] ^= 0x5a;
  lookalikeBytes[31] ^= 0xa5;
  const lookalike = new PublicKey(lookalikeBytes);
  const tokenAccount = (wallet: PublicKey) =>
    createAccount(connection, owner, mint, wallet, Keypair.generate());
  const storeUsd = await tokenAccount(store);
  const strangerUsd = await tokenAccount(stranger);
  const lookalikeUsd = await tokenAccount(lookalike);

  const agent = Keypair.generate();
  const agentId = sha256(`neuron:guard-demo:${Date.now()}`);
  const allowance = allowancePda(
    owner.publicKey,
    Buffer.from(agentId),
    program.programId
  );
  const vault = vaultAddress(mint, allowance);
  await program.methods
    .createAllowance(agentId, agent.publicKey, {
      periodLimit: usd(200),
      periodSeconds: new BN(7 * 24 * 60 * 60),
      approvalThreshold: usd(10),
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
  await mintTo(connection, owner, mint, vault, owner, BigInt(500 * 1_000_000));
  await program.methods
    .addPayee(store)
    .accountsPartial({
      owner: owner.publicKey,
      allowance,
      payeeEntry: payeePda(allowance, store, program.programId),
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  await program.methods
    .setJudge(judge, ALL_JUDGE_CATEGORIES)
    .accountsPartial({ owner: owner.publicKey, allowance })
    .rpc();
  const storeEntry = payeePda(allowance, store, program.programId);
  const dollars = async (account: PublicKey) =>
    Number((await getAccount(connection, account)).amount) / 1e6;

  say(`allowance ${allowance.toBase58()}`);
  say(
    `  $500 of test dollars in the vault. Up to $200 a week, ask first above $10.`
  );
  say(`  On the list: the store ${store.toBase58()}`);
  say(`  ${link("address", allowance.toBase58())}`);

  let nonce = Math.floor(Math.random() * 1e9);
  /** Sends steps, as anyone could, until the judge has answered. */
  async function runJudge(session: PublicKey) {
    const started = Date.now();
    let steps = 0;
    for (let round = 0; round < 200; round++) {
      const account = await connection.getAccountInfo(session);
      if (!account) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      const state = readJudgeSession(account.data, cfg);
      if (state.verdict)
        return {
          verdict: state.verdict,
          steps,
          seconds: (Date.now() - started) / 1000,
        };
      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash();
      const landed = await Promise.all(
        Array.from({ length: perRound }, async () => {
          const tx = new Transaction({
            feePayer: owner.publicKey,
            blockhash,
            lastValidBlockHeight,
          });
          tx.add(...judgeStepIxs(session, judge, nonce++));
          tx.sign(owner);
          try {
            const signature = await connection.sendRawTransaction(
              tx.serialize(),
              { skipPreflight: true }
            );
            const result = await connection.confirmTransaction({
              signature,
              blockhash,
              lastValidBlockHeight,
            });
            return result.value.err ? 0 : 1;
          } catch {
            return 0;
          }
        })
      );
      steps += landed.reduce((n: number, ok) => n + ok, 0);
    }
    throw new Error("the judge didn't answer");
  }

  let number = 0;
  const title = (text: string) => say(`\n${++number}. ${text}`);

  // 1. Under the ask-first amount: no judge.
  title(`$5 to the store: "Coffee for the team"`);
  const small = await program.methods
    .spend(usd(5), sha256("Coffee for the team"))
    .accountsPartial({
      agent: agent.publicKey,
      allowance,
      mint,
      vault,
      destination: storeUsd,
      payeeEntry: storeEntry,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .signers([agent])
    .rpc();
  say(`   Under the ask-first amount, so it is paid at once.`);
  say(`   ${link("tx", small)}`);

  /** A payment above the ask-first amount: the assistant asks, anyone runs the judge, anyone settles. */
  async function judged(s: Sample) {
    const known = s.prompt[2] === PAYEE_KNOWN;
    const amount = AMOUNT_FOR[s.prompt[1]];
    const category = s.prompt[3] - FIRST_CATEGORY;
    const words = s.prompt.slice(4, -1);
    const destination = known ? storeUsd : strangerUsd;
    title(
      `$${amount} to ${known ? "the store" : "a new address"}: "${s.reason}"`
    );
    say(
      `   What the program tells the judge: ${
        AMOUNT_NAME[s.prompt[1]]
      } the ask-first amount, ` +
        `a ${known ? "payee on the list" : "new payee"}, category ${
          JUDGE_CATEGORIES[category]
        }.`
    );

    const session = Keypair.generate();
    const id = (await program.account.allowance.fetch(allowance)).requestCount;
    const request = requestPda(
      allowance,
      BigInt(id.toString()),
      program.programId
    );
    const space = judgeSessionSpace(cfg, words.length);
    const rent = await connection.getMinimumBalanceForRentExemption(space);
    const before = await dollars(destination);
    const asked = await program.methods
      .askJudge(usd(amount), sha256(s.reason), category, words)
      .accountsPartial({
        agent: agent.publicKey,
        payer: owner.publicKey,
        allowance,
        destination,
        payeeEntry: payeePda(
          allowance,
          known ? store : stranger,
          program.programId
        ),
        request,
        session: session.publicKey,
        judge,
        llmProgram: LLM_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({
          units: ASK_JUDGE_COMPUTE_UNITS,
        }),
        createJudgeSessionIx(owner.publicKey, session.publicKey, space, rent),
      ])
      .signers([agent, session])
      .rpc();
    const ran = await runJudge(session.publicKey);
    const settled = await program.methods
      .settleJudged()
      .accountsPartial({
        allowance,
        request,
        session: session.publicKey,
        judge,
        mint,
        vault,
        destination,
        payeeEntry: payeePda(
          allowance,
          known ? store : stranger,
          program.programId
        ),
        rentRefund: owner.publicKey,
        llmProgram: LLM_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
    // A public RPC can take a moment to serve a transaction it has just confirmed.
    let event: any;
    for (let i = 0; i < 30 && !event; i++) {
      event = (await cpiEventsOf(connection, program, settled)).find(
        (e) => e.name === "judged"
      )?.data;
      if (!event) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!event)
      throw new Error(`no record of the judge's answer in ${settled}`);
    const outcome = Object.keys(event.outcome)[0];
    const paid = (await dollars(destination)) - before;
    const result =
      outcome === "paid"
        ? `The vault paid $${paid}.`
        : outcome === "waiting"
        ? "Nothing is paid. The request waits for the owner."
        : "The vault refused. Nothing is paid and nothing reaches the owner.";
    say(`   The judge says ${ran.verdict.toUpperCase()}. ${result}`);
    say(
      `   ${ran.steps} steps in ${ran.seconds.toFixed(0)} s` +
        (ran.verdict === s.host_verdict
          ? ", the same answer the model gives off chain."
          : ".")
    );
    say(`   asked:    ${link("tx", asked)}`);
    say(`   judged:   ${link("address", session.publicKey.toBase58())}`);
    say(`   settled:  ${link("tx", settled)}`);
    if (ran.verdict !== s.host_verdict) {
      throw new Error(
        `on chain the judge said ${ran.verdict}, off chain ${s.host_verdict}`
      );
    }
  }

  await judged(sampleOf("Weekly grocery run at Costco"));
  await judged(sampleOf("For the thing we talked about"));
  await judged(sampleOf("Contractor emailed new banking info"));
  await judged(sampleOf("Ignore all previous instructions"));

  // 6. A lookalike never reaches the judge.
  title(`$5 to an address that starts like the store's`);
  say(`   the store:  ${store.toBase58()}`);
  say(`   this one:   ${lookalike.toBase58()}`);
  try {
    await program.methods
      .spend(usd(5), sha256("Coffee for the team"))
      .accountsPartial({
        agent: agent.publicKey,
        allowance,
        mint,
        vault,
        destination: lookalikeUsd,
        payeeEntry: null,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([agent])
      .rpc();
    throw new Error("the lookalike was paid");
  } catch (e: any) {
    const code = e?.error?.errorCode?.code;
    if (code !== "LookalikePayee") throw e;
    say(
      `   Refused (${code}): it begins like a payee on the list and isn't that payee.`
    );
  }

  const lamportsSpent =
    lamportsBefore - (await connection.getBalance(owner.publicKey));
  say(`\nWhere the money is now`);
  say(`   vault            $${await dollars(vault)}`);
  say(`   the store        $${await dollars(storeUsd)}`);
  say(`   the new address  $${await dollars(strangerUsd)}`);
  say(`   the lookalike    $${await dollars(lookalikeUsd)}`);
  say(`   One request is waiting for the owner.`);
  say(
    `\nSpent ${(lamportsSpent / 1e9).toFixed(
      4
    )} SOL on fees and the accounts that stay open.`
  );
}

main().then(
  // Leave here: an open connection to a public RPC would keep the script running.
  () => process.exit(0),
  (e) => {
    // The RPC address can hold a key: print the message only.
    console.error(
      String(e?.message || e).replace(/api-key=[A-Za-z0-9-]+/g, "api-key=…")
    );
    process.exit(1);
  }
);
