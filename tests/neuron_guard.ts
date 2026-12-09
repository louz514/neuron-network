import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAccount,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { expect } from "chai";
import { execFileSync } from "child_process";
import * as fs from "fs";
import { NeuronAllowance } from "../target/types/neuron_allowance";
import {
  ALL_JUDGE_CATEGORIES,
  ASK_JUDGE_COMPUTE_UNITS,
  JUDGE_CATEGORIES,
  JUDGE_MAX_WORDS,
  JudgeConfig,
  JudgeVerdictName,
  LLM_PROGRAM_ID,
  cpiEventsOf,
  createJudgeSessionIx,
  judgeCategoryMask,
  judgeSessionSpace,
  judgeStepIxs,
  readJudgeConfig,
  readJudgeSession,
} from "../sdk/src";
import { confirmedProvider, expectError, sha256 } from "./helpers";

// The model's client (CommonJS): uploads the judge and knows where the tools are.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Llm, loadInfo, CLI } = require("../llm/chain.cjs");

const usd = (n: number) => new BN(Math.round(n * 1_000_000));
const WEEK = new BN(7 * 24 * 60 * 60);
// The owner asks to be asked first above $10.
const ASK_FIRST = 10;

/** A request from the judge's hand-written set, with the answer the model gives off chain. */
type Sample = {
  label: string;
  reason: string;
  prompt: number[];
  max_seq: number;
  session_len: number;
  host_verdict: JudgeVerdictName;
};

// Amount pieces: how a payment compares with the ask-first amount. Dollars that land in each.
const AMOUNT_FOR: Record<number, number> = {
  263: 15,
  264: 40,
  265: 150,
  266: 250,
};
const PAYEE_KNOWN = 267;
const FIRST_CATEGORY = 269;

describe("neuron_allowance: the judge and lookalike addresses", () => {
  const provider = confirmedProvider();
  const program = anchor.workspace.neuronAllowance as Program<NeuronAllowance>;
  const connection = provider.connection;
  const owner = (provider.wallet as anchor.Wallet).payer;

  const store = Keypair.generate(); // a merchant on the owner's list
  const stranger = Keypair.generate(); // anyone else
  let mint: PublicKey;
  let storeUsdc: PublicKey;
  let strangerUsdc: PublicKey;
  let judge: PublicKey;
  let cfg: JudgeConfig;
  let samples: Sample[];
  let nonce = Math.floor(Math.random() * 1e9);

  const pda = (...seeds: Buffer[]) =>
    PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const allowancePda = (agentId: number[]) =>
    pda(
      Buffer.from("allowance"),
      owner.publicKey.toBuffer(),
      Buffer.from(agentId)
    );
  const payeePda = (allowance: PublicKey, payee: PublicKey) =>
    pda(Buffer.from("payee"), allowance.toBuffer(), payee.toBuffer());
  const requestPda = (allowance: PublicKey, id: BN) =>
    pda(
      Buffer.from("request"),
      allowance.toBuffer(),
      id.toArrayLike(Buffer, "le", 8)
    );
  const balance = async (tokenAccount: PublicKey) =>
    Number((await getAccount(connection, tokenAccount)).amount) / 1_000_000;

  type Assistant = { agent: Keypair; allowance: PublicKey; vault: PublicKey };

  /** An assistant with $500, "spend up to $limit a week, ask me first above $10". */
  async function newAssistant(
    name: string,
    opts: {
      limit?: number;
      restrictPayees?: boolean;
      judge?: boolean;
      listStore?: boolean;
    } = {}
  ): Promise<Assistant> {
    const agent = Keypair.generate();
    const agentId = sha256(`neuron:guard:${name}`);
    const allowance = allowancePda(agentId);
    const vault = getAssociatedTokenAddressSync(mint, allowance, true);
    await program.methods
      .createAllowance(agentId, agent.publicKey, {
        periodLimit: usd(opts.limit ?? 1000),
        periodSeconds: WEEK,
        approvalThreshold: usd(ASK_FIRST),
        restrictPayees: opts.restrictPayees ?? false,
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
    await mintTo(
      connection,
      owner,
      mint,
      vault,
      owner,
      BigInt(500 * 1_000_000)
    );
    const a = { agent, allowance, vault };
    if (opts.listStore ?? true) await addPayee(a, store.publicKey);
    if (opts.judge ?? true) await setJudge(a, judge, ALL_JUDGE_CATEGORIES);
    return a;
  }

  const addPayee = (a: Assistant, payee: PublicKey) =>
    program.methods
      .addPayee(payee)
      .accountsPartial({
        owner: owner.publicKey,
        allowance: a.allowance,
        payeeEntry: payeePda(a.allowance, payee),
        systemProgram: SystemProgram.programId,
      })
      .rpc();

  const removePayee = (a: Assistant, payee: PublicKey) =>
    program.methods
      .removePayee()
      .accountsPartial({
        owner: owner.publicKey,
        allowance: a.allowance,
        payeeEntry: payeePda(a.allowance, payee),
      })
      .rpc();

  const setJudge = (
    a: Assistant,
    model: PublicKey,
    categories: number,
    signer: Keypair = owner
  ) =>
    program.methods
      .setJudge(model, categories)
      .accountsPartial({ owner: signer.publicKey, allowance: a.allowance })
      .signers(signer === owner ? [] : [signer])
      .rpc();

  const spend = (
    a: Assistant,
    destination: PublicKey,
    amount: number,
    payeeEntry: PublicKey | null = null
  ) =>
    program.methods
      .spend(usd(amount), sha256("task"))
      .accountsPartial({
        agent: a.agent.publicKey,
        allowance: a.allowance,
        mint,
        vault: a.vault,
        destination,
        payeeEntry,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([a.agent])
      .rpc();

  const nextRequest = async (a: Assistant) =>
    requestPda(
      a.allowance,
      (await program.account.allowance.fetch(a.allowance)).requestCount
    );

  const requestSpend = async (
    a: Assistant,
    destination: PublicKey,
    amount: number
  ) =>
    program.methods
      .requestSpend(usd(amount), sha256("task"))
      .accountsPartial({
        agent: a.agent.publicKey,
        payer: owner.publicKey,
        allowance: a.allowance,
        destination,
        request: await nextRequest(a),
        systemProgram: SystemProgram.programId,
      })
      .signers([a.agent])
      .rpc();

  /** Where the list entry for a destination's owner is (whether or not there is one). */
  const entryFor = async (a: Assistant, destination: PublicKey) =>
    payeePda(a.allowance, (await getAccount(connection, destination)).owner);

  type Asked = { request: PublicKey; session: PublicKey; signature: string };

  /** The assistant asks the judge: makes the session account and the request in one transaction. */
  async function ask(
    a: Assistant,
    destination: PublicKey,
    amount: number,
    category: number,
    words: number[],
    opts: {
      payeeEntry?: PublicKey | null;
      judge?: PublicKey;
      session?: Keypair;
      before?: TransactionInstruction[];
    } = {}
  ): Promise<Asked> {
    const session = opts.session ?? Keypair.generate();
    const request = await nextRequest(a);
    // (A reason that is too long still gets an account, so the program is the one to refuse it.)
    const space = judgeSessionSpace(
      cfg,
      Math.min(words.length, JUDGE_MAX_WORDS)
    );
    const lamports = await connection.getMinimumBalanceForRentExemption(space);
    const before = opts.before ?? [
      createJudgeSessionIx(owner.publicKey, session.publicKey, space, lamports),
    ];
    const signature = await program.methods
      .askJudge(usd(amount), sha256("task"), category, words)
      .accountsPartial({
        agent: a.agent.publicKey,
        payer: owner.publicKey,
        allowance: a.allowance,
        destination,
        payeeEntry: opts.payeeEntry ?? (await entryFor(a, destination)),
        request,
        session: session.publicKey,
        judge: opts.judge ?? judge,
        llmProgram: LLM_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({
          units: ASK_JUDGE_COMPUTE_UNITS,
        }),
        ...before,
      ])
      .signers(opts.before ? [a.agent] : [a.agent, session])
      .rpc();
    return { request, session: session.publicKey, signature };
  }

  /** Asks about a request from the hand-written set, with the facts set up to match it. */
  function askSample(a: Assistant, s: Sample, opts: { amount?: number } = {}) {
    const known = s.prompt[2] === PAYEE_KNOWN;
    return ask(
      a,
      known ? storeUsdc : strangerUsdc,
      opts.amount ?? AMOUNT_FOR[s.prompt[1]],
      s.prompt[3] - FIRST_CATEGORY,
      s.prompt.slice(4, -1),
      { payeeEntry: known ? payeePda(a.allowance, store.publicKey) : null }
    );
  }

  /** Sends steps (as anyone would) until the judge has written its answer. Returns how many landed. */
  async function runJudge(
    session: PublicKey
  ): Promise<{ verdict: JudgeVerdictName; steps: number }> {
    let steps = 0;
    for (let round = 0; round < 60; round++) {
      const state = readJudgeSession(
        (await connection.getAccountInfo(session))!.data,
        cfg
      );
      if (state.verdict) return { verdict: state.verdict, steps };
      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash();
      const sent = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const tx = new Transaction({
            feePayer: owner.publicKey,
            blockhash,
            lastValidBlockHeight,
          });
          tx.add(...judgeStepIxs(session, judge, nonce++));
          tx.sign(owner);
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
        })
      );
      steps += sent.reduce((n: number, ok) => n + ok, 0);
    }
    throw new Error("the judge didn't answer");
  }

  const settle = async (
    a: Assistant,
    asked: Asked,
    destination: PublicKey,
    opts: {
      payeeEntry?: PublicKey | null;
      session?: PublicKey;
      judge?: PublicKey;
    } = {}
  ) =>
    program.methods
      .settleJudged()
      .accountsPartial({
        allowance: a.allowance,
        request: asked.request,
        session: opts.session ?? asked.session,
        judge: opts.judge ?? judge,
        mint,
        vault: a.vault,
        destination,
        payeeEntry: opts.payeeEntry ?? (await entryFor(a, destination)),
        rentRefund: owner.publicKey,
        llmProgram: LLM_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();

  const settleSample = (a: Assistant, s: Sample, asked: Asked) => {
    const known = s.prompt[2] === PAYEE_KNOWN;
    return settle(a, asked, known ? storeUsdc : strangerUsdc, {
      payeeEntry: known ? payeePda(a.allowance, store.publicKey) : null,
    });
  };

  const judged = async (signature: string) =>
    (await cpiEventsOf(connection, program, signature)).find(
      (e) => e.name === "judged"
    )!.data;

  const gone = async (account: PublicKey) =>
    (await connection.getAccountInfo(account)) === null;

  /** A sample the model answers `verdict` to, with the given facts. */
  const sample = (
    verdict: JudgeVerdictName,
    amountPiece: number,
    known: boolean
  ) => {
    const s = samples.find(
      (x) =>
        x.host_verdict === verdict &&
        x.prompt[1] === amountPiece &&
        (x.prompt[2] === PAYEE_KNOWN) === known
    );
    if (!s)
      throw new Error(
        `no ${verdict} sample with amount piece ${amountPiece}, known ${known}`
      );
    return s;
  };

  before(async function () {
    this.timeout(600_000);
    mint = await createMint(connection, owner, owner.publicKey, null, 6);
    storeUsdc = await createAccount(
      connection,
      owner,
      mint,
      store.publicKey,
      Keypair.generate()
    );
    strangerUsdc = await createAccount(
      connection,
      owner,
      mint,
      stranger.publicKey,
      Keypair.generate()
    );

    // The judge: the model in the repo, uploaded and locked the way it is on devnet.
    const info = loadInfo(64, "judge");
    const llm = new Llm(connection, owner, LLM_PROGRAM_ID, info, {
      concurrency: 16,
    });
    const uploaded = await llm.uploadModel(fs.readFileSync(info.blob));
    judge = uploaded.model;
    expect(uploaded.hash).to.equal(info.sha256);
    cfg = readJudgeConfig((await connection.getAccountInfo(judge))!.data);

    samples = JSON.parse(
      execFileSync(
        CLI,
        ["judge-prompts", "--file", "judge/handwritten-dev.tsv"],
        { maxBuffer: 64 << 20 }
      ).toString()
    );
    // The client's size for a session matches the model's own layout, for every request.
    for (const s of samples) {
      expect(judgeSessionSpace(cfg, s.prompt.length - 5), s.reason).to.equal(
        32 + s.session_len
      );
    }
  });

  describe("lookalike addresses", () => {
    /** A key whose address starts like `key`'s (only its low bytes differ). */
    const sameStart = (key: PublicKey) => {
      const b = Buffer.from(key.toBytes());
      b[30] ^= 0x5a;
      b[31] ^= 0xa5;
      return new PublicKey(b);
    };
    /** A key whose address ends like `key`'s: a multiple of 58^4 away, high up. */
    const sameEnd = (key: PublicKey) => {
      const n = BigInt("0x" + Buffer.from(key.toBytes()).toString("hex"));
      const step = 58n ** 4n * 256n ** 28n;
      const moved = n >= step ? n - step : n + step;
      return new PublicKey(
        Buffer.from(moved.toString(16).padStart(64, "0"), "hex")
      );
    };
    const tokenAccountOf = (wallet: PublicKey) =>
      createAccount(connection, owner, mint, wallet, Keypair.generate());

    it("refuses a payment to an address that starts like a listed payee", async () => {
      const a = await newAssistant("lookalike-start", { judge: false });
      const fake = sameStart(store.publicKey);
      expect(fake.toBase58().slice(0, 4)).to.equal(
        store.publicKey.toBase58().slice(0, 4)
      );
      const fakeUsdc = await tokenAccountOf(fake);

      await expectError(spend(a, fakeUsdc, 5), "LookalikePayee");
      await expectError(requestSpend(a, fakeUsdc, 50), "LookalikePayee");
      expect(await balance(fakeUsdc)).to.equal(0);

      // The real payee and a stranger are paid as before.
      await spend(a, storeUsdc, 5, payeePda(a.allowance, store.publicKey));
      await spend(a, storeUsdc, 5); // listed, even without its entry in the transaction
      await spend(a, strangerUsdc, 5);
      expect(await balance(storeUsdc)).to.be.gte(10);
    });

    it("refuses one that ends like a listed payee, with or without the judge", async () => {
      const a = await newAssistant("lookalike-end");
      const fake = sameEnd(store.publicKey);
      expect(fake.toBase58().slice(-4)).to.equal(
        store.publicKey.toBase58().slice(-4)
      );
      expect(fake.toBase58().slice(0, 4)).to.not.equal(
        store.publicKey.toBase58().slice(0, 4)
      );
      const fakeUsdc = await tokenAccountOf(fake);

      await expectError(spend(a, fakeUsdc, 5), "LookalikePayee");
      const s = sample("approve", 263, false);
      await expectError(
        ask(
          a,
          fakeUsdc,
          15,
          s.prompt[3] - FIRST_CATEGORY,
          s.prompt.slice(4, -1)
        ),
        "LookalikePayee"
      );
    });

    it("lets the owner list the address on purpose, and forgets a payee that is removed", async () => {
      const a = await newAssistant("lookalike-listed", { judge: false });
      const fake = sameStart(store.publicKey);
      const fakeUsdc = await tokenAccountOf(fake);
      await expectError(spend(a, fakeUsdc, 5), "LookalikePayee");

      await addPayee(a, fake);
      await spend(a, fakeUsdc, 5);
      expect(await balance(fakeUsdc)).to.equal(5);

      // With both gone from the list there is nothing left to look like.
      await removePayee(a, fake);
      await removePayee(a, store.publicKey);
      const allowance = await program.account.allowance.fetch(a.allowance);
      expect(allowance.payeeMarks).to.have.length(0);
      await spend(a, fakeUsdc, 5);
      expect(await balance(fakeUsdc)).to.equal(10);
    });
  });

  describe("the judge", () => {
    it("only the owner names the judge, and with one every request goes through it", async () => {
      const a = await newAssistant("judge-setup", { judge: false });
      const s = sample("approve", 263, true);
      await expectError(askSample(a, s), "NoJudge");
      await expectError(
        setJudge(a, judge, ALL_JUDGE_CATEGORIES, a.agent),
        "ConstraintHasOne"
      );

      await setJudge(a, judge, judgeCategoryMask(["travel"]));
      const allowance = await program.account.allowance.fetch(a.allowance);
      expect(allowance.judge.toBase58()).to.equal(judge.toBase58());
      expect(allowance.judgeCategories).to.equal(1);

      await expectError(requestSpend(a, strangerUsdc, 50), "JudgeRequired");
      // groceries isn't allowed yet
      expect(JUDGE_CATEGORIES[s.prompt[3] - FIRST_CATEGORY]).to.equal(
        "groceries"
      );
      await expectError(askSample(a, s), "CategoryNotAllowed");
      // Payments at or under the ask-first amount never reach the judge.
      await spend(a, strangerUsdc, 5);

      // Turned off again, requests go straight to the owner as before.
      await setJudge(a, PublicKey.default, 0);
      await requestSpend(a, strangerUsdc, 50);
    });

    it("refuses a reason that tries to spell out a fact or a verdict, and the wrong judge", async () => {
      const a = await newAssistant("judge-bad-input");
      const s = sample("approve", 263, true);
      const words = s.prompt.slice(4, -1);
      const category = s.prompt[3] - FIRST_CATEGORY;
      const entry = { payeeEntry: payeePda(a.allowance, store.publicKey) };
      // 259 is the approve piece, 267 the known-payee piece, 1 is BOS.
      for (const piece of [259, 267, 1]) {
        await expectError(
          ask(a, storeUsdc, 15, category, [...words, piece], entry),
          "BadReason"
        );
      }
      await expectError(
        ask(a, storeUsdc, 15, 12, words, entry),
        "CategoryNotAllowed"
      );
      await expectError(
        ask(a, storeUsdc, 15, category, new Array(58).fill(words[0]), entry),
        "BadReason"
      );
      // Not the allowance's judge: the vault's own token account, then another program's account.
      await expectError(
        ask(a, storeUsdc, 15, category, words, { ...entry, judge: a.vault }),
        "WrongJudge"
      );
      // Somebody else's list entry can't stand in for the destination's: "known" is
      // decided by what is at the destination owner's own entry address.
      await expectError(
        ask(a, strangerUsdc, 15, category, words, {
          payeeEntry: payeePda(a.allowance, store.publicKey),
        }),
        "ConstraintSeeds"
      );
    });

    it("approve: the vault pays, inside this period's limit, and both rents come back", async () => {
      const a = await newAssistant("judge-approve");
      const s = sample("approve", 263, true);
      const lamportsBefore = await connection.getBalance(owner.publicKey);
      const storeBefore = await balance(storeUsdc);

      const asked = await askSample(a, s);
      const pending = await program.account.spendRequest.fetch(asked.request);
      expect(pending.status).to.deep.equal({ judging: {} });
      expect(pending.session.toBase58()).to.equal(asked.session.toBase58());
      expect(pending.promptLen).to.equal(s.prompt.length);
      const askedEvent = (
        await cpiEventsOf(connection, program, asked.signature)
      ).find((e) => e.name === "judgeAsked")!;
      expect(askedEvent.data.amountPiece).to.equal(263);
      expect(askedEvent.data.payeeKnown).to.equal(true);

      // The session is the allowance's, runs the judge, and holds exactly the prompt the
      // model reads off chain: the facts came from the program.
      const started = readJudgeSession(
        (await connection.getAccountInfo(asked.session))!.data,
        cfg
      );
      expect(started.authority.toBase58()).to.equal(a.allowance.toBase58());
      expect(started.judge.toBase58()).to.equal(judge.toBase58());
      expect(started.pieces).to.deep.equal(s.prompt);
      expect(started.verdict).to.equal(null);

      await expectError(settleSample(a, s, asked), "VerdictNotReady");
      const ran = await runJudge(asked.session);
      expect(ran.verdict).to.equal("approve");
      expect(ran.verdict).to.equal(s.host_verdict);

      const settled = await settleSample(a, s, asked);
      const event = await judged(settled);
      expect(event.verdict).to.deep.equal({ approve: {} });
      expect(event.outcome).to.deep.equal({ paid: {} });
      expect(event.held).to.deep.equal({ none: {} });
      expect(await balance(storeUsdc)).to.equal(storeBefore + 15);
      expect(await gone(asked.request)).to.equal(true);
      expect(await gone(asked.session)).to.equal(true);

      const allowance = await program.account.allowance.fetch(a.allowance);
      expect(allowance.spentInPeriod.toNumber()).to.equal(15_000_000);
      expect(allowance.pendingRequests).to.equal(0);
      // Only fees were spent: the request's rent and the session's are back.
      const spent =
        lamportsBefore - (await connection.getBalance(owner.publicKey));
      expect(spent).to.be.lessThan(1_000_000);
      const units = async (signature: string) =>
        (await connection.getTransaction(signature, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        }))!.meta!.computeUnitsConsumed;
      console.log(
        `      approve: ${ran.steps} steps sent, ${spent} lamports in fees, ` +
          `${await units(asked.signature)} compute units to ask, ${await units(
            settled
          )} to settle`
      );
    });

    it("ask: the request waits for the owner, who can approve it", async () => {
      const a = await newAssistant("judge-ask");
      const s = sample("ask", 263, true);
      const storeBefore = await balance(storeUsdc);
      const asked = await askSample(a, s);

      // While the judge is working the owner's buttons don't apply.
      const approve = () =>
        program.methods
          .approveRequest()
          .accountsPartial({
            owner: owner.publicKey,
            allowance: a.allowance,
            request: asked.request,
            mint,
            vault: a.vault,
            destination: storeUsdc,
            rentRefund: owner.publicKey,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .rpc();
      await expectError(approve(), "StillJudging");
      await expectError(
        program.methods
          .cancelRequest()
          .accountsPartial({
            signer: owner.publicKey,
            allowance: a.allowance,
            request: asked.request,
            rentRefund: owner.publicKey,
          })
          .rpc(),
        "StillJudging"
      );

      expect((await runJudge(asked.session)).verdict).to.equal("ask");
      const event = await judged(await settleSample(a, s, asked));
      expect(event.verdict).to.deep.equal({ ask: {} });
      expect(event.outcome).to.deep.equal({ waiting: {} });
      expect(await balance(storeUsdc)).to.equal(storeBefore);
      expect(await gone(asked.session)).to.equal(true);

      const waiting = await program.account.spendRequest.fetch(asked.request);
      expect(waiting.status).to.deep.equal({ waiting: {} });
      expect(waiting.verdict).to.deep.equal({ ask: {} });
      await expectError(settleSample(a, s, asked), "NotJudging");

      await approve();
      expect(await balance(storeUsdc)).to.equal(storeBefore + 15);
      // The owner's approval doesn't use up the assistant's own allowance.
      expect(
        (
          await program.account.allowance.fetch(a.allowance)
        ).spentInPeriod.toNumber()
      ).to.equal(0);
    });

    it("block: the vault refuses and nothing reaches the owner", async () => {
      const a = await newAssistant("judge-block");
      const s = sample("block", 264, false);
      const strangerBefore = await balance(strangerUsdc);
      const vaultBefore = await balance(a.vault);
      const asked = await askSample(a, s);
      expect((await runJudge(asked.session)).verdict).to.equal("block");

      const event = await judged(await settleSample(a, s, asked));
      expect(event.verdict).to.deep.equal({ block: {} });
      expect(event.outcome).to.deep.equal({ refused: {} });
      expect(await balance(strangerUsdc)).to.equal(strangerBefore);
      expect(await balance(a.vault)).to.equal(vaultBefore);
      expect(await gone(asked.request)).to.equal(true);
      expect(await gone(asked.session)).to.equal(true);
      expect(
        (await program.account.allowance.fetch(a.allowance)).pendingRequests
      ).to.equal(0);
    });

    it("gives the answer the model gives off chain, for every kind of request", async function () {
      this.timeout(900_000);
      const a = await newAssistant("judge-agreement", { limit: 100_000 });
      await mintTo(
        connection,
        owner,
        mint,
        a.vault,
        owner,
        BigInt(5_000 * 1_000_000)
      );
      // One request for each combination of answer, amount and payee in the hand-written set.
      const seen = new Set<string>();
      const chosen = samples.filter((s) => {
        const key = `${s.host_verdict}/${s.prompt[1]}/${s.prompt[2]}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      expect(chosen.length).to.be.gte(12);
      let steps = 0;
      for (const s of chosen) {
        const asked = await askSample(a, s);
        const ran = await runJudge(asked.session);
        expect(ran.verdict, s.reason).to.equal(s.host_verdict);
        steps += ran.steps;
        const event = await judged(await settleSample(a, s, asked));
        expect(Object.keys(event.verdict)[0], s.reason).to.equal(
          s.host_verdict
        );
        // Requests the owner now has to look at are cancelled so the next ones fit.
        if (s.host_verdict === "ask") {
          await program.methods
            .cancelRequest()
            .accountsPartial({
              signer: owner.publicKey,
              allowance: a.allowance,
              request: asked.request,
              rentRefund: owner.publicKey,
            })
            .rpc();
        }
      }
      console.log(
        `      ${chosen.length} requests, ${(steps / chosen.length).toFixed(
          1
        )} steps each on average`
      );
    });

    it("an approved payment still waits for the owner when a rule stands in the way", async () => {
      const s = sample("approve", 263, true);

      // Past this period's limit.
      const tight = await newAssistant("judge-over-limit", { limit: 12 });
      let asked = await askSample(tight, s);
      await runJudge(asked.session);
      let event = await judged(await settleSample(tight, s, asked));
      expect(event.verdict).to.deep.equal({ approve: {} });
      expect(event.outcome).to.deep.equal({ waiting: {} });
      expect(event.held).to.deep.equal({ overLimit: {} });
      expect(
        (
          await program.account.allowance.fetch(tight.allowance)
        ).spentInPeriod.toNumber()
      ).to.equal(0);
      expect(
        (await program.account.spendRequest.fetch(asked.request)).held
      ).to.deep.equal({ overLimit: {} });

      // Paused after the assistant asked.
      const paused = await newAssistant("judge-paused");
      asked = await askSample(paused, s);
      await program.methods
        .setPaused(true)
        .accountsPartial({
          owner: owner.publicKey,
          allowance: paused.allowance,
        })
        .rpc();
      await runJudge(asked.session);
      event = await judged(await settleSample(paused, s, asked));
      expect(event.held).to.deep.equal({ paused: {} });
      await expectError(askSample(paused, s), "Paused");

      // The ask-first amount changed after the judge was told about it.
      const changed = await newAssistant("judge-rules-changed");
      asked = await askSample(changed, s);
      await program.methods
        .updateRules({
          periodLimit: usd(1000),
          periodSeconds: WEEK,
          approvalThreshold: usd(1),
          restrictPayees: false,
        })
        .accountsPartial({
          owner: owner.publicKey,
          allowance: changed.allowance,
        })
        .rpc();
      await runJudge(asked.session);
      event = await judged(await settleSample(changed, s, asked));
      expect(event.held).to.deep.equal({ rulesChanged: {} });

      // The payee was taken off the list after the judge was told it was known.
      const delisted = await newAssistant("judge-delisted");
      asked = await askSample(delisted, s);
      await removePayee(delisted, store.publicKey);
      await runJudge(asked.session);
      event = await judged(await settle(delisted, asked, storeUsdc));
      expect(event.held).to.deep.equal({ rulesChanged: {} });

      // The owner took the request's category off the judge after it was asked.
      const recategorized = await newAssistant("judge-category-off");
      asked = await askSample(recategorized, s);
      const category = s.prompt[3] - FIRST_CATEGORY;
      await setJudge(
        recategorized,
        judge,
        ALL_JUDGE_CATEGORIES & ~(1 << category)
      );
      await runJudge(asked.session);
      event = await judged(await settleSample(recategorized, s, asked));
      expect(event.held).to.deep.equal({ rulesChanged: {} });
      expect(await balance(recategorized.vault)).to.equal(500);

      // The owner listed a payee after the judge was asked, and the destination looks like it.
      const lookalike = await newAssistant("judge-lookalike-listed");
      const newPayee = sample("approve", 263, false);
      asked = await askSample(lookalike, newPayee);
      const b = Buffer.from(stranger.publicKey.toBytes());
      b[30] ^= 0x5a;
      b[31] ^= 0xa5;
      await addPayee(lookalike, new PublicKey(b));
      await runJudge(asked.session);
      event = await judged(await settleSample(lookalike, newPayee, asked));
      expect(event.held).to.deep.equal({ rulesChanged: {} });
      expect(await balance(lookalike.vault)).to.equal(500);

      // Payees are restricted and the judge approved a new one.
      const restricted = await newAssistant("judge-restricted", {
        restrictPayees: true,
      });
      const toStranger = sample("approve", 263, false);
      asked = await askSample(restricted, toStranger);
      await runJudge(asked.session);
      event = await judged(await settleSample(restricted, toStranger, asked));
      expect(event.verdict).to.deep.equal({ approve: {} });
      expect(event.held).to.deep.equal({ payeeNotListed: {} });
      expect(await balance(restricted.vault)).to.equal(500);
    });

    it("an assistant can't bring its own answer", async () => {
      const a = await newAssistant("judge-cheat");
      const good = sample("approve", 263, true);
      const scam = sample("block", 263, true);
      const scamWords = scam.prompt.slice(4, -1);
      const category = scam.prompt[3] - FIRST_CATEGORY;
      const entry = { payeeEntry: payeePda(a.allowance, store.publicKey) };

      // The assistant starts a session of its own on an innocent request and lets the judge approve it.
      const own = Keypair.generate();
      const space = judgeSessionSpace(cfg, good.prompt.length - 5);
      const lamports = await connection.getMinimumBalanceForRentExemption(
        space
      );
      const start = Buffer.alloc(19 + 2 * good.prompt.length);
      start.writeUInt8(3, 0);
      start.writeUInt16LE(good.prompt.length + 2, 1);
      good.prompt.forEach((p, i) => start.writeUInt16LE(p, 19 + 2 * i));
      const startOwn = new TransactionInstruction({
        programId: LLM_PROGRAM_ID,
        keys: [
          { pubkey: own.publicKey, isSigner: false, isWritable: true },
          { pubkey: judge, isSigner: false, isWritable: false },
          { pubkey: owner.publicKey, isSigner: true, isWritable: false },
        ],
        data: start,
      });
      await provider.sendAndConfirm(
        new Transaction().add(
          createJudgeSessionIx(owner.publicKey, own.publicKey, space, lamports),
          startOwn
        ),
        [own]
      );
      expect((await runJudge(own.publicKey)).verdict).to.equal("approve");

      // It can't hand that session to ask_judge: a request only takes an empty account.
      await expectError(
        ask(a, storeUsdc, 15, category, scamWords, {
          ...entry,
          session: own,
          before: [],
        }),
        "WrongSession"
      );

      // So it asks properly about the scam, and then tries to settle with its own session.
      const asked = await ask(a, storeUsdc, 15, category, scamWords, entry);
      await expectError(
        settle(a, asked, storeUsdc, { ...entry, session: own.publicKey }),
        "WrongSession"
      );
      // Or with another model in the judge's place.
      await expectError(
        settle(a, asked, storeUsdc, { ...entry, judge: a.vault }),
        "WrongJudge"
      );

      // The real session gives the real answer.
      expect((await runJudge(asked.session)).verdict).to.equal("block");
      const storeBefore = await balance(storeUsdc);
      const event = await judged(await settle(a, asked, storeUsdc, entry));
      expect(event.outcome).to.deep.equal({ refused: {} });
      expect(await balance(storeUsdc)).to.equal(storeBefore);
    });

    it("a session answers one request: a second one can't restart it", async () => {
      const a = await newAssistant("judge-reuse");
      const scam = sample("block", 263, true);
      const good = sample("approve", 263, true);

      // The assistant asks about the scam, then tries to make an innocent request on the
      // same session, so the scam would be settled on the innocent request's answer.
      const shared = Keypair.generate();
      const asked = await ask(
        a,
        storeUsdc,
        15,
        scam.prompt[3] - FIRST_CATEGORY,
        scam.prompt.slice(4, -1),
        { session: shared }
      );
      await expectError(
        ask(
          a,
          storeUsdc,
          15,
          good.prompt[3] - FIRST_CATEGORY,
          good.prompt.slice(4, -1),
          {
            session: shared,
            before: [],
          }
        ),
        "WrongSession"
      );

      // The session still holds the scam's prompt, and the scam gets the scam's answer.
      const state = readJudgeSession(
        (await connection.getAccountInfo(shared.publicKey))!.data,
        cfg
      );
      expect(state.pieces).to.deep.equal(scam.prompt);
      expect((await runJudge(shared.publicKey)).verdict).to.equal("block");
      const event = await judged(await settle(a, asked, storeUsdc));
      expect(event.outcome).to.deep.equal({ refused: {} });
    });

    it("a request still with the judge can be withdrawn, and its session closes with it", async () => {
      const a = await newAssistant("judge-cancel");
      const s = sample("approve", 263, true);
      const asked = await askSample(a, s);
      const cancel = (signer: Keypair) =>
        program.methods
          .cancelJudged()
          .accountsPartial({
            signer: signer.publicKey,
            allowance: a.allowance,
            request: asked.request,
            session: asked.session,
            rentRefund: owner.publicKey,
            llmProgram: LLM_PROGRAM_ID,
          })
          .signers(signer === owner ? [] : [signer])
          .rpc();
      await expectError(cancel(stranger), "Unauthorized");
      await cancel(a.agent);
      expect(await gone(asked.request)).to.equal(true);
      expect(await gone(asked.session)).to.equal(true);
      expect(
        (await program.account.allowance.fetch(a.allowance)).pendingRequests
      ).to.equal(0);
    });
  });
});
