/**
 * The check, shown on two ordinary wallets that hold the same money.
 *
 *   npx ts-node scripts/check-demo.ts                     a local validator on 127.0.0.1:8899
 *   npx ts-node scripts/check-demo.ts --cluster devnet    devnet (the check program must be deployed there)
 *
 * One wallet has saved rules with the check program: 0.02 SOL and $100 may leave it a
 * week, and a friend is a saved contact. Its transactions go out with the check around
 * them, the way a wallet app would send them. The other wallet has nothing. Both are asked
 * to sign the same five transactions:
 *
 *   1. $20 to the friend                                   both pay
 *   2. $20 to an address made to look like the friend's    only the plain wallet pays
 *   3. a permission for a stranger to spend its dollars    only the plain wallet grants it,
 *                                                          and the stranger then takes $200
 *   4. $150 to a stranger                                  over the checked wallet's limit
 *   5. a drainer's transaction: the token account with     the plain wallet is emptied
 *      every dollar in it, and nearly all the SOL
 *
 * Nothing is moved into a vault: both are plain wallets with one key each. The check runs
 * inside the transaction, so a refusal undoes all of it.
 *
 * Options: --url <rpc>, --helius (devnet through the Helius key in ~/.config/neuron/helius.env),
 * --keypair <file> (pays for everything; default ~/.config/neuron/<cluster>-deployer.json).
 */
import { AnchorProvider, BN, Wallet } from "@coral-xyz/anchor";
import {
  AuthorityType,
  createAccount,
  createApproveInstruction,
  createAssociatedTokenAccount,
  createMint,
  createSetAuthorityInstruction,
  createTransferInstruction,
  getAccount,
  mintTo,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { checkProgram, rulesPda, withCheck } from "../sdk/src";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { readKeypair } = require("../llm/chain.cjs");

const KEYS = path.join(os.homedir(), ".config/neuron");
const URLS: Record<string, string> = {
  localnet: "http://127.0.0.1:8899",
  devnet: "https://api.devnet.solana.com",
};
const WEEK = 7 * 24 * 60 * 60;
const SOL_EACH = 0.1; // what each wallet starts with
const SOL_LIMIT = 0.02;
const USD_EACH = 500;
const USD_LIMIT = 100;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? "" : v;
}

const usd = (n: number) => Math.round(n * 1_000_000);
const sol = (n: number) => Math.round(n * 1e9);
const say = (line = "") => console.log(line);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A key whose address ends like `key`'s: a multiple of 58^4 away, high up. */
function endsLike(key: PublicKey): PublicKey {
  const n = BigInt("0x" + Buffer.from(key.toBytes()).toString("hex"));
  const step = 58n ** 4n * 256n ** 28n;
  const moved = n >= step ? n - step : n + step;
  return new PublicKey(
    Buffer.from(moved.toString(16).padStart(64, "0"), "hex")
  );
}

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
  const payer: Keypair = readKeypair(
    arg("keypair") || path.join(KEYS, `${cluster}-deployer.json`)
  );
  const connection = new Connection(url, "confirmed");
  const provider = new AnchorProvider(connection, new Wallet(payer), {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program = checkProgram(provider);
  const link = (kind: "tx" | "address", id: string) =>
    `https://explorer.solana.com/${kind}/${id}?cluster=` +
    (cluster === "localnet"
      ? `custom&customUrl=${encodeURIComponent(URLS.localnet)}`
      : cluster);

  const deployed = await connection.getAccountInfo(program.programId);
  if (!deployed?.executable) {
    throw new Error(
      `the check program (${program.programId.toBase58()}) isn't deployed on ${cluster}`
    );
  }
  if (
    cluster === "localnet" &&
    (await connection.getBalance(payer.publicKey)) < 5e9
  ) {
    const signature = await connection.requestAirdrop(payer.publicKey, 20e9);
    await connection.confirmTransaction({
      signature,
      ...(await connection.getLatestBlockhash()),
    });
  }
  const lamportsAtStart = await connection.getBalance(payer.publicKey);
  if (lamportsAtStart < 0.5e9) {
    throw new Error(
      `${payer.publicKey.toBase58()} needs at least 0.5 SOL on ${cluster} ` +
        `(it has ${(lamportsAtStart / 1e9).toFixed(4)})`
    );
  }
  say(`${cluster}: paid for by ${payer.publicKey.toBase58()}`);
  say(`the check program: ${program.programId.toBase58()}`);

  // Everyone in the story. The lookalike has no key: nobody needs one to be paid.
  const checkedWallet = Keypair.generate();
  const plainWallet = Keypair.generate();
  const friend = Keypair.generate().publicKey;
  const stranger = Keypair.generate();
  const lookalike = endsLike(friend);

  const mint = await createMint(connection, payer, payer.publicKey, null, 6);
  const tokenAccount = (owner: PublicKey) =>
    createAccount(connection, payer, mint, owner, Keypair.generate());
  const friendUsd = await tokenAccount(friend);
  const lookalikeUsd = await tokenAccount(lookalike);
  const strangerUsd = await tokenAccount(stranger.publicKey);

  type Holder = { name: string; key: Keypair; usd: PublicKey };
  const holders: Holder[] = [];
  for (const [name, key] of [
    ["with the check", checkedWallet],
    ["without", plainWallet],
  ] as const) {
    await provider.sendAndConfirm(
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: key.publicKey,
          lamports: sol(SOL_EACH),
        })
      )
    );
    const account = await createAssociatedTokenAccount(
      connection,
      payer,
      mint,
      key.publicKey
    );
    await mintTo(connection, payer, mint, account, payer, usd(USD_EACH));
    holders.push({ name, key, usd: account });
  }
  const [guarded, plain] = holders;
  // The stranger pays its own fee when it uses the permission in step 3.
  await provider.sendAndConfirm(
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: stranger.publicKey,
        lamports: sol(0.01),
      })
    )
  );

  // The checked wallet's rules. The payer covers the deposit; the wallet signs.
  const rules = rulesPda(guarded.key.publicKey, program.programId);
  const setUp = await program.methods
    .initRules(guarded.key.publicKey, new BN(WEEK), new BN(sol(SOL_LIMIT)))
    .accountsPartial({
      wallet: guarded.key.publicKey,
      payer: payer.publicKey,
      rules,
      systemProgram: SystemProgram.programId,
    })
    .postInstructions([
      await program.methods
        .setTokenLimit(mint, new BN(usd(USD_LIMIT)))
        .accountsPartial({ authority: guarded.key.publicKey, rules })
        .instruction(),
      await program.methods
        .addContact(friend)
        .accountsPartial({ authority: guarded.key.publicKey, rules })
        .instruction(),
    ])
    .signers([guarded.key])
    .rpc();

  const short = (key: PublicKey) => {
    const s = key.toBase58();
    return `${s.slice(0, 4)}…${s.slice(-4)}`;
  };
  say(
    `\nTwo wallets, each with ${SOL_EACH} SOL and $${USD_EACH} of test dollars`
  );
  say(`   with the check   ${guarded.key.publicKey.toBase58()}`);
  say(`   without          ${plain.key.publicKey.toBase58()}`);
  say(
    `\nThe first one's rules: ${SOL_LIMIT} SOL and $${USD_LIMIT} may leave a week, ` +
      `and the friend (${short(friend)}) is a saved contact`
  );
  say(`   ${link("tx", setUp)}`);
  say(`   rules account ${link("address", rules.toBase58())}`);

  type Outcome = {
    ok: boolean;
    reason?: string;
    code?: string;
    signature: string;
    units: number;
  };
  /** Sends without trying it out first, so a refusal is the chain's own. */
  async function send(
    ixs: TransactionInstruction[],
    signer: Keypair
  ): Promise<Outcome> {
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash();
    const tx = new Transaction({
      feePayer: signer.publicKey,
      blockhash,
      lastValidBlockHeight,
    }).add(...ixs);
    tx.sign(signer);
    const raw = tx.serialize();
    const signature = await connection.sendRawTransaction(raw, {
      skipPreflight: true,
    });
    for (let i = 0; i < 240; i++) {
      const got = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (got?.meta) {
        const logs = (got.meta.logMessages ?? []).join("\n");
        const error =
          /Error Code: (\w+)\. Error Number: \d+\. Error Message: (.+?)\.?$/m.exec(
            logs
          );
        return {
          ok: got.meta.err === null,
          code: error?.[1],
          reason: error?.[2] ?? JSON.stringify(got.meta.err),
          signature,
          units: got.meta.computeUnitsConsumed ?? 0,
        };
      }
      // A public RPC can drop a transaction: send it again while it is still good.
      if (i % 20 === 19) {
        await connection
          .sendRawTransaction(raw, { skipPreflight: true })
          .catch(() => undefined);
      }
      await sleep(500);
    }
    throw new Error(`no record of ${signature} after two minutes`);
  }

  const dollars = async (account: PublicKey) =>
    (Number((await getAccount(connection, account)).amount) / 1e6).toFixed(2);
  const solOf = async (key: PublicKey) =>
    ((await connection.getBalance(key)) / 1e9).toFixed(4);

  let step = 0;
  /** Both wallets are asked to sign the same thing; the first one's goes out checked. */
  async function both(
    title: string,
    build: (from: Holder) => TransactionInstruction[]
  ): Promise<{ guarded: Outcome; plain: Outcome }> {
    say(`\n${++step}. ${title}`);
    const results: Outcome[] = [];
    for (const holder of holders) {
      const body = build(holder);
      const ixs =
        holder === guarded
          ? await withCheck(program, holder.key.publicKey, body)
          : body;
      const out = await send(ixs, holder.key);
      say(
        `   ${holder.name.padEnd(16)} ${
          out.ok ? "went through" : `REFUSED: ${out.reason}`
        }`
      );
      say(`   ${" ".repeat(16)} ${link("tx", out.signature)}`);
      results.push(out);
    }
    return { guarded: results[0], plain: results[1] };
  }
  const pay = (from: Holder, to: PublicKey, amount: number) =>
    createTransferInstruction(from.usd, to, from.key.publicKey, usd(amount));

  const first = await both("$20 to the friend", (w) => [pay(w, friendUsd, 20)]);
  say(
    `   The check added ${
      first.guarded.units - first.plain.units
    } compute units and nothing to the fee.`
  );

  say(`\n   The friend's address      ${friend.toBase58()}`);
  say(`   An address made to match  ${lookalike.toBase58()}`);
  await both(`$20 to the address made to look like the friend's`, (w) => [
    pay(w, lookalikeUsd, 20),
  ]);

  await both(
    `a permission for a stranger (${short(
      stranger.publicKey
    )}) to spend its dollars, the kind hidden in a "claim" button`,
    (w) => [
      createApproveInstruction(
        w.usd,
        stranger.publicKey,
        w.key.publicKey,
        usd(1_000_000)
      ),
    ]
  );
  // Later, with no signature from the wallet at all, the stranger uses it.
  for (const holder of holders) {
    const take = await send(
      [
        createTransferInstruction(
          holder.usd,
          strangerUsd,
          stranger.publicKey,
          usd(200)
        ),
      ],
      stranger
    );
    say(
      `   Later the stranger tries to take $200 from the wallet ${holder.name}: ` +
        (take.ok ? "it works" : "refused, it was never given the permission")
    );
    say(`   ${" ".repeat(16)} ${link("tx", take.signature)}`);
  }

  await both(`$150 to a stranger, more than $${USD_LIMIT} a week`, (w) => [
    pay(w, strangerUsd, 150),
  ]);

  const solBefore = {
    guarded: await connection.getBalance(guarded.key.publicKey),
    plain: await connection.getBalance(plain.key.publicKey),
  };
  const leave = sol(0.001); // a drainer leaves just enough for the fee
  await both(
    "a drainer's transaction: the token account with every dollar in it, and nearly all the SOL",
    (w) => [
      SystemProgram.transfer({
        fromPubkey: w.key.publicKey,
        toPubkey: stranger.publicKey,
        lamports: (w === guarded ? solBefore.guarded : solBefore.plain) - leave,
      }),
      createSetAuthorityInstruction(
        w.usd,
        w.key.publicKey,
        AuthorityType.AccountOwner,
        stranger.publicKey
      ),
    ]
  );

  say(`\nWhat each wallet holds now`);
  for (const holder of holders) {
    const account = await getAccount(connection, holder.usd);
    const own = account.owner.equals(holder.key.publicKey);
    say(
      `   ${holder.name.padEnd(16)} ${await solOf(
        holder.key.publicKey
      )} SOL, ` +
        (own
          ? `$${await dollars(holder.usd)}`
          : `$0.00 (its token account, with $${await dollars(
              holder.usd
            )} in it, now belongs to the stranger)`)
    );
  }
  say(`   the friend       $${await dollars(friendUsd)}`);
  say(`   the lookalike    $${await dollars(lookalikeUsd)}`);
  say(
    `   the stranger     ${await solOf(
      stranger.publicKey
    )} SOL, $${await dollars(strangerUsd)}`
  );

  const r = await program.account.walletRules.fetch(rules);
  say(
    `\nThe checked wallet's count for this week: $${(
      r.tokens[0].spent.toNumber() / 1e6
    ).toFixed(2)} of $${USD_LIMIT}, ${(r.solSpent.toNumber() / 1e9).toFixed(
      4
    )} of ${SOL_LIMIT} SOL, ${r.passed.toString()} transaction passed.`
  );
  say(
    `The check runs only when the app that signs puts it around the transaction. ` +
      `It stops a wallet being tricked into signing; it does not stop someone who has the key.`
  );
  const spent =
    lamportsAtStart - (await connection.getBalance(payer.publicKey));
  say(
    `\nThe payer spent ${(spent / 1e9).toFixed(
      4
    )} SOL, ${SOL_EACH} of it in each wallet.`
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
