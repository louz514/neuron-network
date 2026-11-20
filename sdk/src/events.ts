/**
 * Reading Anchor CPI events (`emit_cpi!`). neuron_allowance emits its events as
 * self-CPI instruction data, signed by the program's event-authority PDA, instead
 * of logs: logs are capped per transaction and could be padded to hide a spend.
 */
import { Program, utils } from "@coral-xyz/anchor";
import { Connection } from "@solana/web3.js";

/** Anchor's EVENT_IX_TAG (0x1d9acb512ea545e4) as little-endian bytes. */
const EVENT_IX_TAG_LE = Buffer.from("e445a52e51cb9a1d", "hex");

export interface DecodedEvent {
  name: string;
  data: any;
}

/**
 * Events `program` emitted via CPI in a confirmed transaction. Only successful
 * transactions count, and only inner instructions addressed to the program itself
 * (which only it can produce, because its event authority must sign).
 */
export async function cpiEventsOf(
  connection: Connection,
  program: Program<any>,
  signature: string
): Promise<DecodedEvent[]> {
  const tx = await connection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  if (!tx?.meta || tx.meta.err) return [];
  const keys = tx.transaction.message.getAccountKeys({
    accountKeysFromLookups: tx.meta.loadedAddresses ?? undefined,
  });
  const events: DecodedEvent[] = [];
  for (const group of tx.meta.innerInstructions ?? []) {
    for (const ix of group.instructions) {
      if (!keys.get(ix.programIdIndex)?.equals(program.programId)) continue;
      const data = Buffer.from(utils.bytes.bs58.decode(ix.data));
      if (data.length < 16 || !data.subarray(0, 8).equals(EVENT_IX_TAG_LE)) continue;
      const event = program.coder.events.decode(utils.bytes.base64.encode(data.subarray(8)));
      if (event) events.push(event as DecodedEvent);
    }
  }
  return events;
}
