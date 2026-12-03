// node llm/pq.chain.test.cjs: the post-quantum client against a real neuron-node, without a
// model (a few seconds). A chain starts without the keys, takes them on at a restart, and
// then every way this client signs, and every refusal it must report, is tried on it.
// (pq.test.cjs checks the formats without a chain; story-check --pq runs a whole story.)
//
// Needs the node (cargo build --release --manifest-path rollup/Cargo.toml -p neuron-node, or
// NEURON_NODE_BIN) and the LLM program's rollup build, which the node puts at genesis.

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { Keypair, SystemProgram, Transaction } = require("@solana/web3.js");
const { startLocalNode, Llm, sleep, ROLLUP } = require("./chain.cjs");
const pq = require("./pq.cjs");

const work = path.join(ROLLUP, "target/pq-chain-test");
const start = (postQuantumKeys) => startLocalNode({ work, programSo: path.join(ROLLUP, "target/deploy/neuron_llm_rollup.so"), blockTimeMs: 50, models: [], keep: true, postQuantumKeys });

(async () => {
  fs.rmSync(work, { recursive: true, force: true });
  await pq.load();
  let node = await start(false);
  let checks = 0;
  const ok = (value, what) => {
    assert.ok(value, what);
    checks++;
  };
  try {
    const payer = node.payer;
    assert.strictEqual(node.postQuantumFrom, null);
    assert.strictEqual(await pq.isActive(node.connection), false);

    // The same chain takes the keys on at its next start, from the block after its tip.
    const tip = await node.connection.getSlot("processed");
    node.stop();
    await node.done;
    node = await start(true);
    const conn = node.connection;
    ok(!node.fresh && node.postQuantumFrom > tip, `keys from slot ${node.postQuantumFrom}, after the tip (${tip})`);
    while ((await conn.getSlot("processed")) < node.postQuantumFrom) await sleep(50);
    ok(await pq.isActive(conn), "the program is on the chain");

    const blockhash = async () => (await conn.getLatestBlockhash("confirmed")).blockhash;
    const to = () => Keypair.generate().publicKey;
    const transfer = (lamports = 1_000_000) => SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to(), lamports });
    /** Sends `wire`; resolves to its signature once it has landed, or to `{ refused }` with the node's words. */
    const send = async (wire) => {
      let signature;
      try {
        signature = await conn.sendRawTransaction(wire, { skipPreflight: true });
      } catch (e) {
        return { refused: String(e.transactionMessage || e.message) };
      }
      for (let i = 0; i < 100; i++) {
        const status = (await conn.getSignatureStatuses([signature])).value[0];
        if (status) return { signature, err: status.err };
        await sleep(50);
      }
      throw new Error(`${signature} did not land`);
    };
    const record = (owner) => pq.readRecord(conn, owner.publicKey);

    // The payer registers a key and requires it.
    const llm = new Llm(conn, payer, node.program, {}, { maxTxBytes: 64 * 1024 });
    const payerKey = pq.PqKey.generate();
    await llm.requirePq(payer, payerKey);
    ok((await record(payer)).required && (await record(payer)).keyHash.equals(payerKey.keyHash), "the payer's key is registered and required");
    await llm.requirePq(payer, payerKey); // again: nothing left to do
    ok((await send(llm.build([transfer()], [], await blockhash()).serialize())).err === null, "signed with both keys, it lands");

    // A voice whose record address someone paid first: it registers all the same.
    const voice = Keypair.generate();
    const voiceKey = pq.PqKey.generate();
    const voiceRecord = await pq.recordAddress(voice.publicKey);
    await llm.sendAll([() => [[SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: voiceRecord, lamports: 1_000_000 })]]], "pay the record address first");
    await llm.requirePq(voice, voiceKey);
    ok((await record(voice)).required, "a record address that held lamports already");
    ok((await conn.getBalance(voiceRecord, "processed")) === (await conn.getMinimumBalanceForRentExemption(pq.RECORD_SIZE)), "topped up to the rent, no more");

    // What the node refuses, it refuses with its reason, at once: not after ten minutes of
    // sending the same thing again.
    const without = new Llm(conn, payer, node.program, {}, { maxTxBytes: 64 * 1024 });
    const started = Date.now();
    await assert.rejects(
      without.sendAll([() => [[transfer()]]], "a transfer", { resendMs: 5_000, timeoutMs: 20_000 }),
      (e) => /a transfer: the node refused the transaction: .*requires its post-quantum key/.test(e.message) && Date.now() - started < 4_000
    );
    checks++;

    // An attestation that names the payer's key and was signed by another.
    const impostor = pq.PqKey.generate();
    const forged = new Transaction({ feePayer: payer.publicKey, recentBlockhash: await blockhash() });
    forged.add(transfer(), pq.attestIx(payer.publicKey, payerKey));
    pq.attest(forged, new Map([[payer.publicKey.toBase58(), { keyHash: payerKey.keyHash, sign: (digest) => impostor.sign(digest) }]]));
    ok(/the post-quantum signature for \S+ doesn't verify/.test((await send(pq.signedWire(forged, [payer]))).refused), "an attestation signed by another key");

    // One bit of a good signature flipped.
    const bent = new Transaction({ feePayer: payer.publicKey, recentBlockhash: await blockhash() });
    bent.add(transfer(), pq.attestIx(payer.publicKey, payerKey));
    pq.attest(bent, llm.pq);
    bent.instructions[1].data[pq.ATTEST_HEADER_LEN + 40] ^= 1;
    ok(/doesn't verify/.test((await send(pq.signedWire(bent, [payer]))).refused), "a signature with one bit flipped");

    // A signature is for one signer. The payer's own, copied into an attestation that is for
    // someone else and registers the payer's key for them, is refused...
    const registerWith = async (owner, signatures) => {
      const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: await blockhash() });
      tx.add(...(await pq.registerIxs(conn, payer.publicKey, owner.publicKey, payerKey)), pq.attestIx(payer.publicKey, payerKey), pq.attestIx(owner.publicKey, payerKey));
      pq.attest(tx, new Map([[payer.publicKey.toBase58(), payerKey], [owner.publicKey.toBase58(), payerKey]]));
      const [payers, owners] = tx.instructions.slice(-2);
      if (signatures === "copied") owners.data = Buffer.concat([owners.data.subarray(0, pq.ATTEST_HEADER_LEN), payers.data.subarray(pq.ATTEST_HEADER_LEN)]);
      return send(pq.signedWire(tx, [payer, owner]));
    };
    const [mallory, second] = [Keypair.generate(), Keypair.generate()];
    ok(new RegExp(`the post-quantum signature for ${mallory.publicKey.toBase58()} doesn't verify`).test((await registerWith(mallory, "copied")).refused), "a signature copied to a second signer");
    ok((await record(mallory)) === null, "and nothing was registered");
    // ...while one key can stand behind two accounts when it signs for each.
    ok((await registerWith(second, "own")).err === null && (await record(second)).keyHash.equals(payerKey.keyHash), "one key behind two accounts, on purpose");

    // A co-signer has to be part of the message, and is signed for once however often it is given.
    assert.throws(() => llm.build([transfer()], [Keypair.generate()], "11111111111111111111111111111111"), /unknown signer/);
    const twice = llm.build([transfer()], [voice, voice], await blockhash()).serialize();
    ok(pq.attestationsOf(twice).attestations.length === 2 && (await send(twice)).err === null, "the same co-signer given twice");

    // The same message built twice carries two different post-quantum signatures, so it is
    // two different transactions on the wire. The chain lets it land once, and the client
    // counts "already landed" as landed.
    const once = [transfer()];
    const hash = await blockhash();
    ok((await send(llm.build(once, [], hash).serialize())).err === null, "the first copy lands");
    const again = await send(llm.build(once, [], hash).serialize());
    ok(/already landed with a post-quantum attestation/.test(again.refused), `the second is refused as already landed: ${again.refused}`);
    const refusing = new Llm(Object.assign(Object.create(conn), { sendRawTransaction: async () => Promise.reject(new Error(again.refused)) }), payer, node.program, {}, { pq: llm.pq });
    await refusing.sendAll([() => [once]], "sent again", { resendMs: 2_000, timeoutMs: 6_000 });
    checks++;

    // Replacing a key: an attestation by the old one and one by the new one.
    const next = pq.PqKey.generate();
    const rotation = new Transaction({ feePayer: payer.publicKey, recentBlockhash: await blockhash() });
    rotation.add(await pq.rotateIx(voice.publicKey, voiceKey, next), pq.attestIx(payer.publicKey, payerKey), pq.attestIx(voice.publicKey, voiceKey), pq.attestIx(voice.publicKey, next));
    pq.attest(rotation, new Map([[payer.publicKey.toBase58(), payerKey], [voice.publicKey.toBase58(), [voiceKey, next]]]));
    ok((await send(pq.signedWire(rotation, [payer, voice]))).err === null, "the rotation lands");
    const rotated = await record(voice);
    ok(rotated.keyHash.equals(next.keyHash) && rotated.required, "the record holds the new key and still requires it");
    // From the next block the old key no longer signs for the voice, and the new one does.
    await sleep(200);
    ok(/names a key that is neither registered/.test((await send(llm.build([transfer()], [voice], await blockhash()).serialize())).refused), "the old key is refused");
    llm.pq.set(voice.publicKey.toBase58(), next);
    ok((await send(llm.build([transfer()], [voice], await blockhash()).serialize())).err === null, "the new key signs");
    // A start that finds another key in the file than the one registered says so.
    await assert.rejects(new Llm(conn, payer, node.program, {}, { pq: llm.pq }).requirePq(voice, voiceKey), /has a different post-quantum key registered/);
    checks++;

    console.log(`pq.chain.test: ok (${checks} checks on a chain that took the keys on at slot ${node.postQuantumFrom})`);
  } finally {
    node.stop();
    await node.done;
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
