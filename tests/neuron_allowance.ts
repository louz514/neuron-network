import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AuthorityType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAccount,
  createAssociatedTokenAccount,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
  setAuthority,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { expect } from "chai";
import { NeuronAllowance } from "../target/types/neuron_allowance";
import { cpiEventsOf } from "../sdk/src";
import { confirmedProvider, expectError, sha256 } from "./helpers";

// Test USDC has 6 decimals, like the real thing.
const usd = (n: number) => new BN(Math.round(n * 1_000_000));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WEEK = new BN(7 * 24 * 60 * 60);

type Rules = {
  periodLimit: BN;
  periodSeconds: BN;
  approvalThreshold: BN;
  restrictPayees: boolean;
};

/** "Spend up to $limit a week, ask me before anything over $askOver". */
const weekly = (limit: number, askOver: number, restrictPayees = false): Rules => ({
  periodLimit: usd(limit),
  periodSeconds: WEEK,
  approvalThreshold: usd(askOver),
  restrictPayees,
});

describe("neuron_allowance", () => {
  const provider = confirmedProvider();
  const program = anchor.workspace.neuronAllowance as Program<NeuronAllowance>;
  const connection = provider.connection;
  // The provider wallet is both the owner and the relayer that pays fees, so
  // assistant session keys never need SOL.
  const owner = (provider.wallet as anchor.Wallet).payer;

  const store = Keypair.generate(); // a merchant the owner may allowlist
  const stranger = Keypair.generate(); // anyone else
  let mint: PublicKey;
  let ownerUsdc: PublicKey;
  let storeUsdc: PublicKey;
  let strangerUsdc: PublicKey;

  const pda = (...seeds: Buffer[]) =>
    PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const allowancePda = (agentId: number[]) =>
    pda(Buffer.from("allowance"), owner.publicKey.toBuffer(), Buffer.from(agentId));
  const payeePda = (allowance: PublicKey, payee: PublicKey) =>
    pda(Buffer.from("payee"), allowance.toBuffer(), payee.toBuffer());
  const requestPda = (allowance: PublicKey, id: BN) =>
    pda(Buffer.from("request"), allowance.toBuffer(), id.toArrayLike(Buffer, "le", 8));

  const balance = async (tokenAccount: PublicKey) =>
    Number((await getAccount(connection, tokenAccount)).amount) / 1_000_000;

  type Assistant = { agent: Keypair; allowance: PublicKey; vault: PublicKey };

  async function newAssistant(name: string, rules: Rules, fund = 50): Promise<Assistant> {
    const agent = Keypair.generate();
    const agentId = sha256(`openhermit:${name}`);
    const allowance = allowancePda(agentId);
    const vault = getAssociatedTokenAddressSync(mint, allowance, true);
    await program.methods
      .createAllowance(agentId, agent.publicKey, rules)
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
    if (fund > 0) await mintTo(connection, owner, mint, vault, owner, BigInt(fund * 1_000_000));
    return { agent, allowance, vault };
  }

  const spend = (
    a: Assistant,
    destination: PublicKey,
    amount: number,
    opts: { memo?: string; payeeEntry?: PublicKey | null; signer?: Keypair } = {}
  ) => {
    const signer = opts.signer ?? a.agent;
    return program.methods
      .spend(usd(amount), sha256(opts.memo ?? "task"))
      .accountsPartial({
        agent: signer.publicKey,
        allowance: a.allowance,
        mint,
        vault: a.vault,
        destination,
        payeeEntry: opts.payeeEntry ?? null,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([signer])
      .rpc();
  };

  async function requestSpend(a: Assistant, destination: PublicKey, amount: number, memo: string) {
    const { requestCount } = await program.account.allowance.fetch(a.allowance);
    const request = requestPda(a.allowance, requestCount);
    await program.methods
      .requestSpend(usd(amount), sha256(memo))
      .accountsPartial({
        agent: a.agent.publicKey,
        payer: owner.publicKey,
        allowance: a.allowance,
        destination,
        request,
        systemProgram: SystemProgram.programId,
      })
      .signers([a.agent])
      .rpc();
    return request;
  }

  const approve = (a: Assistant, request: PublicKey, destination: PublicKey) =>
    program.methods
      .approveRequest()
      .accountsPartial({
        owner: owner.publicKey,
        allowance: a.allowance,
        request,
        mint,
        vault: a.vault,
        destination,
        rentRefund: owner.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();

  const cancel = (a: Assistant, request: PublicKey, signer: Keypair) =>
    program.methods
      .cancelRequest()
      .accountsPartial({
        signer: signer.publicKey,
        allowance: a.allowance,
        request,
        rentRefund: owner.publicKey,
      })
      .signers(signer === owner ? [] : [signer])
      .rpc();

  const setPaused = (a: Assistant, paused: boolean) =>
    program.methods
      .setPaused(paused)
      .accountsPartial({ owner: owner.publicKey, allowance: a.allowance })
      .rpc();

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

  const closeAllowance = (a: Assistant) =>
    program.methods
      .closeAllowance()
      .accountsPartial({
        owner: owner.publicKey,
        allowance: a.allowance,
        mint,
        vault: a.vault,
        destination: ownerUsdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();

  before(async () => {
    mint = await createMint(connection, owner, owner.publicKey, null, 6);
    ownerUsdc = await createAssociatedTokenAccount(connection, owner, mint, owner.publicKey);
    storeUsdc = await createAssociatedTokenAccount(connection, owner, mint, store.publicKey);
    strangerUsdc = await createAssociatedTokenAccount(connection, owner, mint, stranger.publicKey);
  });

  it("creates an allowance with its own funded vault", async () => {
    const a = await newAssistant("setup", weekly(20, 10));
    const acct = await program.account.allowance.fetch(a.allowance);

    expect(acct.owner.toBase58()).to.equal(owner.publicKey.toBase58());
    expect(acct.agent.toBase58()).to.equal(a.agent.publicKey.toBase58());
    expect(acct.vault.toBase58()).to.equal(a.vault.toBase58());
    expect(acct.periodLimit.toString()).to.equal(usd(20).toString());
    expect(acct.approvalThreshold.toString()).to.equal(usd(10).toString());
    expect(acct.paused).to.equal(false);
    expect(await balance(a.vault)).to.equal(50);
  });

  it("rejects a zero-length period", async () => {
    await expectError(
      newAssistant("bad-period", { ...weekly(20, 10), periodSeconds: new BN(0) }),
      "InvalidPeriod"
    );
  });

  it("lets the assistant pay within its rules without holding any SOL", async () => {
    const a = await newAssistant("payer", weekly(20, 10));
    expect(await connection.getBalance(a.agent.publicKey)).to.equal(0);
    const storeBefore = await balance(storeUsdc);

    const sig = await spend(a, storeUsdc, 3, { memo: "receipt:search-tool" });

    expect(await balance(storeUsdc)).to.equal(storeBefore + 3);
    expect(await balance(a.vault)).to.equal(47);
    const acct = await program.account.allowance.fetch(a.allowance);
    expect(acct.spentInPeriod.toString()).to.equal(usd(3).toString());

    // The Spent event is what the activity feed is built from.
    const events = await cpiEventsOf(connection, program, sig);
    const spent = events.find((e) => e.name.toLowerCase() === "spent");
    expect(spent, "Spent event").to.exist;
    expect(spent!.data.amount.toString()).to.equal(usd(3).toString());
    expect(spent!.data.memo).to.deep.equal(sha256("receipt:search-tool"));
    expect(spent!.data.requestId).to.equal(null);
  });

  it("blocks a payment above the ask-first threshold", async () => {
    const a = await newAssistant("big-spender", weekly(20, 10));
    await expectError(spend(a, storeUsdc, 12), "NeedsApproval");
    expect(await balance(a.vault)).to.equal(50);
  });

  it("blocks a payment that would exceed the weekly allowance", async () => {
    const a = await newAssistant("weekly", weekly(20, 10));
    await spend(a, storeUsdc, 10);
    await spend(a, storeUsdc, 10);
    await expectError(spend(a, storeUsdc, 1), "OverPeriodLimit");
    expect(await balance(a.vault)).to.equal(30);
  });

  it("only the assistant's session key can spend", async () => {
    const a = await newAssistant("keyed", weekly(20, 10));
    await expectError(spend(a, strangerUsdc, 1, { signer: stranger }), "ConstraintHasOne");
  });

  it("Pause stops the assistant and unpausing resumes it", async () => {
    const a = await newAssistant("pausable", weekly(20, 10));
    await setPaused(a, true);
    await expectError(spend(a, storeUsdc, 1), "Paused");
    await expectError(requestSpend(a, storeUsdc, 50, "while paused"), "Paused");

    await setPaused(a, false);
    await spend(a, storeUsdc, 1);
    expect(await balance(a.vault)).to.equal(49);
  });

  it("with an allowlist, only pays approved stores", async () => {
    const a = await newAssistant("picky", weekly(20, 10, true));
    const storeEntry = payeePda(a.allowance, store.publicKey);

    await expectError(spend(a, storeUsdc, 1), "PayeeNotAllowed");
    await addPayee(a, store.publicKey);
    await spend(a, storeUsdc, 1, { payeeEntry: storeEntry });
    // Someone else's entry can't be reused to pay a stranger.
    await expectError(spend(a, strangerUsdc, 1, { payeeEntry: storeEntry }), "PayeeNotAllowed");

    await removePayee(a, store.publicKey);
    await expectError(spend(a, storeUsdc, 1), "PayeeNotAllowed");
    expect(await balance(a.vault)).to.equal(49);
  });

  it("ask me first: the owner approves a purchase over the limit", async () => {
    const a = await newAssistant("traveler", weekly(20, 10), 300);
    const storeBefore = await balance(storeUsdc);

    const request = await requestSpend(a, storeUsdc, 274, "flight YYZ under $300");
    const pending = await program.account.spendRequest.fetch(request);
    expect(pending.amount.toString()).to.equal(usd(274).toString());
    expect((await program.account.allowance.fetch(a.allowance)).pendingRequests).to.equal(1);

    await approve(a, request, storeUsdc);

    expect(await balance(storeUsdc)).to.equal(storeBefore + 274);
    expect(await connection.getAccountInfo(request)).to.equal(null);
    const acct = await program.account.allowance.fetch(a.allowance);
    expect(acct.pendingRequests).to.equal(0);
    // Owner-approved purchases don't use up the assistant's own weekly allowance.
    expect(acct.spentInPeriod.toString()).to.equal("0");
  });

  it("an approval can only pay the destination that was requested", async () => {
    const a = await newAssistant("redirect", weekly(20, 10), 300);
    const request = await requestSpend(a, storeUsdc, 100, "invoice");
    await expectError(approve(a, request, strangerUsdc), "ConstraintHasOne");
    expect(await balance(a.vault)).to.equal(300);
  });

  it("the owner can decline and the assistant can withdraw its own request", async () => {
    const a = await newAssistant("declined", weekly(20, 10), 300);
    const r1 = await requestSpend(a, storeUsdc, 100, "one");
    const r2 = await requestSpend(a, storeUsdc, 200, "two");

    await expectError(cancel(a, r1, stranger), "Unauthorized");
    await cancel(a, r1, owner);
    await cancel(a, r2, a.agent);

    expect(await connection.getAccountInfo(r1)).to.equal(null);
    expect(await connection.getAccountInfo(r2)).to.equal(null);
    expect((await program.account.allowance.fetch(a.allowance)).pendingRequests).to.equal(0);
    expect(await balance(a.vault)).to.equal(300);
  });

  it("the allowance resets when a new period starts", async () => {
    const a = await newAssistant("resets", {
      periodLimit: usd(5),
      periodSeconds: new BN(2),
      approvalThreshold: usd(5),
      restrictPayees: false,
    });
    await spend(a, storeUsdc, 5);
    await expectError(spend(a, storeUsdc, 1), "OverPeriodLimit");

    await sleep(4_000);
    await spend(a, storeUsdc, 1);
    expect((await program.account.allowance.fetch(a.allowance)).spentInPeriod.toString()).to.equal(
      usd(1).toString()
    );
  });

  it("rotating the session key revokes the old one", async () => {
    const a = await newAssistant("rotated", weekly(20, 10));
    const newKey = Keypair.generate();
    await program.methods
      .setAgent(newKey.publicKey)
      .accountsPartial({ owner: owner.publicKey, allowance: a.allowance })
      .rpc();

    await expectError(spend(a, storeUsdc, 1), "ConstraintHasOne");
    await spend(a, storeUsdc, 1, { signer: newKey });
  });

  it("the owner can change the rules", async () => {
    const a = await newAssistant("raised", weekly(20, 10));
    await expectError(spend(a, storeUsdc, 20), "NeedsApproval");
    await program.methods
      .updateRules(weekly(50, 25))
      .accountsPartial({ owner: owner.publicKey, allowance: a.allowance })
      .rpc();
    await spend(a, storeUsdc, 20);
    expect(await balance(a.vault)).to.equal(30);
  });

  it("only the owner can withdraw", async () => {
    const a = await newAssistant("cashout", weekly(20, 10));
    const ownerBefore = await balance(ownerUsdc);

    await expectError(
      program.methods
        .withdraw(usd(5))
        .accountsPartial({
          owner: stranger.publicKey,
          allowance: a.allowance,
          mint,
          vault: a.vault,
          destination: strangerUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([stranger])
        .rpc(),
      "ConstraintHasOne"
    );

    await program.methods
      .withdraw(usd(5))
      .accountsPartial({
        owner: owner.publicKey,
        allowance: a.allowance,
        mint,
        vault: a.vault,
        destination: ownerUsdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
    expect(await balance(ownerUsdc)).to.equal(ownerBefore + 5);
    expect(await balance(a.vault)).to.equal(45);
  });

  it("firing the assistant returns all funds once payees and requests are cleared", async () => {
    const a = await newAssistant("fired", weekly(20, 10, true), 80);
    await addPayee(a, store.publicKey);
    const request = await requestSpend(a, storeUsdc, 60, "pending");
    const ownerBefore = await balance(ownerUsdc);

    await expectError(closeAllowance(a), "PendingRequests");
    await cancel(a, request, owner);
    await expectError(closeAllowance(a), "PayeesRemaining");
    await removePayee(a, store.publicKey);
    await closeAllowance(a);

    expect(await balance(ownerUsdc)).to.equal(ownerBefore + 80);
    expect(await connection.getAccountInfo(a.allowance)).to.equal(null);
    expect(await connection.getAccountInfo(a.vault)).to.equal(null);
  });

  // ----- hardening (security review) -----

  it("rejects Token-2022 mints, whose extensions could bypass the rules", async () => {
    const mint22 = await createMint(connection, owner, owner.publicKey, null, 6, undefined, undefined, TOKEN_2022_PROGRAM_ID);
    const agentId = sha256("openhermit:token-2022");
    const allowance = allowancePda(agentId);
    await expectError(
      program.methods
        .createAllowance(agentId, Keypair.generate().publicKey, weekly(20, 10))
        .accountsPartial({
          owner: owner.publicKey,
          allowance,
          mint: mint22,
          vault: getAssociatedTokenAddressSync(mint22, allowance, true, TOKEN_2022_PROGRAM_ID),
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc(),
      "UnsupportedMint"
    );
  });

  it("an attacker pre-creating the vault can't block the allowance", async () => {
    const name = "pre-created-vault";
    const allowance = allowancePda(sha256(`openhermit:${name}`));
    // Anyone may create an ATA for any owner, including a PDA that doesn't exist yet.
    await createAssociatedTokenAccount(connection, owner, mint, allowance, undefined, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, true);
    const a = await newAssistant(name, weekly(20, 10));
    expect(await balance(a.vault)).to.equal(50);
  });

  it("an approval fails if the destination changed owner after the request", async () => {
    const a = await newAssistant("owner-swap", weekly(20, 10), 300);
    const shop = Keypair.generate();
    // A keypair token account (not an ATA), owned by the shop when the request is made.
    const account = await createAccount(connection, owner, mint, shop.publicKey, Keypair.generate());
    const request = await requestSpend(a, account, 100, "invoice");
    expect((await program.account.spendRequest.fetch(request)).destinationOwner.toBase58()).to.equal(shop.publicKey.toBase58());

    // Before the owner taps Yes, the account is handed to someone else.
    await setAuthority(connection, owner, account, shop, AuthorityType.AccountOwner, stranger.publicKey);
    await expectError(approve(a, request, account), "DestinationOwnerChanged");
    expect(await balance(a.vault)).to.equal(300);
  });

  it("requests made by a replaced session key can't be approved", async () => {
    const a = await newAssistant("stale-key", weekly(20, 10), 300);
    const request = await requestSpend(a, storeUsdc, 100, "made by the old key");
    await program.methods
      .setAgent(Keypair.generate().publicKey)
      .accountsPartial({ owner: owner.publicKey, allowance: a.allowance })
      .rpc();
    await expectError(approve(a, request, storeUsdc), "StaleRequest");
    await cancel(a, request, owner);
    expect(await balance(a.vault)).to.equal(300);
  });

  it("caps open spend requests at 16", async () => {
    const a = await newAssistant("request-spam", weekly(20, 10), 0);
    for (let i = 0; i < 16; i++) await requestSpend(a, storeUsdc, 50, `request ${i}`);
    await expectError(requestSpend(a, storeUsdc, 50, "one too many"), "TooManyPendingRequests");
    expect((await program.account.allowance.fetch(a.allowance)).pendingRequests).to.equal(16);
  });
});
