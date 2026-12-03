// node llm/pq.test.cjs: the client side of post-quantum keys, checked without a chain.
// (rollup/sequencer checks the same formats from the other side; story-check --pq checks
// both ends together on a local node.)

const assert = require("assert");
const crypto = require("crypto");
const { Keypair, PublicKey, SystemProgram, Transaction } = require("@solana/web3.js");
const pq = require("./pq.cjs");

const CONTEXT = Buffer.from("neuron-network/tx/v1");
const sha256 = (...parts) => parts.reduce((h, p) => h.update(p), crypto.createHash("sha256")).digest();

(async () => {
  const lib = await pq.load();
  const blockhash = new PublicKey(crypto.randomBytes(32)).toBase58();

  // A key is its seed.
  const seed = Buffer.alloc(32, 7);
  const key = new pq.PqKey(seed);
  assert.strictEqual(key.publicKey.length, pq.PUBLIC_KEY_LEN);
  assert.ok(key.publicKey.equals(new pq.PqKey(seed).publicKey), "the same seed gives the same key");
  assert.ok(key.keyHash.equals(sha256(Buffer.from("neuron-pq-key-v1"), Buffer.from([1]), key.publicKey)));
  assert.strictEqual(pq.RECORD_SIZE, 1386);

  // The record address is the seeded address the chain derives.
  const owner = Keypair.generate();
  const record = await pq.recordAddress(owner.publicKey);
  assert.ok(record.equals(await PublicKey.createWithSeed(owner.publicKey, "pq", pq.PROGRAM_ID)));

  // A transfer by a payer and a co-signer nothing else mentions, both attested.
  const payer = Keypair.generate();
  const cosigner = Keypair.generate();
  const [payerKey, cosignerKey] = [pq.PqKey.generate(), pq.PqKey.generate()];
  const keys = new Map([
    [payer.publicKey.toBase58(), payerKey],
    [cosigner.publicKey.toBase58(), cosignerKey],
  ]);
  const build = () => {
    const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash });
    tx.add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: owner.publicKey, lamports: 5 }));
    tx.add(pq.attestIx(payer.publicKey, payerKey), pq.attestIx(cosigner.publicKey, cosignerKey));
    return tx;
  };
  const tx = build();
  const blank = pq.messageBytes(tx);
  const digest = pq.signingDigest(tx);
  assert.ok(digest.equals(sha256(Buffer.from("neuron-pq-tx-v1"), blank)));
  pq.attest(tx, keys);

  // Both are transaction signers, and each attestation verifies over the blank message.
  const message = tx.compileMessage();
  assert.strictEqual(message.header.numRequiredSignatures, 2);
  const attests = tx.instructions.filter((i) => i.programId.equals(pq.PROGRAM_ID));
  assert.strictEqual(attests.length, 2);
  for (const [i, k, who] of [[attests[0], payerKey, payer], [attests[1], cosignerKey, cosigner]]) {
    assert.strictEqual(i.data.length, pq.ATTEST_HEADER_LEN + pq.SIGNATURE_LEN);
    assert.deepStrictEqual([...i.data.subarray(0, 2)], [3, 1]);
    assert.ok(i.data.subarray(2, 34).equals(who.publicKey.toBuffer()));
    assert.ok(i.data.subarray(34, 66).equals(k.keyHash));
    const sig = i.data.subarray(pq.ATTEST_HEADER_LEN);
    assert.ok(lib.verify(sig, digest, k.publicKey, { context: CONTEXT }), "the attestation verifies");
    assert.ok(!lib.verify(sig, digest, k.publicKey), "and only under the context string");
    assert.ok(!lib.verify(sig, sha256(digest), k.publicKey, { context: CONTEXT }), "and only over this message");
  }

  // Zeroing the signatures gives back the message that was signed: what the chain recomputes.
  const signedMessage = pq.messageBytes(tx);
  assert.ok(!signedMessage.equals(blank));
  assert.strictEqual(signedMessage.length, blank.length);
  const zeroed = Buffer.from(signedMessage);
  let at = 0;
  for (const i of attests) {
    at = zeroed.indexOf(i.data.subarray(0, pq.ATTEST_HEADER_LEN), at) + pq.ATTEST_HEADER_LEN;
    zeroed.fill(0, at, at + pq.SIGNATURE_LEN);
  }
  assert.ok(zeroed.equals(blank));
  assert.throws(() => pq.signingDigest(tx), /already attested/);

  // On the wire: the Ed25519 signatures (which cover the attestations), then the message,
  // with no 1,232-byte limit.
  const wire = pq.signedWire(tx, [cosigner, payer]);
  assert.strictEqual(wire.length, 1 + 2 * 64 + signedMessage.length);
  assert.ok(wire.length > 1232);
  assert.strictEqual(wire[0], 2);
  [payer, cosigner].forEach((who, n) => {
    const sig = wire.subarray(1 + 64 * n, 65 + 64 * n);
    const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), who.publicKey.toBuffer()]), format: "der", type: "spki" });
    assert.ok(crypto.verify(null, signedMessage, pub, sig), "signers sign in the message's order");
  });
  assert.throws(() => pq.signedWire(tx, [payer]), /must sign/);

  // For a transaction web3.js can write, the same bytes it writes.
  const small = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash })
    .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: owner.publicKey, lamports: 5 }))
    .add(SystemProgram.transfer({ fromPubkey: cosigner.publicKey, toPubkey: record, lamports: 7 }));
  assert.ok(pq.messageBytes(small).equals(small.serializeMessage()));
  const ours = pq.signedWire(small, [payer, cosigner]);
  small.sign(payer, cosigner);
  assert.ok(ours.equals(small.serialize()));

  // An attestation nobody has the key for is an error, not a zero signature on the wire.
  assert.throws(() => pq.attest(build(), new Map([[payer.publicKey.toBase58(), payerKey]])), /no key for the attestation/);

  // Key files round-trip and are owner-only.
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pq-test-")), "key.json");
  const made = pq.PqKey.readOrCreate(file);
  assert.ok(pq.PqKey.readOrCreate(file).publicKey.equals(made.publicKey));
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);

  console.log("pq.test: ok");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
