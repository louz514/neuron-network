import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import {
  AuthorityType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAccount,
  createApproveInstruction,
  createAssociatedTokenAccount,
  createAssociatedTokenAccountInstruction,
  createCloseAccountInstruction,
  createMint,
  createMintToInstruction,
  createRevokeInstruction,
  createSetAuthorityInstruction,
  createTransferInstruction,
  createWrappedNativeAccount,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
} from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { expect } from "chai";
import { NeuronCheck } from "../target/types/neuron_check";
import { checkedAccounts, priorityFee, rulesPda, withCheck } from "../sdk/src";
import { confirmedProvider, expectError } from "./helpers";

const usd = (n: number) => Math.round(n * 1_000_000);
const sol = (n: number) => Math.round(n * LAMPORTS_PER_SOL);
const WEEK = 7 * 24 * 60 * 60;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("neuron_check: a wallet's rules on its own transactions", () => {
  const provider = confirmedProvider();
  const program = anchor.workspace.neuronCheck as Program<NeuronCheck>;
  const connection = provider.connection;
  const payer = (provider.wallet as anchor.Wallet).payer;

  const friend = Keypair.generate(); // a saved contact
  const attacker = Keypair.generate();
  let mint: PublicKey; // test dollars
  let friendUsd: PublicKey;
  let attackerUsd: PublicKey;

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

  type Outcome = {
    err: unknown;
    logs: string[];
    units: number;
    signature: string;
  };

  /**
   * Sends a transaction signed by `signers` (the first pays) without trying it out first,
   * so a refusal is the chain's own. Returns what happened.
   */
  async function run(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    table?: AddressLookupTableAccount
  ): Promise<Outcome> {
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash();
    let raw: Uint8Array;
    if (table) {
      const tx = new VersionedTransaction(
        new TransactionMessage({
          payerKey: signers[0].publicKey,
          recentBlockhash: blockhash,
          instructions: ixs,
        }).compileToV0Message([table])
      );
      tx.sign(signers);
      raw = tx.serialize();
    } else {
      const tx = new Transaction({
        feePayer: signers[0].publicKey,
        blockhash,
        lastValidBlockHeight,
      }).add(...ixs);
      tx.sign(...signers);
      raw = tx.serialize();
    }
    const signature = await connection.sendRawTransaction(raw, {
      skipPreflight: true,
    });
    // Asked for directly: waiting on a notification can miss a refused transaction.
    for (let i = 0; i < 300; i++) {
      const tx = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (tx?.meta) {
        return {
          err: tx.meta.err,
          logs: tx.meta.logMessages ?? [],
          units: tx.meta.computeUnitsConsumed ?? 0,
          signature,
        };
      }
      await sleep(200);
    }
    throw new Error(`no record of ${signature}`);
  }

  async function passes(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    table?: AddressLookupTableAccount
  ) {
    const out = await run(ixs, signers, table);
    expect(out.err, out.logs.join("\n")).to.equal(null);
    return out;
  }

  /** The chain refused the transaction, and `code` is why. */
  async function refused(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    code: string,
    table?: AddressLookupTableAccount
  ) {
    const out = await run(ixs, signers, table);
    expect(out.err, "the transaction went through").to.not.equal(null);
    expect(out.logs.join("\n")).to.include(`Error Code: ${code}.`);
    return out;
  }

  const lamports = (key: PublicKey) => connection.getBalance(key, "confirmed");
  const tokens = async (account: PublicKey, tokenProgram = TOKEN_PROGRAM_ID) =>
    Number(
      (await getAccount(connection, account, "confirmed", tokenProgram)).amount
    );
  const rulesOf = (wallet: PublicKey) =>
    program.account.walletRules.fetch(rulesPda(wallet, program.programId));

  type Guarded = { wallet: Keypair; authority: Keypair; usd: PublicKey };

  /**
   * A wallet with 3 SOL and $500, and rules: 1 SOL and $100 may leave a week, `friend` is
   * a saved contact. `authority` (by default the wallet itself) is who can change them.
   */
  async function newWallet(
    opts: {
      authority?: Keypair;
      periodSeconds?: number;
      solLimit?: number;
      rules?: boolean;
    } = {}
  ): Promise<Guarded> {
    const wallet = Keypair.generate();
    const authority = opts.authority ?? wallet;
    await provider.sendAndConfirm(
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: wallet.publicKey,
          lamports: sol(3),
        })
      )
    );
    const usdAccount = await createAssociatedTokenAccount(
      connection,
      payer,
      mint,
      wallet.publicKey
    );
    await mintTo(connection, payer, mint, usdAccount, payer, usd(500));
    if (opts.rules !== false) {
      const rules = rulesPda(wallet.publicKey, program.programId);
      await program.methods
        .initRules(
          authority.publicKey,
          new BN(opts.periodSeconds ?? WEEK),
          new BN(opts.solLimit ?? sol(1))
        )
        .accountsPartial({
          wallet: wallet.publicKey,
          payer: payer.publicKey,
          rules,
          systemProgram: SystemProgram.programId,
        })
        .signers([wallet])
        .rpc();
      await program.methods
        .setTokenLimit(mint, new BN(usd(100)))
        .accountsPartial({ authority: authority.publicKey, rules })
        .signers([authority])
        .rpc();
      await program.methods
        .addContact(friend.publicKey)
        .accountsPartial({ authority: authority.publicKey, rules })
        .signers([authority])
        .rpc();
    }
    return { wallet, authority, usd: usdAccount };
  }

  const checked = (w: Guarded, ixs: TransactionInstruction[]) =>
    withCheck(program, w.wallet.publicKey, ixs);
  const payUsd = (w: Guarded, to: PublicKey, dollars: number) =>
    createTransferInstruction(w.usd, to, w.wallet.publicKey, usd(dollars));
  const paySol = (w: Guarded, to: PublicKey, amount: number) =>
    SystemProgram.transfer({
      fromPubkey: w.wallet.publicKey,
      toPubkey: to,
      lamports: sol(amount),
    });

  before(async () => {
    mint = await createMint(connection, payer, payer.publicKey, null, 6);
    friendUsd = await createAssociatedTokenAccount(
      connection,
      payer,
      mint,
      friend.publicKey
    );
    attackerUsd = await createAssociatedTokenAccount(
      connection,
      payer,
      mint,
      attacker.publicKey
    );
  });

  describe("rules", () => {
    it("only the authority changes them, and it can be a second key", async () => {
      const safe = Keypair.generate();
      const w = await newWallet({ authority: safe });
      const rules = rulesPda(w.wallet.publicKey, program.programId);

      let r = await rulesOf(w.wallet.publicKey);
      expect(r.wallet.toBase58()).to.equal(w.wallet.publicKey.toBase58());
      expect(r.authority.toBase58()).to.equal(safe.publicKey.toBase58());
      expect(r.solLimit.toNumber()).to.equal(sol(1));
      expect(r.tokens).to.have.length(1);
      expect(r.contacts).to.have.length(1);

      // The wallet's own key can't loosen its rules.
      await expectError(
        program.methods
          .setLimits(new BN(WEEK), new BN(sol(1000)))
          .accountsPartial({ authority: w.wallet.publicKey, rules })
          .signers([w.wallet])
          .rpc(),
        "ConstraintHasOne"
      );
      await expectError(
        program.methods
          .setLimits(new BN(0), new BN(sol(1)))
          .accountsPartial({ authority: safe.publicKey, rules })
          .signers([safe])
          .rpc(),
        "InvalidPeriod"
      );

      await program.methods
        .setLimits(new BN(2 * WEEK), new BN(sol(2)))
        .accountsPartial({ authority: safe.publicKey, rules })
        .signers([safe])
        .rpc();
      await program.methods
        .setTokenLimit(mint, null)
        .accountsPartial({ authority: safe.publicKey, rules })
        .signers([safe])
        .rpc();
      await program.methods
        .removeContact(friend.publicKey)
        .accountsPartial({ authority: safe.publicKey, rules })
        .signers([safe])
        .rpc();
      r = await rulesOf(w.wallet.publicKey);
      expect(r.periodSeconds.toNumber()).to.equal(2 * WEEK);
      expect(r.solLimit.toNumber()).to.equal(sol(2));
      expect(r.tokens).to.have.length(0);
      expect(r.contacts).to.have.length(0);

      // Closing gives the rent back.
      const before = await lamports(safe.publicKey);
      await program.methods
        .closeRules()
        .accountsPartial({
          authority: safe.publicKey,
          rules,
          recipient: safe.publicKey,
        })
        .signers([safe])
        .rpc();
      expect(await lamports(safe.publicKey)).to.be.greaterThan(before);
      expect(await connection.getAccountInfo(rules)).to.equal(null);
    });
  });

  describe("what goes through", () => {
    it("a payment to a contact, inside the limits, and it is counted", async () => {
      const w = await newWallet();
      const solBefore = await lamports(w.wallet.publicKey);

      const out = await passes(
        await checked(w, [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
          payUsd(w, friendUsd, 20),
          paySol(w, friend.publicKey, 0.1),
        ]),
        [w.wallet]
      );
      console.log(
        `      a checked payment of dollars and SOL: ${out.units} compute units in all`
      );

      expect(await tokens(friendUsd)).to.equal(usd(20));
      expect(await tokens(w.usd)).to.equal(usd(480));
      // The fee is the only other thing that left.
      expect(solBefore - (await lamports(w.wallet.publicKey))).to.equal(
        sol(0.1) + 5000
      );

      const r = await rulesOf(w.wallet.publicKey);
      expect(r.open).to.equal(false);
      expect(r.watched).to.have.length(0);
      expect(r.passed.toNumber()).to.equal(1);
      expect(r.solSpent.toNumber()).to.equal(sol(0.1));
      expect(r.tokens[0].spent.toNumber()).to.equal(usd(20));

      const parser = new anchor.EventParser(program.programId, program.coder);
      const events = [...parser.parseLogs(out.logs)];
      const event = events.find((e) => e.name === "checked")!.data;
      expect(event.solOut.toNumber()).to.equal(sol(0.1));
      expect(event.watched).to.equal(1);
      expect(event.tokensOut).to.equal(1);
    });

    it("money coming in, and SOL a program takes for a new account", async () => {
      const w = await newWallet();
      // Someone pays the wallet inside a checked transaction: nothing is counted.
      const paid = await passes(
        await checked(w, [
          SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: w.wallet.publicKey,
            lamports: sol(0.5),
          }),
          createMintToInstruction(mint, w.usd, payer.publicKey, usd(25)),
        ]),
        [w.wallet, payer]
      );
      expect(await tokens(w.usd)).to.equal(usd(525));
      const received = [
        ...new anchor.EventParser(program.programId, program.coder).parseLogs(
          paid.logs
        ),
      ].find((e) => e.name === "checked")!.data;
      expect(received.solOut.toNumber()).to.equal(0);
      expect(received.tokensOut).to.equal(0);
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        0
      );

      // A second kind of token, with no limit set: it can come in, it can't go out.
      const other = await createMint(
        connection,
        payer,
        payer.publicKey,
        null,
        6
      );
      const mine = getAssociatedTokenAddressSync(other, w.wallet.publicKey);
      const solBefore = await lamports(w.wallet.publicKey);
      await passes(
        await checked(w, [
          createAssociatedTokenAccountInstruction(
            w.wallet.publicKey,
            mine,
            w.wallet.publicKey,
            other
          ),
        ]),
        [w.wallet]
      );
      // The rent for the new account left the wallet inside another program's call.
      const rent = solBefore - (await lamports(w.wallet.publicKey)) - 5000;
      expect(rent).to.be.greaterThan(0);
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        rent
      );

      await mintTo(connection, payer, other, mine, payer, usd(50));
      await refused(
        await checked(w, [
          createTransferInstruction(
            mine,
            await createAssociatedTokenAccount(
              connection,
              payer,
              other,
              friend.publicKey
            ),
            w.wallet.publicKey,
            usd(1)
          ),
        ]),
        [w.wallet],
        "NoLimitForToken"
      );
      expect(await tokens(mine)).to.equal(usd(50));
    });

    it("moving a token between the wallet's own accounts isn't spending", async () => {
      const w = await newWallet();
      const second = await createAccount(
        connection,
        payer,
        mint,
        w.wallet.publicKey,
        Keypair.generate()
      );
      // Three times the weekly limit, and none of it leaves the wallet.
      await passes(await checked(w, [payUsd(w, second, 300)]), [w.wallet]);
      expect(await tokens(second)).to.equal(usd(300));
      const r = await rulesOf(w.wallet.publicKey);
      expect(r.tokens[0].spent.toNumber()).to.equal(0);
      expect(r.passed.toNumber()).to.equal(1);

      // From either account, what does leave is counted against the one limit.
      await passes(
        await checked(w, [
          createTransferInstruction(
            second,
            friendUsd,
            w.wallet.publicKey,
            usd(70)
          ),
        ]),
        [w.wallet]
      );
      await refused(
        await checked(w, [payUsd(w, friendUsd, 31)]),
        [w.wallet],
        "OverLimit"
      );
    });

    it("a busy transaction fits in the compute the helper adds", async () => {
      const w = await newWallet();
      const rules = rulesPda(w.wallet.publicKey, program.programId);
      // As many contacts as the rules hold.
      for (let have = 1; have < 32; ) {
        const tx = new Transaction();
        for (let i = 0; i < 16 && have < 32; i++, have++) {
          tx.add(
            await program.methods
              .addContact(Keypair.generate().publicKey)
              .accountsPartial({ authority: w.wallet.publicKey, rules })
              .instruction()
          );
        }
        await provider.sendAndConfirm(tx, [w.wallet]);
      }
      expect((await rulesOf(w.wallet.publicKey)).contacts).to.have.length(32);
      await expectError(
        program.methods
          .addContact(Keypair.generate().publicKey)
          .accountsPartial({ authority: w.wallet.publicKey, rules })
          .signers([w.wallet])
          .rpc(),
        "TooManyContacts"
      );

      // Twelve payments to twelve strangers, with only the compute those need.
      const strangers: PublicKey[] = [];
      for (let i = 0; i < 12; i++) {
        strangers.push(
          await createAccount(
            connection,
            payer,
            mint,
            Keypair.generate().publicKey,
            Keypair.generate()
          )
        );
      }
      const out = await passes(
        await checked(w, [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
          ...strangers.map((to) => payUsd(w, to, 1)),
        ]),
        [w.wallet]
      );
      console.log(
        `      twelve checked payments, 32 contacts: ${out.units} compute units in all`
      );
      expect(await tokens(w.usd)).to.equal(usd(488));
    });

    it("a new period starts with nothing spent", async () => {
      const PERIOD = 12;
      const w = await newWallet({ periodSeconds: PERIOD, solLimit: sol(0.1) });
      const start = (await rulesOf(w.wallet.publicKey)).periodStart.toNumber();
      const chainTime = async () =>
        (await connection.getBlockTime(await connection.getSlot("confirmed")))!;
      const period = async () =>
        Math.floor(((await chainTime()) - start) / PERIOD);
      /** Waits for the chain's clock to pass into the next period. */
      const nextPeriod = async () => {
        const from = await period();
        while ((await period()) === from) await sleep(250);
      };

      // From the top of a period, so both payments land inside it.
      await nextPeriod();
      await passes(await checked(w, [paySol(w, friend.publicKey, 0.08)]), [
        w.wallet,
      ]);
      await refused(
        await checked(w, [paySol(w, friend.publicKey, 0.08)]),
        [w.wallet],
        "OverLimit"
      );
      await nextPeriod();
      await passes(await checked(w, [paySol(w, friend.publicKey, 0.08)]), [
        w.wallet,
      ]);
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        sol(0.08)
      );
    });
  });

  describe("what is refused", () => {
    it("more than the limit, in dollars or in SOL, and nothing leaves", async () => {
      const w = await newWallet();
      await passes(await checked(w, [payUsd(w, friendUsd, 60)]), [w.wallet]);
      const friendBefore = await tokens(friendUsd);

      await refused(
        await checked(w, [payUsd(w, friendUsd, 41)]),
        [w.wallet],
        "OverLimit"
      );
      expect(await tokens(friendUsd)).to.equal(friendBefore);
      expect(await tokens(w.usd)).to.equal(usd(440));
      // Up to the limit still goes.
      await passes(await checked(w, [payUsd(w, friendUsd, 40)]), [w.wallet]);

      const solBefore = await lamports(friend.publicKey);
      await refused(
        await checked(w, [paySol(w, friend.publicKey, 1.01)]),
        [w.wallet],
        "OverLimit"
      );
      expect(await lamports(friend.publicKey)).to.equal(solBefore);
      // Split across two payments in one transaction, it is still too much.
      await refused(
        await checked(w, [
          paySol(w, friend.publicKey, 0.6),
          paySol(w, attacker.publicKey, 0.6),
        ]),
        [w.wallet],
        "OverLimit"
      );
    });

    it("closing a token account to take the SOL it holds", async () => {
      // Every token account keeps a small deposit of SOL, paid out when it is closed.
      const w = await newWallet({ solLimit: sol(0.001) });
      const other = await createMint(
        connection,
        payer,
        payer.publicKey,
        null,
        6
      );
      const empty = await createAssociatedTokenAccount(
        connection,
        payer,
        other,
        w.wallet.publicKey
      );
      const deposit = await lamports(empty);
      expect(deposit).to.be.greaterThan(sol(0.001));
      const attackerSol = await lamports(attacker.publicKey);

      await refused(
        await checked(w, [
          createCloseAccountInstruction(
            empty,
            attacker.publicKey,
            w.wallet.publicKey
          ),
        ]),
        [w.wallet],
        "OverLimit"
      );
      expect(await lamports(attacker.publicKey)).to.equal(attackerSol);
      expect(await lamports(empty)).to.equal(deposit);

      // Closed back to the wallet, nothing has left.
      const walletSol = await lamports(w.wallet.publicKey);
      await passes(
        await checked(w, [
          createCloseAccountInstruction(
            empty,
            w.wallet.publicKey,
            w.wallet.publicKey
          ),
        ]),
        [w.wallet]
      );
      expect(await lamports(w.wallet.publicKey)).to.equal(
        walletSol + deposit - 5000
      );
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        0
      );
    });

    it("SOL moved into a token account someone else can close", async () => {
      // A token account handed to the wallet keeps the close authority its maker gave it,
      // and whoever can close an account takes the SOL in it.
      const w = await newWallet({ solLimit: sol(0.1) });
      const trap = Keypair.generate();
      await createAccount(connection, payer, mint, attacker.publicKey, trap);
      await provider.sendAndConfirm(
        new Transaction().add(
          createSetAuthorityInstruction(
            trap.publicKey,
            attacker.publicKey,
            AuthorityType.CloseAccount,
            attacker.publicKey
          ),
          createSetAuthorityInstruction(
            trap.publicKey,
            attacker.publicKey,
            AuthorityType.AccountOwner,
            w.wallet.publicKey
          )
        ),
        [attacker]
      );
      const held = await lamports(trap.publicKey);

      // Sent there, it has left: over the limit, refused.
      await refused(
        await checked(w, [paySol(w, trap.publicKey, 0.5)]),
        [w.wallet],
        "OverLimit"
      );
      expect(await lamports(trap.publicKey)).to.equal(held);

      // One of the wallet's own empty accounts closed into it: its deposit has left.
      const other = await createMint(
        connection,
        payer,
        payer.publicKey,
        null,
        6
      );
      const empty = await createAssociatedTokenAccount(
        connection,
        payer,
        other,
        w.wallet.publicKey
      );
      const deposit = await lamports(empty);
      await passes(
        await checked(w, [
          createCloseAccountInstruction(
            empty,
            trap.publicKey,
            w.wallet.publicKey
          ),
        ]),
        [w.wallet]
      );
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        deposit
      );

      // An account that only the wallet can close, its close authority the wallet itself,
      // still holds the wallet's SOL: moving SOL into it isn't spending.
      await provider.sendAndConfirm(
        new Transaction().add(
          createSetAuthorityInstruction(
            w.usd,
            w.wallet.publicKey,
            AuthorityType.CloseAccount,
            w.wallet.publicKey
          )
        ),
        [w.wallet]
      );
      await passes(await checked(w, [paySol(w, w.usd, 0.5)]), [w.wallet]);
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        deposit
      );
    });

    it("a priority fee bigger than the limit still allows isn't wrapped", async () => {
      // Solana takes the fee even from a transaction the check refuses, so withCheck stops
      // it before the wallet signs.
      const w = await newWallet({ solLimit: sol(0.01) });
      const price = (microLamports: number) =>
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports });
      const units = (n: number) =>
        ComputeBudgetProgram.setComputeUnitLimit({ units: n });
      const pay = paySol(w, friend.publicKey, 0.001);

      // 238,000 units (200,000 and the check's room) at 1,000 lamports a unit.
      await expectError(
        checked(w, [units(200_000), price(1_000_000_000), pay]),
        "priority fee could be 238000000 lamports"
      );
      // Set anywhere in the transaction, with no limit: every instruction gets 200,000.
      await expectError(
        checked(w, [pay, price(1_000_000_000)]),
        "priority fee could be 800000000 lamports"
      );

      // A small one is wrapped and goes through.
      const small = [units(200_000), price(10_000), pay];
      expect(priorityFee(await checked(w, small))).to.equal(2_380n);
      await passes(await checked(w, small), [w.wallet]);
      // An app can set a lower cap of its own.
      await expectError(
        withCheck(program, w.wallet.publicKey, small, {
          maxPriorityFee: 1_000,
        }),
        "more than the 1000 this app allows"
      );
      // With the limit used up, even a small fee isn't wrapped.
      await passes(await checked(w, [paySol(w, friend.publicKey, 0.009)]), [
        w.wallet,
      ]);
      await expectError(
        checked(w, small),
        "more than the 0 this wallet's rules still let leave"
      );
    });

    it("moving money where someone else may spend it", async () => {
      // A delegate approved earlier can take what lands in that account with no signature
      // from the wallet, so money moved there counts as leaving, up to what it may take.
      const w = await newWallet({ solLimit: sol(0.1) });
      const reachable = await createAccount(
        connection,
        payer,
        mint,
        w.wallet.publicKey,
        Keypair.generate()
      );
      const wrapped = await createWrappedNativeAccount(
        connection,
        payer,
        w.wallet.publicKey,
        0,
        Keypair.generate()
      );
      await provider.sendAndConfirm(
        new Transaction().add(
          createApproveInstruction(
            reachable,
            attacker.publicKey,
            w.wallet.publicKey,
            usd(1_000)
          ),
          createApproveInstruction(
            wrapped,
            attacker.publicKey,
            w.wallet.publicKey,
            sol(1)
          )
        ),
        [w.wallet]
      );
      const move = (from: PublicKey, to: PublicKey, dollars: number) =>
        createTransferInstruction(from, to, w.wallet.publicKey, usd(dollars));
      const spentUsd = async () =>
        (await rulesOf(w.wallet.publicKey)).tokens[0].spent.toNumber();

      // $150 between the wallet's own accounts is over the $100 limit.
      await refused(
        await checked(w, [move(w.usd, reachable, 150)]),
        [w.wallet],
        "OverLimit"
      );
      // $60 goes, and counts.
      await passes(await checked(w, [move(w.usd, reachable, 60)]), [w.wallet]);
      expect(await spentUsd()).to.equal(usd(60));
      // Moving it back out of the delegate's reach isn't spending.
      await passes(await checked(w, [move(reachable, w.usd, 60)]), [w.wallet]);
      expect(await spentUsd()).to.equal(usd(60));

      // SOL sent into wrapped SOL the delegate may take counts, synced or not.
      await refused(
        await checked(w, [paySol(w, wrapped, 0.5)]),
        [w.wallet],
        "OverLimit"
      );
      await passes(await checked(w, [paySol(w, wrapped, 0.05)]), [w.wallet]);
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        sol(0.05)
      );
    });

    it("wrapped SOL counts as SOL", async () => {
      const w = await newWallet({ solLimit: sol(0.3) });
      const wrapped = await createWrappedNativeAccount(
        connection,
        payer,
        w.wallet.publicKey,
        sol(0.5)
      );
      const theirs = await createWrappedNativeAccount(
        connection,
        payer,
        attacker.publicKey,
        0
      );
      const send = (amount: number) =>
        createTransferInstruction(
          wrapped,
          theirs,
          w.wallet.publicKey,
          sol(amount)
        );

      // No limit was set for the wrapped-SOL token: the SOL limit is the one that applies.
      await passes(await checked(w, [send(0.2)]), [w.wallet]);
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        sol(0.2)
      );
      await refused(await checked(w, [send(0.2)]), [w.wallet], "OverLimit");
      await refused(
        await checked(w, [
          createCloseAccountInstruction(
            wrapped,
            attacker.publicKey,
            w.wallet.publicKey
          ),
        ]),
        [w.wallet],
        "OverLimit"
      );
      expect(await tokens(theirs)).to.equal(sol(0.2));

      // Unwrapping it back into the wallet moves nothing out.
      const walletSol = await lamports(w.wallet.publicKey);
      const held = await lamports(wrapped);
      await passes(
        await checked(w, [
          createCloseAccountInstruction(
            wrapped,
            w.wallet.publicKey,
            w.wallet.publicKey
          ),
        ]),
        [w.wallet]
      );
      expect(await lamports(w.wallet.publicKey)).to.equal(
        walletSol + held - 5000
      );
      expect((await rulesOf(w.wallet.publicKey)).solSpent.toNumber()).to.equal(
        sol(0.2)
      );
    });

    it("handing a token account to someone else", async () => {
      const w = await newWallet();
      await refused(
        await checked(w, [
          createSetAuthorityInstruction(
            w.usd,
            w.wallet.publicKey,
            AuthorityType.AccountOwner,
            attacker.publicKey
          ),
        ]),
        [w.wallet],
        "ControlHandedOver"
      );
      await refused(
        await checked(w, [
          createSetAuthorityInstruction(
            w.usd,
            w.wallet.publicKey,
            AuthorityType.CloseAccount,
            attacker.publicKey
          ),
        ]),
        [w.wallet],
        "ControlHandedOver"
      );
      const account = await getAccount(connection, w.usd);
      expect(account.owner.toBase58()).to.equal(w.wallet.publicKey.toBase58());
      expect(account.closeAuthority).to.equal(null);
    });

    it("letting someone else spend from a token account", async () => {
      const w = await newWallet();
      await refused(
        await checked(w, [
          createApproveInstruction(
            w.usd,
            attacker.publicKey,
            w.wallet.publicKey,
            usd(500)
          ),
        ]),
        [w.wallet],
        "DelegateAdded"
      );
      expect((await getAccount(connection, w.usd)).delegate).to.equal(null);

      // One that was let in some other way can be taken off again.
      await passes(
        [
          createApproveInstruction(
            w.usd,
            attacker.publicKey,
            w.wallet.publicKey,
            usd(500)
          ),
        ],
        [w.wallet]
      );
      // Raising what they may spend is refused too.
      await refused(
        await checked(w, [
          createApproveInstruction(
            w.usd,
            attacker.publicKey,
            w.wallet.publicKey,
            usd(501)
          ),
        ]),
        [w.wallet],
        "DelegateAdded"
      );
      await passes(
        await checked(w, [createRevokeInstruction(w.usd, w.wallet.publicKey)]),
        [w.wallet]
      );
      expect((await getAccount(connection, w.usd)).delegate).to.equal(null);
    });

    it("handing the wallet itself to a program", async () => {
      const w = await newWallet();
      await refused(
        await checked(w, [
          SystemProgram.assign({
            accountPubkey: w.wallet.publicKey,
            programId: TOKEN_PROGRAM_ID,
          }),
        ]),
        [w.wallet],
        "ControlHandedOver"
      );
      await refused(
        await checked(w, [
          SystemProgram.allocate({
            accountPubkey: w.wallet.publicKey,
            space: 8,
          }),
        ]),
        [w.wallet],
        "ControlHandedOver"
      );
      const account = (await connection.getAccountInfo(w.wallet.publicKey))!;
      expect(account.owner.toBase58()).to.equal(
        SystemProgram.programId.toBase58()
      );
      expect(account.data.length).to.equal(0);
    });

    it("a drainer's transaction: the same one empties a wallet without the check", async () => {
      const drain = (w: Guarded, left: number) => [
        payUsd(w, attackerUsd, 500),
        createSetAuthorityInstruction(
          w.usd,
          w.wallet.publicKey,
          AuthorityType.AccountOwner,
          attacker.publicKey
        ),
        SystemProgram.transfer({
          fromPubkey: w.wallet.publicKey,
          toPubkey: attacker.publicKey,
          lamports: left,
        }),
      ];
      const attackerUsdBefore = await tokens(attackerUsd);
      const attackerSolBefore = await lamports(attacker.publicKey);

      const guarded = await newWallet();
      const guardedSol = await lamports(guarded.wallet.publicKey);
      await refused(
        await checked(guarded, drain(guarded, guardedSol - sol(0.01))),
        [guarded.wallet],
        "ControlHandedOver"
      );
      expect(await tokens(guarded.usd)).to.equal(usd(500));
      expect(await tokens(attackerUsd)).to.equal(attackerUsdBefore);
      expect(await lamports(attacker.publicKey)).to.equal(attackerSolBefore);
      // The fee for the refused transaction is all it cost.
      expect(await lamports(guarded.wallet.publicKey)).to.equal(
        guardedSol - 5000
      );

      const plain = await newWallet({ rules: false });
      const plainSol = await lamports(plain.wallet.publicKey);
      await passes(drain(plain, plainSol - sol(0.01)), [plain.wallet]);
      expect(await tokens(attackerUsd)).to.equal(attackerUsdBefore + usd(500));
      expect(await lamports(plain.wallet.publicKey)).to.equal(sol(0.01) - 5000);
      expect(
        (await getAccount(connection, plain.usd)).owner.toBase58()
      ).to.equal(attacker.publicKey.toBase58());
    });

    it("a payment to an address that looks like a contact's", async () => {
      const w = await newWallet();
      const startsLike = sameStart(friend.publicKey);
      const endsLike = sameEnd(friend.publicKey);
      expect(startsLike.toBase58().slice(0, 4)).to.equal(
        friend.publicKey.toBase58().slice(0, 4)
      );
      expect(endsLike.toBase58().slice(-4)).to.equal(
        friend.publicKey.toBase58().slice(-4)
      );

      // SOL straight to the lookalike.
      await refused(
        await checked(w, [paySol(w, startsLike, 0.01)]),
        [w.wallet],
        "LookalikeContact"
      );
      await refused(
        await checked(w, [paySol(w, endsLike, 0.01)]),
        [w.wallet],
        "LookalikeContact"
      );
      expect(await lamports(startsLike)).to.equal(0);
      expect(await lamports(endsLike)).to.equal(0);

      // Dollars to a token account that belongs to the lookalike.
      const fakeUsd = await createAccount(
        connection,
        payer,
        mint,
        endsLike,
        Keypair.generate()
      );
      await refused(
        await checked(w, [payUsd(w, fakeUsd, 5)]),
        [w.wallet],
        "LookalikeContact"
      );
      expect(await tokens(fakeUsd)).to.equal(0);

      // The contact itself, and a stranger, can be paid.
      await passes(
        await checked(w, [
          payUsd(w, friendUsd, 5),
          paySol(w, friend.publicKey, 0.01),
          paySol(w, attacker.publicKey, 0.01),
        ]),
        [w.wallet]
      );
    });

    it("a Token-2022 account is watched like any other", async () => {
      const w = await newWallet();
      const mint22 = await createMint(
        connection,
        payer,
        payer.publicKey,
        null,
        6,
        undefined,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      const mine = await createAssociatedTokenAccount(
        connection,
        payer,
        mint22,
        w.wallet.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      const theirs = await createAssociatedTokenAccount(
        connection,
        payer,
        mint22,
        attacker.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      await mintTo(
        connection,
        payer,
        mint22,
        mine,
        payer,
        usd(50),
        [],
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      await program.methods
        .setTokenLimit(mint22, new BN(usd(10)))
        .accountsPartial({
          authority: w.wallet.publicKey,
          rules: rulesPda(w.wallet.publicKey, program.programId),
        })
        .signers([w.wallet])
        .rpc();
      const send = (dollars: number) =>
        createTransferInstruction(
          mine,
          theirs,
          w.wallet.publicKey,
          usd(dollars),
          [],
          TOKEN_2022_PROGRAM_ID
        );

      await refused(await checked(w, [send(11)]), [w.wallet], "OverLimit");
      await refused(
        await checked(w, [
          createSetAuthorityInstruction(
            mine,
            w.wallet.publicKey,
            AuthorityType.CloseAccount,
            attacker.publicKey,
            [],
            TOKEN_2022_PROGRAM_ID
          ),
        ]),
        [w.wallet],
        "ControlHandedOver"
      );
      await passes(await checked(w, [send(10)]), [w.wallet]);
      expect(await tokens(theirs, TOKEN_2022_PROGRAM_ID)).to.equal(usd(10));
    });

    it("accounts named through a lookup table are seen too", async () => {
      const w = await newWallet();
      const slot = (await connection.getSlot("confirmed")) - 1;
      const [create, address] = AddressLookupTableProgram.createLookupTable({
        authority: payer.publicKey,
        payer: payer.publicKey,
        recentSlot: slot,
      });
      await provider.sendAndConfirm(
        new Transaction().add(
          create,
          AddressLookupTableProgram.extendLookupTable({
            lookupTable: address,
            authority: payer.publicKey,
            payer: payer.publicKey,
            addresses: [w.usd, friendUsd, attackerUsd],
          })
        )
      );
      // A table can be used from the slot after it was last added to.
      let table: AddressLookupTableAccount | null = null;
      for (let i = 0; i < 20 && !table?.state.addresses.length; i++) {
        await sleep(500);
        table = (await connection.getAddressLookupTable(address)).value;
      }
      await sleep(1000);

      await refused(
        await checked(w, [payUsd(w, attackerUsd, 101)]),
        [w.wallet],
        "OverLimit",
        table!
      );
      await passes(
        await checked(w, [payUsd(w, friendUsd, 30)]),
        [w.wallet],
        table!
      );
      expect(
        (await rulesOf(w.wallet.publicKey)).tokens[0].spent.toNumber()
      ).to.equal(usd(30));
    });
  });

  describe("the check can't be bent", () => {
    it("it has to be a frame: first, last, and all of it", async () => {
      const w = await newWallet();
      const wrapped = await checked(w, [payUsd(w, friendUsd, 5)]);
      const [begin, pay, end] = wrapped;
      const attackerSol = await lamports(attacker.publicKey);

      // No closing step, or something after it.
      await refused([begin, pay], [w.wallet], "NoEnd");
      await refused(
        [begin, pay, end, paySol(w, attacker.publicKey, 0.5)],
        [w.wallet],
        "NoEnd"
      );
      // Something that moves money before the first step.
      await refused(
        [paySol(w, attacker.publicKey, 0.5), begin, pay, end],
        [w.wallet],
        "NotFirst"
      );
      // The closing step with no first step.
      await refused([pay, end], [w.wallet], "NotBegun");
      // Two first steps: the second would write down a wallet that is already emptied.
      await refused([begin, pay, begin, end], [w.wallet], "RulesLocked");
      // Another wallet's closing step.
      const other = await newWallet();
      const [, , otherEnd] = await checked(other, [
        payUsd(other, friendUsd, 5),
      ]);
      await refused([begin, pay, otherEnd], [w.wallet], "NoEnd");

      expect(await tokens(w.usd)).to.equal(usd(500));
      expect(await lamports(attacker.publicKey)).to.equal(attackerSol);
      await passes(wrapped, [w.wallet]);
    });

    it("every account the transaction can change has to be shown", async () => {
      const w = await newWallet();
      const pay = payUsd(w, attackerUsd, 500);
      const rules = rulesPda(w.wallet.publicKey, program.programId);
      const accounts = {
        wallet: w.wallet.publicKey,
        rules,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      };
      const all = checkedAccounts(w.wallet.publicKey, rules, [pay]);
      const step = (name: "begin" | "end", shown: typeof all) =>
        program.methods[name]()
          .accountsStrict(accounts)
          .remainingAccounts(shown)
          .instruction();

      // Hiding the wallet's own token account from the first step, or from the last.
      const hidden = all.filter((a) => !a.pubkey.equals(w.usd));
      await refused(
        [await step("begin", hidden), pay, await step("end", all)],
        [w.wallet],
        "AccountNotListed"
      );
      await refused(
        [await step("begin", all), pay, await step("end", hidden)],
        [w.wallet],
        "AccountNotListed"
      );
      // Hiding where the money goes.
      const noDestination = all.filter((a) => !a.pubkey.equals(attackerUsd));
      await refused(
        [await step("begin", all), pay, await step("end", noDestination)],
        [w.wallet],
        "AccountNotListed"
      );
      expect(await tokens(w.usd)).to.equal(usd(500));
    });

    it("rules can't change inside a checked transaction", async () => {
      const w = await newWallet();
      const rules = rulesPda(w.wallet.publicKey, program.programId);
      const raise = await program.methods
        .setTokenLimit(mint, new BN(usd(1_000_000)))
        .accountsPartial({ authority: w.wallet.publicKey, rules })
        .instruction();
      const pay = payUsd(w, attackerUsd, 500);

      // The helper won't build it.
      let error: Error | null = null;
      try {
        await checked(w, [raise, pay]);
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).to.include("can't change inside");

      // Built by hand, the program refuses it.
      const [begin, , end] = await checked(w, [pay]);
      await refused([begin, raise, pay, end], [w.wallet], "RulesLocked");
      expect(await tokens(w.usd)).to.equal(usd(500));
      expect(
        (await rulesOf(w.wallet.publicKey)).tokens[0].limit.toNumber()
      ).to.equal(usd(100));
    });
  });
});
