import * as anchor from "@coral-xyz/anchor";
import { expect } from "chai";
import { createHash } from "crypto";

/**
 * One commitment level everywhere ("confirmed"). Mixing processed writes with
 * confirmed simulations makes reads race the previous transaction.
 */
export function confirmedProvider(): anchor.AnchorProvider {
  const env = anchor.AnchorProvider.env();
  const provider = new anchor.AnchorProvider(
    new anchor.web3.Connection(env.connection.rpcEndpoint, "confirmed"),
    env.wallet,
    { commitment: "confirmed", preflightCommitment: "confirmed" }
  );
  anchor.setProvider(provider);
  return provider;
}

export async function expectError(p: Promise<unknown>, code: string) {
  let err: any;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  if (!err) expect.fail(`expected ${code}, but the transaction succeeded`);
  const got = err?.error?.errorCode?.code ?? err?.message ?? String(err);
  expect(String(got), String(err)).to.include(code);
}

export const sha256 = (s: string) => Array.from(createHash("sha256").update(s).digest());

/** Decode a program's events from a confirmed transaction. */
export async function eventsOf(
  provider: anchor.AnchorProvider,
  program: anchor.Program<any>,
  signature: string
) {
  const tx = await provider.connection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  const parser = new anchor.EventParser(program.programId, program.coder);
  return [...parser.parseLogs(tx!.meta!.logMessages!)];
}
