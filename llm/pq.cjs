// Post-quantum keys for Neuron Network transactions: the client side of
// rollup/sequencer/src/pq.rs, which is the reference for every byte here.
//
// A transaction keeps its ordinary Ed25519 signatures. A signer that has registered a
// post-quantum key also adds an Attest instruction carrying a signature by that key over the
// whole message. Once the signer's record says "required", the chain admits nothing from that
// signer without one.
//
//   await load();                              // once: the signing library is an ES module
//   const key = PqKey.generate();              // or PqKey.read(file)
//   const ixs = await registerIxs(conn, payer.publicKey, owner.publicKey, key);
//   ...build a legacy Transaction that ends with attestIx(signer, key) per attesting signer...
//   attest(tx, new Map([[signer.toBase58(), key]]));   // fills the signatures in
//   send(signedWire(tx, ed25519Signers));              // signs and encodes, no 1,232-byte limit
//
// web3.js can't write a message over Solana's 1,232 bytes (an attestation alone is 2,486),
// so the message is encoded and Ed25519-signed here: `messageBytes` and `signedWire`.

const crypto = require("crypto");
const fs = require("fs");
const { PublicKey, SystemProgram, TransactionInstruction } = require("@solana/web3.js");

const PROGRAM_ID = new PublicKey("NeuronPostQuantumKeys1111111111111111111111");
const NATIVE_LOADER = new PublicKey("NativeLoader1111111111111111111111111111111");
const RECORD_SEED = "pq";
const SCHEME_ML_DSA_44 = 1;
const PUBLIC_KEY_LEN = 1312;
const SIGNATURE_LEN = 2420;
const MESSAGE_DOMAIN = Buffer.from("neuron-pq-tx-v1");
const SIGNING_CONTEXT = Buffer.from("neuron-network/tx/v1");
const KEY_DOMAIN = Buffer.from("neuron-pq-key-v1");
// A record: version, scheme, flags, 5 zero bytes, owner (32), key hash (32), key length (2), key.
const RECORD_HEADER_LEN = 74;
const RECORD_SIZE = RECORD_HEADER_LEN + PUBLIC_KEY_LEN;
// Attest data: tag, scheme, signer (32), key hash (32), then the signature.
const ATTEST_HEADER_LEN = 66;
const TAG = { register: 0, setRequired: 1, rotate: 2, attest: 3 };

const sha256 = (...parts) => {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

let mlDsa = null;
/** Loads the signing library (an ES module). Call once before making or using keys. */
async function load() {
  if (!mlDsa) mlDsa = (await import("@noble/post-quantum/ml-dsa.js")).ml_dsa44;
  return mlDsa;
}
function lib() {
  if (!mlDsa) throw new Error("pq: call `await load()` first");
  return mlDsa;
}

/** An ML-DSA-44 key pair, kept as its 32-byte seed (FIPS 204 key generation is a function of it). */
class PqKey {
  constructor(seed) {
    if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("pq: a key seed is 32 bytes");
    const { publicKey, secretKey } = lib().keygen(Uint8Array.from(seed));
    this.seed = Buffer.from(seed);
    this.scheme = SCHEME_ML_DSA_44;
    this.publicKey = Buffer.from(publicKey);
    this.secretKey = secretKey;
    this.keyHash = keyHash(this.scheme, this.publicKey);
  }
  static generate() {
    return new PqKey(crypto.randomBytes(32));
  }
  /** Reads a key file written by `write`. */
  static read(file) {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (j.scheme !== "ml-dsa-44") throw new Error(`${file}: unknown scheme ${j.scheme}`);
    return new PqKey(Buffer.from(j.seed, "hex"));
  }
  /** Reads `file`, or makes a key and writes it there (owner-only, like a keypair file). */
  static readOrCreate(file) {
    if (fs.existsSync(file)) return PqKey.read(file);
    const key = PqKey.generate();
    key.write(file);
    return key;
  }
  write(file) {
    fs.writeFileSync(file, JSON.stringify({ scheme: "ml-dsa-44", seed: this.seed.toString("hex") }), { mode: 0o600 });
  }
  /** Signs a 32-byte digest from `signingDigest`. */
  sign(digest) {
    return Buffer.from(lib().sign(digest, this.secretKey, { context: SIGNING_CONTEXT }));
  }
}

/** What a record and an Attest name a key by. */
function keyHash(scheme, publicKey) {
  return sha256(KEY_DOMAIN, Buffer.from([scheme]), publicKey);
}

/** Where `owner`'s record lives. */
function recordAddress(owner) {
  return PublicKey.createWithSeed(owner, RECORD_SEED, PROGRAM_ID);
}

/** `owner`'s record, or null if it has registered no key. */
async function readRecord(connection, owner, commitment = "processed") {
  const a = await connection.getAccountInfo(await recordAddress(owner), commitment);
  if (!a || !a.owner.equals(PROGRAM_ID) || a.data.length < RECORD_HEADER_LEN || a.data[0] !== 1) return null;
  const n = a.data.readUInt16LE(72);
  return {
    scheme: a.data[1],
    required: (a.data[2] & 1) === 1,
    owner: new PublicKey(a.data.subarray(8, 40)),
    keyHash: Buffer.from(a.data.subarray(40, 72)),
    publicKey: Buffer.from(a.data.subarray(RECORD_HEADER_LEN, RECORD_HEADER_LEN + n)),
  };
}

/**
 * Whether the chain at `connection` has post-quantum keys switched on: the program is there.
 * Lamports alone don't count. Before the switch the address is an ordinary one that anyone
 * can pay.
 */
async function isActive(connection) {
  const a = await connection.getAccountInfo(PROGRAM_ID, "processed");
  return a !== null && a.executable && a.owner.equals(NATIVE_LOADER);
}

const ix = (keys, data) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data });
const recordAndOwner = (record, owner) => [
  { pubkey: record, isSigner: false, isWritable: true },
  { pubkey: owner, isSigner: true, isWritable: false },
];

/**
 * One signer's attestation, its signature still zero: `attest` fills it in once the message
 * is complete. It lists the signer, so a key that signs the transaction but that no other
 * instruction mentions is still one of its signers.
 */
function attestIx(signer, key) {
  const data = Buffer.concat([Buffer.from([TAG.attest, key.scheme]), signer.toBuffer(), key.keyHash, Buffer.alloc(SIGNATURE_LEN)]);
  return ix([{ pubkey: signer, isSigner: true, isWritable: false }], data);
}

/**
 * The instructions that register `key` for `owner`: its record account (paid for by `payer`),
 * and Register. The transaction also needs `attestIx(owner, key)`: proof the owner holds the key.
 */
async function registerIxs(connection, payer, owner, key) {
  const record = await recordAddress(owner);
  const rent = await connection.getMinimumBalanceForRentExemption(RECORD_SIZE);
  const there = await connection.getAccountInfo(record, "processed");
  const register = ix(recordAndOwner(record, owner), Buffer.concat([Buffer.from([TAG.register, key.scheme]), key.publicKey]));
  if (!there) {
    return [SystemProgram.createAccountWithSeed({ fromPubkey: payer, newAccountPubkey: record, basePubkey: owner, seed: RECORD_SEED, lamports: rent, space: RECORD_SIZE, programId: PROGRAM_ID }), register];
  }
  if (there.owner.equals(PROGRAM_ID)) {
    // The record was made and never filled (an earlier run stopped in between).
    if (there.data.length !== RECORD_SIZE || there.data[0] !== 0) throw new Error(`pq: ${owner.toBase58()} already has a record`);
    return [register];
  }
  // Someone sent lamports to the record's address, where anyone can: creating an account
  // there would fail, so top it up and make it the record in place. Only `owner` can.
  if (!there.owner.equals(SystemProgram.programId) || there.data.length !== 0) throw new Error(`pq: the record address of ${owner.toBase58()} is taken`);
  return [
    ...(there.lamports < rent ? [SystemProgram.transfer({ fromPubkey: payer, toPubkey: record, lamports: rent - there.lamports })] : []),
    SystemProgram.allocate({ accountPubkey: record, basePubkey: owner, seed: RECORD_SEED, space: RECORD_SIZE, programId: PROGRAM_ID }),
    register,
  ];
}

/** Turns "required" on or off for `owner`. Needs an attestation by its registered key. */
async function setRequiredIx(owner, required, key) {
  return ix(recordAndOwner(await recordAddress(owner), owner), Buffer.concat([Buffer.from([TAG.setRequired, required ? 1 : 0]), key.keyHash]));
}

/** Replaces `owner`'s key. Needs attestations by the current key and the new one. */
async function rotateIx(owner, current, next) {
  return ix(recordAndOwner(await recordAddress(owner), owner), Buffer.concat([Buffer.from([TAG.rotate, next.scheme]), current.keyHash, next.publicKey]));
}

function shortvec(n) {
  const out = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if (!n) return Buffer.from([...out, b]);
    out.push(b | 0x80);
  }
}

/**
 * The message of `tx` (a legacy Transaction with its fee payer and blockhash set) as it is
 * signed: what `tx.serializeMessage()` returns, without its 1,232-byte limit.
 */
function messageBytes(tx) {
  const m = tx.compileMessage();
  const h = m.header;
  const parts = [
    Buffer.from([h.numRequiredSignatures, h.numReadonlySignedAccounts, h.numReadonlyUnsignedAccounts]),
    shortvec(m.accountKeys.length),
    ...m.accountKeys.map((k) => k.toBuffer()),
    new PublicKey(m.recentBlockhash).toBuffer(), // a blockhash is 32 bytes in base58, like a key
    shortvec(m.instructions.length),
  ];
  // The compiled instructions are in the transaction's order; their data is taken from the
  // transaction (the compiled copy is base58 text).
  m.instructions.forEach((c, i) => {
    const data = tx.instructions[i].data;
    parts.push(Buffer.from([c.programIdIndex]), shortvec(c.accounts.length), Buffer.from(c.accounts), shortvec(data.length), data);
  });
  return Buffer.concat(parts);
}

const isAttest = (i) => i.programId.equals(PROGRAM_ID) && i.data[0] === TAG.attest && i.data.length > ATTEST_HEADER_LEN;

/** What attestations sign: the message with every Attest signature zero, under a domain tag. */
function signingDigest(tx) {
  for (const i of tx.instructions) {
    if (isAttest(i) && i.data.subarray(ATTEST_HEADER_LEN).some((b) => b !== 0)) throw new Error("pq: the transaction is already attested");
  }
  return sha256(MESSAGE_DOMAIN, messageBytes(tx));
}

/**
 * Fills in every Attest signature of `tx` (a legacy Transaction with its fee payer and
 * blockhash set). `keys` maps a signer (base58) to its PqKey. Ed25519-sign afterwards
 * (`signedWire`): those signatures cover the attestations.
 */
function attest(tx, keys) {
  const digest = signingDigest(tx);
  for (const i of tx.instructions) {
    if (!isAttest(i)) continue;
    const signer = new PublicKey(i.data.subarray(2, 34)).toBase58();
    const key = keys.get(signer);
    if (!key || !key.keyHash.equals(i.data.subarray(34, ATTEST_HEADER_LEN))) throw new Error(`pq: no key for the attestation by ${signer}`);
    // A fresh buffer: an instruction's data may be shared with whoever built it.
    i.data = Buffer.concat([i.data.subarray(0, ATTEST_HEADER_LEN), key.sign(digest)]);
  }
  return tx;
}

const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const ed25519Sign = (keypair, message) =>
  crypto.sign(null, message, crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, Buffer.from(keypair.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" }));

/**
 * `tx` signed by `signers` (Keypairs, in any order; every signer the message needs must be
 * there) as it goes on the wire: the signatures, then the message. For a transaction web3.js
 * can serialize, the same bytes as `tx.sign(...signers); tx.serialize()`.
 */
function signedWire(tx, signers) {
  const message = messageBytes(tx);
  const m = tx.compileMessage();
  const sigs = m.accountKeys.slice(0, m.header.numRequiredSignatures).map((k) => {
    const kp = signers.find((s) => s.publicKey.equals(k));
    if (!kp) throw new Error(`pq: ${k.toBase58()} must sign and isn't among the signers`);
    return ed25519Sign(kp, message);
  });
  return Buffer.concat([shortvec(sigs.length), ...sigs, message]);
}

/** Whether `signature` is `key`'s (its public key bytes) over a digest from `signingDigest`. */
function verify(publicKey, digest, signature) {
  try {
    return lib().verify(Uint8Array.from(signature), Uint8Array.from(digest), Uint8Array.from(publicKey), { context: SIGNING_CONTEXT });
  } catch (_) {
    return false; // a key or signature of the wrong length
  }
}

/**
 * The attestations in a transaction as it went on the wire (what getTransaction returns with
 * `encoding: "base64"`), read straight from its bytes: for each, the signer, the key's hash
 * and the signature, plus the digest they all sign. Nothing here trusts the node: check each
 * against the signer's registered public key with `verify`.
 */
function attestationsOf(wire) {
  let at = 0;
  const byte = () => wire[at++];
  const vec = () => {
    let n = 0;
    for (let shift = 0; ; shift += 7) {
      const b = byte();
      n |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return n;
    }
  };
  // (`at += vec()` would add to the position from before the count was read.)
  const signatures = vec();
  at += signatures * 64; // the Ed25519 signatures
  const message = Buffer.from(wire.subarray(at));
  const start = at;
  const signers = byte();
  at += 2;
  const keys = [];
  for (let n = vec(); n > 0; n--) keys.push(new PublicKey(wire.subarray(at, (at += 32))));
  at += 32; // the blockhash
  const found = [];
  for (let n = vec(); n > 0; n--) {
    const program = keys[byte()];
    const accounts = vec();
    at += accounts; // their indexes, one byte each
    const len = vec();
    const data = wire.subarray(at, at + len);
    if (program.equals(PROGRAM_ID) && data[0] === TAG.attest && len > ATTEST_HEADER_LEN) {
      const signer = new PublicKey(data.subarray(2, 34));
      found.push({
        signer,
        scheme: data[1],
        keyHash: Buffer.from(data.subarray(34, ATTEST_HEADER_LEN)),
        signature: Buffer.from(data.subarray(ATTEST_HEADER_LEN)),
        signsTheTransaction: keys.slice(0, signers).some((k) => k.equals(signer)),
      });
      // What was signed has every attestation's signature zero.
      message.fill(0, at - start + ATTEST_HEADER_LEN, at - start + len);
    }
    at += len;
  }
  if (at !== wire.length) throw new Error("pq: not a legacy transaction");
  return { digest: sha256(MESSAGE_DOMAIN, message), attestations: found };
}

module.exports = {
  PROGRAM_ID,
  SCHEME_ML_DSA_44,
  PUBLIC_KEY_LEN,
  SIGNATURE_LEN,
  RECORD_SIZE,
  ATTEST_HEADER_LEN,
  load,
  PqKey,
  keyHash,
  recordAddress,
  readRecord,
  isActive,
  attestIx,
  registerIxs,
  setRequiredIx,
  rotateIx,
  messageBytes,
  signingDigest,
  attest,
  signedWire,
  verify,
  attestationsOf,
};
