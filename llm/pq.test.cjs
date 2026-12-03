// node llm/pq.test.cjs: the client side of post-quantum keys, checked without a chain.
// (rollup/sequencer checks the same formats from the other side; story-check --pq checks
// both ends together on a local node.)

const assert = require("assert");
const crypto = require("crypto");
const { Keypair, PublicKey, SystemProgram, Transaction } = require("@solana/web3.js");
const pq = require("./pq.cjs");

const CONTEXT = Buffer.from("neuron-network/tx/v1");
const sha256 = (...parts) => parts.reduce((h, p) => h.update(p), crypto.createHash("sha256")).digest();

// See the cross-check at the end. Changing any of this changes the hash on both sides.
const CROSS_KEYS = 6;
const CROSS_MESSAGES = 4;
const CROSS_CHECK = "d5e0c220a10a6958b97f5e8d73756a79eb3f7ddb4208bb3f1230c0ac7128a264";
const [C_TILDE, Z_BYTES, HINT_BYTES] = [32, 2304, 84]; // an ML-DSA-44 signature's three parts

function crossCheck(lib) {
  const all = crypto.createHash("sha256");
  const flip = (sig, bit) => {
    const out = Uint8Array.from(sig);
    out[bit >> 3] ^= 1 << (bit & 7);
    return out;
  };
  const yes = (sig, msg, pk, context = CONTEXT) => {
    try {
      return lib.verify(sig, msg, pk, { context });
    } catch (_) {
      return false; // a wrong length
    }
  };
  let [total, accepted] = [0, 0];
  const record = (bits) => {
    all.update(Buffer.from(bits.map(Number)));
    total += bits.length;
    accepted += bits.filter(Boolean).length;
  };
  const keys = [];
  for (let k = 0; k < CROSS_KEYS; k++) keys.push(lib.keygen(Uint8Array.from(sha256(Buffer.from("neuron-pq-cross-key"), Buffer.from([k])))));
  for (let k = 0; k < CROSS_KEYS; k++) {
    const { publicKey, secretKey } = keys[k];
    all.update(publicKey);
    for (let m = 0; m < CROSS_MESSAGES; m++) {
      const msg = Uint8Array.from(sha256(Buffer.from("neuron-pq-cross-msg"), Buffer.from([k, m])));
      const sig = lib.sign(msg, secretKey, { context: CONTEXT, extraEntropy: false });
      all.update(sig);
      const other = Uint8Array.from(msg);
      other[0] ^= 1;
      record([
        yes(sig, msg, publicKey),
        // One bit off in each part of the signature: the challenge, the response, the hints.
        yes(flip(sig, (k * 37 + m * 11) % (C_TILDE * 8)), msg, publicKey),
        yes(flip(sig, C_TILDE * 8 + ((k * 1009 + m * 7919) % (Z_BYTES * 8))), msg, publicKey),
        yes(flip(sig, (C_TILDE + Z_BYTES) * 8 + ((k * 53 + m * 29) % (HINT_BYTES * 8))), msg, publicKey),
        yes(sig, other, publicKey),
        yes(sig, msg, keys[(k + 1) % CROSS_KEYS].publicKey),
        yes(sig, msg, publicKey, Buffer.from("neuron-network/tx/v2")),
        yes(sig.subarray(0, sig.length - 1), msg, publicKey),
      ]);
      if (k === 0 && m === 0) {
        // The hints are where encodings can be bent without changing a number: every bit.
        const bits = [];
        for (let b = 0; b < HINT_BYTES * 8; b++) bits.push(yes(flip(sig, (C_TILDE + Z_BYTES) * 8 + b), msg, publicKey));
        record(bits);
      }
    }
  }
  return { hash: all.digest("hex"), total, accepted, rejected: total - accepted };
}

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

  // Read back from the wire bytes alone, as anyone checking a landed transaction would.
  const read = pq.attestationsOf(wire);
  assert.ok(read.digest.equals(digest), "the digest that was signed, recomputed from the wire");
  assert.strictEqual(read.attestations.length, 2);
  [[payer, payerKey], [cosigner, cosignerKey]].forEach(([who, k], n) => {
    const a = read.attestations[n];
    assert.ok(a.signer.equals(who.publicKey) && a.keyHash.equals(k.keyHash) && a.signsTheTransaction);
    assert.ok(pq.verify(k.publicKey, read.digest, a.signature));
    assert.ok(!pq.verify(k.publicKey, sha256(read.digest), a.signature));
    assert.ok(!pq.verify(k.publicKey.subarray(1), read.digest, a.signature), "a malformed key is a no, not a throw");
  });
  assert.ok(!pq.verify(payerKey.publicKey, read.digest, read.attestations[1].signature), "each under its own key");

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

  // The two implementations agree. The chain verifies with Rust's `ml-dsa`; this side signs
  // with @noble/post-quantum. Both derive the same keys from the same seeds, sign the same
  // messages deterministically, and try the same broken variants; everything they produce
  // goes into one hash, which rollup/sequencer/tests/post_quantum.rs computes too
  // (`ml_dsa_44_agrees_with_the_javascript_implementation`). The same hash on both sides
  // means the same public keys, the same signature bytes and the same yes or no every time.
  const agreed = crossCheck(lib);
  assert.strictEqual(agreed.hash, CROSS_CHECK, "this side and the chain's verifier disagree");
  assert.deepStrictEqual([agreed.accepted, agreed.rejected], [CROSS_KEYS * CROSS_MESSAGES, agreed.total - CROSS_KEYS * CROSS_MESSAGES], "only the untouched signatures verify");

  console.log(`pq.test: ok (${agreed.total} verifications agree with the chain's verifier)`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
