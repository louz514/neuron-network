// node llm/pq.test.cjs: the client side of post-quantum keys, checked without a chain.
// (rollup/sequencer checks the same formats from the other side; story-check --pq checks
// both ends together on a local node.)

const assert = require("assert");
const crypto = require("crypto");
const { ComputeBudgetProgram, Keypair, Message, PublicKey, SystemProgram, Transaction, TransactionInstruction } = require("@solana/web3.js");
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
  const digest = pq.messageDigest(tx);
  assert.ok(digest.equals(sha256(Buffer.from("neuron-pq-tx-v1"), blank)));
  // What each attestation signs: the message's digest, tied to its signer and its key.
  const signed = (who, k) => pq.signingDigest(digest, who.publicKey, k.keyHash);
  assert.ok(signed(payer, payerKey).equals(sha256(Buffer.from("neuron-pq-attest-v1"), payer.publicKey.toBuffer(), payerKey.keyHash, digest)));
  pq.attest(tx, keys);

  // Both are transaction signers, and each attestation verifies over its own digest only.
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
    assert.ok(lib.verify(sig, signed(who, k), k.publicKey, { context: CONTEXT }), "the attestation verifies");
    assert.ok(!lib.verify(sig, signed(who, k), k.publicKey), "and only under the context string");
    assert.ok(!lib.verify(sig, digest, k.publicKey, { context: CONTEXT }), "not over the message's digest alone");
    assert.ok(!lib.verify(sig, signed(who === payer ? cosigner : payer, k), k.publicKey, { context: CONTEXT }), "and not for another signer");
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
  assert.throws(() => pq.messageDigest(tx), /already attested/);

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
  assert.ok(read.messageDigest.equals(digest), "the message's digest, recomputed from the wire");
  assert.deepStrictEqual(read.signers.map(String), [payer, cosigner].map((k) => k.publicKey.toBase58()), "the fee payer first");
  assert.strictEqual(read.attestations.length, 2);
  [[payer, payerKey], [cosigner, cosignerKey]].forEach(([who, k], n) => {
    const a = read.attestations[n];
    assert.ok(a.signer.equals(who.publicKey) && a.keyHash.equals(k.keyHash) && a.signsTheTransaction);
    assert.ok(a.digest.equals(signed(who, k)), "what it signed, recomputed from the wire");
    assert.ok(pq.verify(k.publicKey, a.digest, a.signature));
    assert.ok(!pq.verify(k.publicKey, sha256(a.digest), a.signature));
    assert.ok(!pq.verify(k.publicKey.subarray(1), a.digest, a.signature), "a malformed key is a no, not a throw");
  });
  assert.ok(!pq.verify(payerKey.publicKey, read.attestations[1].digest, read.attestations[1].signature), "each under its own key");

  // One key behind two signers: each gets a signature of its own, and neither serves the other.
  const shared = build();
  shared.instructions[2] = pq.attestIx(cosigner.publicKey, payerKey);
  pq.attest(shared, new Map([[payer.publicKey.toBase58(), payerKey], [cosigner.publicKey.toBase58(), payerKey]]));
  const [forPayer, forCosigner] = pq.attestationsOf(pq.signedWire(shared, [payer, cosigner])).attestations;
  assert.ok(pq.verify(payerKey.publicKey, forPayer.digest, forPayer.signature) && pq.verify(payerKey.publicKey, forCosigner.digest, forCosigner.signature));
  assert.ok(!pq.verify(payerKey.publicKey, forCosigner.digest, forPayer.signature) && !pq.verify(payerKey.publicKey, forPayer.digest, forCosigner.signature));

  // Replacing a key takes an attestation by the old one and by the new one, for the same signer.
  const next = pq.PqKey.generate();
  const rotation = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash });
  rotation.add(await pq.rotateIx(payer.publicKey, payerKey, next), pq.attestIx(payer.publicKey, payerKey), pq.attestIx(payer.publicKey, next));
  assert.throws(() => pq.attest(rotation, new Map([[payer.publicKey.toBase58(), payerKey]])), /no key for the attestation/);
  pq.attest(rotation, new Map([[payer.publicKey.toBase58(), [payerKey, next]]]));
  const rotated = pq.attestationsOf(pq.signedWire(rotation, [payer])).attestations;
  assert.deepStrictEqual(rotated.map((a) => a.keyHash.toString("hex")), [payerKey, next].map((k) => k.keyHash.toString("hex")));
  [payerKey, next].forEach((k, n) => assert.ok(pq.verify(k.publicKey, rotated[n].digest, rotated[n].signature), "each by the key it names"));

  // For a transaction web3.js can write, the same bytes it writes.
  const small = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash })
    .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: owner.publicKey, lamports: 5 }))
    .add(SystemProgram.transfer({ fromPubkey: cosigner.publicKey, toPubkey: record, lamports: 7 }));
  assert.ok(pq.messageBytes(small).equals(small.serializeMessage()));
  const ours = pq.signedWire(small, [payer, cosigner]);
  small.sign(payer, cosigner);
  assert.ok(ours.equals(small.serialize()));

  // An attestation nobody has the key for is an error, not a zero signature on the wire,
  // and it leaves the transaction as it was: nothing is half attested.
  const partly = build();
  assert.throws(() => pq.attest(partly, new Map([[payer.publicKey.toBase58(), payerKey]])), /no key for the attestation/);
  assert.ok(pq.messageBytes(partly).equals(blank), "untouched");
  pq.attest(partly, keys);

  // A large instruction (a model write is 60 KB) builds in milliseconds. web3.js alone takes
  // seconds to compile one, which is why `layout` compiles a copy without the data.
  const large = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash });
  const blob = crypto.randomBytes(60 * 1024);
  large.add(new TransactionInstruction({ programId: owner.publicKey, keys: [{ pubkey: record, isSigner: false, isWritable: true }], data: blob }), pq.attestIx(payer.publicKey, payerKey));
  const started = Date.now();
  const largeWire = pq.signedWire(pq.attest(large, keys), [payer]);
  assert.ok(Date.now() - started < 2000, `a 60 KB transaction took ${Date.now() - started} ms to build`);
  assert.ok(largeWire.includes(blob) && pq.attestationsOf(largeWire).attestations.length === 1);

  // Random transactions: the message is byte for byte what web3.js writes when it can write
  // it, and always reads back (with web3.js's own reader) as the layout web3.js compiles.
  const pool = Array.from({ length: 10 }, () => Keypair.generate());
  const programs = [SystemProgram.programId, ComputeBudgetProgram.programId, pq.PROGRAM_ID, Keypair.generate().publicKey, pool[3].publicKey];
  const pick = (list) => list[crypto.randomInt(list.length)];
  let written = 0;
  for (let n = 0; n < 400; n++) {
    const feePayer = pick(pool);
    const random = new Transaction({ feePayer: feePayer.publicKey, recentBlockhash: new PublicKey(crypto.randomBytes(32)).toBase58() });
    for (let i = 1 + crypto.randomInt(4); i > 0; i--) {
      const accounts = Array.from({ length: crypto.randomInt(7) }, () => ({ pubkey: pick(pool).publicKey, isSigner: crypto.randomInt(4) === 0, isWritable: crypto.randomInt(2) === 0 }));
      random.add(new TransactionInstruction({ programId: pick(programs), keys: accounts, data: crypto.randomBytes(pick([0, 1, 66, 127, 128, 300])) }));
    }
    const compiled = random.compileMessage();
    const bytes = pq.messageBytes(random);
    const back = Message.from(bytes);
    assert.deepStrictEqual([back.header, back.accountKeys.map(String), back.recentBlockhash], [compiled.header, compiled.accountKeys.map(String), compiled.recentBlockhash]);
    back.instructions.forEach((ix, i) => assert.deepStrictEqual([ix.programIdIndex, ix.accounts], [compiled.instructions[i].programIdIndex, compiled.instructions[i].accounts]));
    if (bytes.length <= 1232 - 1 - 64 * compiled.header.numRequiredSignatures) {
      assert.ok(bytes.equals(random.serializeMessage()), "the bytes web3.js writes");
      written++;
    }
  }
  assert.ok(written > 100, `only ${written} of 400 were small enough to compare with web3.js`);

  // Key files round-trip, are owner-only, and are never half written or replaced.
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pq-test-"));
  const file = path.join(dir, "key.json");
  const made = pq.PqKey.readOrCreate(file);
  assert.ok(pq.PqKey.readOrCreate(file).publicKey.equals(made.publicKey));
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepStrictEqual(fs.readdirSync(dir), ["key.json"], "no temporary file left behind");
  // A name that is taken stays what it was.
  pq.createSecretFile(file, "something else");
  assert.ok(pq.PqKey.read(file).publicKey.equals(made.publicKey));
  assert.deepStrictEqual(fs.readdirSync(dir), ["key.json"]);
  // A file others could read (copied in by hand) is closed to them when it is read.
  fs.chmodSync(file, 0o644);
  pq.PqKey.read(file);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  // A damaged file is named, and nothing it holds is quoted, start after start.
  const damaged = path.join(dir, "damaged.json");
  fs.writeFileSync(damaged, `{"scheme":"ml-dsa-44","seed":"${made.seed.toString("hex").slice(0, 40)}`);
  for (const read of [pq.PqKey.read, pq.PqKey.readOrCreate]) {
    assert.throws(() => read(damaged), (e) => e.message.includes(damaged) && !e.message.includes(made.seed.toString("hex").slice(0, 8)));
  }
  fs.writeFileSync(damaged, "");
  assert.throws(() => pq.PqKey.readOrCreate(damaged), (e) => e.message.includes(damaged));
  assert.strictEqual(fs.readFileSync(damaged, "utf8"), "", "and it is left for a person to look at");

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
