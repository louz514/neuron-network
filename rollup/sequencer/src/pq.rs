//! Post-quantum keys for Neuron rollup transactions.
//!
//! A transaction keeps its ordinary Ed25519 signatures. An account can also register a
//! post-quantum key and then require it: from then on a transaction that account signs is
//! only admitted if it also carries a signature by that key (an *attestation*). Someone who
//! can forge the account's Ed25519 signature still can't move it.
//!
//! Two parts, and they must stay in step:
//!
//! * **Admission** (`check` and `Checked::verify`, called from `Rollup::admit`) does everything that needs the
//!   whole transaction: it verifies every attestation and checks that each instruction of
//!   this program is backed by the attestations it names. It reads accounts as they were
//!   when the block started.
//! * **The builtin program** ([`Entrypoint`]) changes records. It checks accounts and state,
//!   and trusts admission for the signatures, which is why it refuses to run by CPI: admission
//!   only sees top-level instructions.
//!
//! What follows from admission reading block-start state: registering, requiring and rotating
//! a key take effect for the *next* block. Until then the previous rules apply (after a
//! `Rotate`, the old key still signs that account's transactions in the same block).
//!
//! # Record
//!
//! One per owner, at `Pubkey::create_with_seed(owner, "pq", PROGRAM_ID)`, owned by this
//! program. The owner makes it with the system program (all zeros, exactly
//! `record_size(scheme)` bytes), then `Register` fills it. Make it with a transfer of the
//! rent and `AllocateWithSeed` (which also hands it to this program), not with
//! `CreateAccountWithSeed`: anyone can send lamports to the address first, and creating an
//! account that already holds lamports fails. BYTE OFFSETS ARE AN INTERFACE: admission and
//! clients read them directly.
//!
//! | offset | size | field                                                        |
//! |-------:|-----:|--------------------------------------------------------------|
//! |      0 |    1 | version: 0 = empty (created, nothing registered), 1 = this   |
//! |      1 |    1 | scheme (`SCHEME_ML_DSA_44` = 1)                              |
//! |      2 |    1 | flags: bit 0 = required                                      |
//! |      3 |    5 | zero                                                         |
//! |      8 |   32 | owner                                                        |
//! |     40 |   32 | key hash: `key_hash(scheme, public key)`                     |
//! |     72 |    2 | public key length, little endian                             |
//! |     74 |    n | public key (1,312 bytes for ML-DSA-44; record = 1,386 bytes) |
//!
//! # Instructions
//!
//! Data is a tag byte, then fixed fields (no length prefixes: the scheme fixes every length).
//!
//! | tag | instruction | data after the tag                                   | accounts                          |
//! |----:|-------------|------------------------------------------------------|-----------------------------------|
//! |   0 | Register    | scheme, public key                                   | record (writable), owner (signer) |
//! |   1 | SetRequired | required (0 or 1), current key hash (32)             | record (writable), owner (signer) |
//! |   2 | Rotate      | scheme, current key hash (32), new public key        | record (writable), owner (signer) |
//! |   3 | Attest      | scheme, signer (32), key hash (32), signature        | none needed; see below            |
//!
//! * `Register` needs an attestation for the owner by the new key in the same transaction
//!   (proof that whoever holds that key signed for this owner).
//! * `SetRequired` needs an attestation by the registered key, named by `current key hash`.
//! * `Rotate` needs attestations by the current key and by the new key.
//! * `Attest` carries one post-quantum signature for one of the transaction's signers. It
//!   changes nothing when it runs and reads no accounts, so any it lists are ignored. The
//!   builder lists the signer itself (read-only, signer): that is what makes a key a signer
//!   of the transaction when no other instruction refers to it, e.g. a key that only
//!   co-signs. An `Attest` whose named signer doesn't sign the transaction is refused.
//!
//! # What an attestation signs
//!
//! Two hashes. `message_digest(message)` is sha256 of `MESSAGE_DOMAIN`, then the serialized
//! message (the bytes Ed25519 signs) with the signature bytes of every `Attest` instruction
//! set to zero. So it covers the whole message, the recent blockhash and every attestation's
//! signer and key hash included, and can't be moved to another transaction.
//!
//! `signing_digest(message digest, signer, key hash)` is sha256 of `ATTEST_DOMAIN`, the
//! signer, the key hash and that message digest: what the one attestation for that signer by
//! that key signs. So a signature is good for one signer only. Two signers that name the same
//! key each need a signature of their own. The scheme signs those 32 bytes with the context
//! string `SIGNING_CONTEXT` (ML-DSA.Sign, FIPS 204 Algorithm 2, no pre-hash).
//!
//! # Replays
//!
//! Duplicates are normally recognised by the first Ed25519 signature. Whoever can forge
//! Ed25519 could sign the same message again with a different signature, so a transaction
//! with an attestation is also remembered by its message: see [`seen_marker`].

use {
    ml_dsa::{EncodedSignature, EncodedVerifyingKey, MlDsa44, VerifyingKey},
    sha2::{Digest, Sha256},
    solana_account::{AccountSharedData, ReadableAccount},
    solana_instruction::{error::InstructionError, AccountMeta, Instruction},
    solana_message::Message,
    solana_program_runtime::declare_process_instruction,
    solana_pubkey::Pubkey,
    solana_signature::Signature,
    solana_svm_log_collector::ic_msg,
    std::collections::HashMap,
};

/// The post-quantum keys program: a builtin of the rollup, like the system program.
pub const PROGRAM_ID: Pubkey = Pubkey::from_str_const("NeuronPostQuantumKeys1111111111111111111111");
/// Name stored in the builtin's account.
pub(crate) const PROGRAM_NAME: &str = "neuron_post_quantum_keys";
/// Seed of an owner's record address.
pub const RECORD_SEED: &str = "pq";

/// ML-DSA-44 (FIPS 204), NIST security category 2.
pub const SCHEME_ML_DSA_44: u8 = 1;
pub const ML_DSA_44_PUBLIC_KEY_LEN: usize = 1312;
pub const ML_DSA_44_SIGNATURE_LEN: usize = 2420;

/// First bytes hashed into `message_digest`.
pub const MESSAGE_DOMAIN: &[u8] = b"neuron-pq-tx-v1";
/// First bytes hashed into `signing_digest`.
pub const ATTEST_DOMAIN: &[u8] = b"neuron-pq-attest-v1";
/// The scheme's context string for attestations (FIPS 204 `ctx`).
pub const SIGNING_CONTEXT: &[u8] = b"neuron-network/tx/v1";
/// First bytes hashed into `key_hash`.
pub const KEY_DOMAIN: &[u8] = b"neuron-pq-key-v1";
/// First bytes hashed into `seen_marker`.
pub const SEEN_DOMAIN: &[u8] = b"neuron-pq-seen-v1";

pub const RECORD_VERSION: u8 = 1;
pub const RECORD_HEADER_LEN: usize = 74;
const FLAG_REQUIRED: u8 = 1;

const TAG_REGISTER: u8 = 0;
const TAG_SET_REQUIRED: u8 = 1;
const TAG_ROTATE: u8 = 2;
const TAG_ATTEST: u8 = 3;
/// An `Attest` instruction's data before its signature: tag, scheme, signer, key hash.
pub const ATTEST_HEADER_LEN: usize = 66;

/// Compute units every instruction of the program costs. Verifying the signatures is paid
/// for by the per-signature fee, as for Ed25519.
pub const COMPUTE_UNITS: u64 = 1_500;

/// Errors of the builtin program (`InstructionError::Custom`).
#[repr(u32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PqError {
    /// The program was invoked by another program. Only top-level instructions are checked
    /// against the transaction's attestations, so only those may run.
    NotTopLevel = 0,
    /// The instruction data isn't one of the four instructions, or a length is wrong.
    Malformed = 1,
    /// The record account isn't at the owner's record address.
    WrongRecordAddress = 2,
    /// The record account isn't owned by this program.
    WrongRecordOwner = 3,
    /// The record account isn't the size this scheme's record needs.
    WrongRecordSize = 4,
    /// `Register` on a record that already holds a key.
    AlreadyRegistered = 5,
    /// `SetRequired` or `Rotate` on a record that holds no key.
    NotRegistered = 6,
    /// The record's key is not the one the instruction names as current.
    KeyChanged = 7,
    /// `Rotate` to the key the record already holds.
    SameKey = 8,
}

impl From<PqError> for InstructionError {
    fn from(e: PqError) -> Self {
        InstructionError::Custom(e as u32)
    }
}

fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// Public key and signature lengths of a scheme, or `None` for a scheme the chain doesn't know.
pub fn scheme_lengths(scheme: u8) -> Option<(usize, usize)> {
    match scheme {
        SCHEME_ML_DSA_44 => Some((ML_DSA_44_PUBLIC_KEY_LEN, ML_DSA_44_SIGNATURE_LEN)),
        _ => None,
    }
}

/// Size of the record account for a key of `scheme`.
pub fn record_size(scheme: u8) -> Option<usize> {
    scheme_lengths(scheme).map(|(public_key, _)| RECORD_HEADER_LEN + public_key)
}

/// Where `owner`'s record lives.
pub fn record_address(owner: &Pubkey) -> Pubkey {
    Pubkey::create_with_seed(owner, RECORD_SEED, &PROGRAM_ID).expect("a short seed and an owner that is no PDA marker")
}

/// How records and attestations name a key.
pub fn key_hash(scheme: u8, public_key: &[u8]) -> [u8; 32] {
    sha256(&[KEY_DOMAIN, &[scheme], public_key])
}

/// Verify an ML-DSA-44 signature (FIPS 204 Algorithm 3, ML-DSA.Verify) over `message` with
/// context string `context`. Wrong lengths, a malformed signature and a context over 255
/// bytes are all just `false`.
pub fn ml_dsa_44_verify(public_key: &[u8], message: &[u8], context: &[u8], signature: &[u8]) -> bool {
    let Ok(public_key) = EncodedVerifyingKey::<MlDsa44>::try_from(public_key) else {
        return false;
    };
    let Ok(signature) = EncodedSignature::<MlDsa44>::try_from(signature) else {
        return false;
    };
    let Some(signature) = ml_dsa::Signature::<MlDsa44>::decode(&signature) else {
        return false;
    };
    VerifyingKey::<MlDsa44>::decode(&public_key).verify_with_context(message, context, &signature)
}

/// Verify an attestation's signature over its `signing_digest`.
pub fn verify_attestation(scheme: u8, public_key: &[u8], digest: &[u8; 32], signature: &[u8]) -> bool {
    match scheme {
        SCHEME_ML_DSA_44 => ml_dsa_44_verify(public_key, digest, SIGNING_CONTEXT, signature),
        _ => false,
    }
}

/// A message as attestations see it, in 32 bytes: its `Attest` signatures count as zero.
/// See the module docs.
pub fn message_digest(message: &Message) -> [u8; 32] {
    let mut blank = message.clone();
    for ix in &mut blank.instructions {
        let to_program = message.account_keys.get(ix.program_id_index as usize) == Some(&PROGRAM_ID);
        if to_program && ix.data.first() == Some(&TAG_ATTEST) && ix.data.len() > ATTEST_HEADER_LEN {
            ix.data[ATTEST_HEADER_LEN..].fill(0);
        }
    }
    let bytes = bincode::serialize(&blank).expect("a message serializes");
    sha256(&[MESSAGE_DOMAIN, &bytes])
}

/// The 32 bytes the attestation for `signer` by the key `key_hash` signs, in a message with
/// this `message_digest`. See the module docs.
pub fn signing_digest(message_digest: &[u8; 32], signer: &Pubkey, key_hash: &[u8; 32]) -> [u8; 32] {
    sha256(&[ATTEST_DOMAIN, signer.as_ref(), key_hash, message_digest])
}

/// What a transaction with attestations is remembered by, next to its first Ed25519
/// signature, for duplicate detection: the same message can't land twice however it is
/// signed. Shaped like a signature so it lives in the same sets (and snapshots) as real
/// ones. Its second half is all ones, which is not a canonical Ed25519 scalar, so no
/// signature that verifies is ever equal to a marker.
pub fn seen_marker(message_digest: &[u8; 32]) -> Signature {
    let mut bytes = [0xFF; 64];
    bytes[..32].copy_from_slice(&sha256(&[SEEN_DOMAIN, message_digest]));
    Signature::from(bytes)
}

// ----- records -----

/// A record that holds a key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    pub scheme: u8,
    pub required: bool,
    pub owner: Pubkey,
    pub key_hash: [u8; 32],
    pub public_key: Vec<u8>,
}

impl Record {
    /// Read a record account's data. `None` for an empty record and for anything that isn't
    /// exactly a version 1 record of a known scheme.
    pub fn unpack(data: &[u8]) -> Option<Self> {
        if data.len() < RECORD_HEADER_LEN || data[0] != RECORD_VERSION {
            return None;
        }
        let scheme = data[1];
        let (public_key_len, _) = scheme_lengths(scheme)?;
        let stored_len = u16::from_le_bytes([data[72], data[73]]) as usize;
        if stored_len != public_key_len || data.len() != RECORD_HEADER_LEN + public_key_len {
            return None;
        }
        Some(Record {
            scheme,
            required: data[2] & FLAG_REQUIRED != 0,
            owner: Pubkey::new_from_array(data[8..40].try_into().expect("32 bytes")),
            key_hash: data[40..72].try_into().expect("32 bytes"),
            public_key: data[RECORD_HEADER_LEN..].to_vec(),
        })
    }

    /// The record account's data.
    pub fn pack(&self) -> Vec<u8> {
        let mut data = vec![0u8; RECORD_HEADER_LEN + self.public_key.len()];
        data[0] = RECORD_VERSION;
        data[1] = self.scheme;
        data[2] = if self.required { FLAG_REQUIRED } else { 0 };
        data[8..40].copy_from_slice(self.owner.as_ref());
        data[40..72].copy_from_slice(&self.key_hash);
        data[72..74].copy_from_slice(&(self.public_key.len() as u16).to_le_bytes());
        data[RECORD_HEADER_LEN..].copy_from_slice(&self.public_key);
        data
    }

    /// `owner`'s record in `account`, if that account is its record and holds a key.
    pub fn of(owner: &Pubkey, account: &AccountSharedData) -> Option<Self> {
        if *account.owner() != PROGRAM_ID {
            return None;
        }
        Self::unpack(account.data()).filter(|record| record.owner == *owner)
    }
}

// ----- instructions -----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Parsed<'a> {
    Register { scheme: u8, public_key: &'a [u8] },
    SetRequired { required: bool, current: [u8; 32] },
    Rotate { scheme: u8, current: [u8; 32], public_key: &'a [u8] },
    Attest { scheme: u8, signer: Pubkey, key_hash: [u8; 32], signature: &'a [u8] },
}

fn parse(data: &[u8]) -> Result<Parsed<'_>, &'static str> {
    let (&tag, rest) = data.split_first().ok_or("no instruction data")?;
    let hash = |bytes: &[u8]| -> [u8; 32] { bytes.try_into().expect("32 bytes") };
    match tag {
        TAG_REGISTER => {
            let (&scheme, public_key) = rest.split_first().ok_or("Register needs a scheme")?;
            let (len, _) = scheme_lengths(scheme).ok_or("unknown signature scheme")?;
            if public_key.len() != len {
                return Err("Register: the public key is the wrong length for its scheme");
            }
            Ok(Parsed::Register { scheme, public_key })
        }
        TAG_SET_REQUIRED => {
            if rest.len() != 33 || rest[0] > 1 {
                return Err("SetRequired needs 0 or 1 and the current key hash");
            }
            Ok(Parsed::SetRequired { required: rest[0] == 1, current: hash(&rest[1..]) })
        }
        TAG_ROTATE => {
            let (&scheme, rest) = rest.split_first().ok_or("Rotate needs a scheme")?;
            let (len, _) = scheme_lengths(scheme).ok_or("unknown signature scheme")?;
            if rest.len() != 32 + len {
                return Err("Rotate: the current key hash and a public key of the scheme's length");
            }
            Ok(Parsed::Rotate { scheme, current: hash(&rest[..32]), public_key: &rest[32..] })
        }
        TAG_ATTEST => {
            let (&scheme, rest) = rest.split_first().ok_or("Attest needs a scheme")?;
            let (_, len) = scheme_lengths(scheme).ok_or("unknown signature scheme")?;
            if rest.len() != 64 + len {
                return Err("Attest: a signer, a key hash and a signature of the scheme's length");
            }
            Ok(Parsed::Attest {
                scheme,
                signer: Pubkey::new_from_array(hash(&rest[..32])),
                key_hash: hash(&rest[32..64]),
                signature: &rest[64..],
            })
        }
        _ => Err("unknown instruction"),
    }
}

/// Build the program's instructions. A transaction that registers a key is: a system
/// transfer of the rent to `record_address(owner)`, the system program's `AllocateWithSeed`
/// for it (base = owner, seed = `RECORD_SEED`, space = `record_size(scheme)`, owner =
/// `PROGRAM_ID`), an `attest` by the new key, and `register`. Once the message is complete,
/// each attestation signs its `signing_digest`; put the signatures in with
/// `set_attestation_signature`.
pub mod instruction {
    use super::*;

    fn record_and_owner(owner: &Pubkey) -> Vec<AccountMeta> {
        vec![AccountMeta::new(record_address(owner), false), AccountMeta::new_readonly(*owner, true)]
    }

    pub fn register(owner: &Pubkey, scheme: u8, public_key: &[u8]) -> Instruction {
        let mut data = vec![TAG_REGISTER, scheme];
        data.extend_from_slice(public_key);
        Instruction { program_id: PROGRAM_ID, accounts: record_and_owner(owner), data }
    }

    pub fn set_required(owner: &Pubkey, required: bool, current_key_hash: &[u8; 32]) -> Instruction {
        let mut data = vec![TAG_SET_REQUIRED, required as u8];
        data.extend_from_slice(current_key_hash);
        Instruction { program_id: PROGRAM_ID, accounts: record_and_owner(owner), data }
    }

    pub fn rotate(owner: &Pubkey, scheme: u8, current_key_hash: &[u8; 32], public_key: &[u8]) -> Instruction {
        let mut data = vec![TAG_ROTATE, scheme];
        data.extend_from_slice(current_key_hash);
        data.extend_from_slice(public_key);
        Instruction { program_id: PROGRAM_ID, accounts: record_and_owner(owner), data }
    }

    /// An attestation by `signer`'s key `key_hash`. `signature` may be all zeros while the
    /// message is being built: the signature bytes aren't part of what is signed. Lists
    /// `signer` as a read-only signer account, so the transaction needs its Ed25519 signature
    /// even if nothing else in it refers to that key. (The program ignores the accounts of an
    /// `Attest`; one without any is just as valid when the signer signs for another reason.)
    pub fn attest(signer: &Pubkey, scheme: u8, key_hash: &[u8; 32], signature: &[u8]) -> Instruction {
        let mut data = vec![TAG_ATTEST, scheme];
        data.extend_from_slice(signer.as_ref());
        data.extend_from_slice(key_hash);
        data.extend_from_slice(signature);
        Instruction { program_id: PROGRAM_ID, accounts: vec![AccountMeta::new_readonly(*signer, true)], data }
    }

    /// Write `signature` into the message's `Attest` instruction for (`signer`, `key_hash`).
    /// False if there is none or the length is wrong.
    pub fn set_attestation_signature(message: &mut Message, signer: &Pubkey, key_hash: &[u8; 32], signature: &[u8]) -> bool {
        let Message { account_keys, instructions, .. } = message;
        for ix in instructions {
            if account_keys.get(ix.program_id_index as usize) != Some(&PROGRAM_ID) {
                continue;
            }
            let fits = ix.data.len() == ATTEST_HEADER_LEN + signature.len()
                && ix.data[0] == TAG_ATTEST
                && ix.data[2..34] == *signer.as_ref()
                && ix.data[34..66] == *key_hash;
            if fits {
                ix.data[ATTEST_HEADER_LEN..].copy_from_slice(signature);
                return true;
            }
        }
        false
    }
}

// ----- admission -----

/// Why admission refuses a transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// An instruction of the program is malformed.
    Malformed(String),
    /// A post-quantum signature is missing, names the wrong key or doesn't verify.
    Unattested(String),
}

/// A transaction whose post-quantum instructions passed every check except the signatures
/// themselves: `verify` does those.
#[derive(Debug, Default)]
pub(crate) struct Checked {
    /// How many attestations it carries: each pays the per-signature fee.
    pub attestations: u64,
    /// Its `seen_marker`, when it carries any.
    pub seen: Option<Signature>,
    /// The message's `message_digest`.
    digest: [u8; 32],
    /// One per attestation, still to verify.
    pending: Vec<Pending>,
}

/// An attestation whose signature is still to verify.
#[derive(Debug)]
struct Pending {
    instruction: usize,
    scheme: u8,
    signer: Pubkey,
    key_hash: [u8; 32],
    public_key: Vec<u8>,
}

impl Checked {
    /// Verify every attestation's signature (the expensive part). `message` is the one
    /// `check` was given.
    pub fn verify(&self, message: &Message) -> Result<(), Refusal> {
        for Pending { instruction: i, scheme, signer, key_hash, public_key } in &self.pending {
            let signature = &message.instructions[*i].data[ATTEST_HEADER_LEN..];
            let digest = signing_digest(&self.digest, signer, key_hash);
            if !verify_attestation(*scheme, public_key, &digest, signature) {
                return Err(Refusal::Unattested(format!("instruction {i}: the post-quantum signature for {signer} doesn't verify")));
            }
        }
        Ok(())
    }
}

/// How many `Attest` instructions `message` carries (what its fee counts).
pub(crate) fn count_attestations(message: &Message) -> u64 {
    message
        .instructions
        .iter()
        .filter(|ix| message.account_keys.get(ix.program_id_index as usize) == Some(&PROGRAM_ID))
        .filter(|ix| matches!(parse(&ix.data), Ok(Parsed::Attest { .. })))
        .count() as u64
}

/// The admission rules for post-quantum keys, for a sanitized `message`, against the
/// accounts as the block started (`account`). Everything but the signature checks, which
/// `Checked::verify` does afterwards (a simulation may skip them, as it may skip Ed25519).
///
/// 1. Every instruction of the program is well formed.
/// 2. Every `Attest` is for one of the transaction's signers and names a key that is either
///    in that signer's record or in a `Register`/`Rotate` of this transaction for that
///    signer. (`verify`: its signature verifies over its `signing_digest`.)
/// 3. `Register`, `SetRequired` and `Rotate` are backed by the attestations they need.
/// 4. Every signer whose record requires its key has an attestation by that key.
pub(crate) fn check(message: &Message, account: impl Fn(&Pubkey) -> Option<AccountSharedData>) -> Result<Checked, Refusal> {
    let signers = &message.account_keys[..(message.header.num_required_signatures as usize).min(message.account_keys.len())];
    let record_of = |owner: &Pubkey| account(&record_address(owner)).and_then(|a| Record::of(owner, &a));

    // (instruction index, the owner account for the three record instructions, what it is,
    // and for `Register` and `Rotate` the hash of the key it brings: hashed once, here)
    let mut ours: Vec<(usize, Option<Pubkey>, Parsed, Option<[u8; 32]>)> = Vec::new();
    for (i, ix) in message.instructions.iter().enumerate() {
        if message.account_keys.get(ix.program_id_index as usize) != Some(&PROGRAM_ID) {
            continue;
        }
        let parsed = parse(&ix.data).map_err(|e| Refusal::Malformed(format!("instruction {i} (post-quantum keys): {e}")))?;
        let owner = match parsed {
            Parsed::Attest { .. } => None,
            _ => {
                let key = ix.accounts.get(1).and_then(|&k| message.account_keys.get(k as usize));
                Some(*key.ok_or_else(|| {
                    Refusal::Malformed(format!("instruction {i} (post-quantum keys): needs the record and the owner accounts"))
                })?)
            }
        };
        let brings = match parsed {
            Parsed::Register { scheme, public_key } | Parsed::Rotate { scheme, public_key, .. } => Some(key_hash(scheme, public_key)),
            _ => None,
        };
        ours.push((i, owner, parsed, brings));
    }

    // (signer, key hash) -> whether the key is the one in the signer's record (rather than
    // one this transaction brings with it).
    let mut attested: HashMap<(Pubkey, [u8; 32]), bool> = HashMap::new();
    let mut pending = Vec::new();
    for (i, _, parsed, _) in &ours {
        let Parsed::Attest { scheme, signer, key_hash: named, .. } = *parsed else {
            continue;
        };
        if !signers.contains(&signer) {
            return Err(Refusal::Unattested(format!(
                "instruction {i}: an attestation for {signer}, which doesn't sign this transaction"
            )));
        }
        let registered = record_of(&signer).filter(|r| r.scheme == scheme && r.key_hash == named).map(|r| r.public_key);
        let from_record = registered.is_some();
        let public_key = registered.or_else(|| {
            ours.iter().find_map(|(_, owner, p, brings)| match *p {
                Parsed::Register { scheme: s, public_key } | Parsed::Rotate { scheme: s, public_key, .. }
                    if *owner == Some(signer) && s == scheme && *brings == Some(named) =>
                {
                    Some(public_key.to_vec())
                }
                _ => None,
            })
        });
        let Some(public_key) = public_key else {
            return Err(Refusal::Unattested(format!(
                "instruction {i}: the attestation names a key that is neither registered for {signer} nor being registered in this transaction"
            )));
        };
        if attested.insert((signer, named), from_record).is_some() {
            return Err(Refusal::Malformed(format!("instruction {i}: a second attestation for {signer} by the same key")));
        }
        pending.push(Pending { instruction: *i, scheme, signer, key_hash: named, public_key });
    }

    for (i, owner, parsed, brings) in &ours {
        let Some(owner) = *owner else {
            continue;
        };
        let brought = || brings.expect("hashed above for Register and Rotate");
        // A key the instruction names as current must be the one in the record: an
        // attestation by a key that this same transaction introduces doesn't count. (The
        // program checks the record again when it runs, against the state at that point.)
        let need = |hash: [u8; 32], current: bool, which: &str| match attested.get(&(owner, hash)) {
            Some(&from_record) if from_record || !current => Ok(()),
            _ => Err(Refusal::Unattested(format!("instruction {i}: needs an attestation for {owner} by {which}"))),
        };
        match *parsed {
            Parsed::Register { .. } => need(brought(), false, "the key being registered")?,
            Parsed::SetRequired { current, .. } => need(current, true, "the registered key")?,
            Parsed::Rotate { current, .. } => {
                need(current, true, "the current key")?;
                need(brought(), false, "the new key")?;
            }
            Parsed::Attest { .. } => {}
        }
    }

    for signer in signers {
        if let Some(record) = record_of(signer).filter(|r| r.required) {
            if !attested.contains_key(&(*signer, record.key_hash)) {
                return Err(Refusal::Unattested(format!(
                    "{signer} requires its post-quantum key: the transaction needs an attestation by it"
                )));
            }
        }
    }

    if pending.is_empty() {
        return Ok(Checked::default());
    }
    let digest = message_digest(message);
    Ok(Checked { attestations: pending.len() as u64, seen: Some(seen_marker(&digest)), digest, pending })
}

// ----- the builtin program -----

declare_process_instruction!(Entrypoint, COMPUTE_UNITS, |invoke_context| {
    let transaction_context = &invoke_context.transaction_context;
    let instruction_context = transaction_context.get_current_instruction_context()?;
    // Admission checked this transaction's top-level instructions against its attestations.
    // An instruction arriving by CPI was checked by nobody.
    if instruction_context.get_stack_height() != 1 {
        ic_msg!(invoke_context, "The post-quantum keys program can't be invoked by another program");
        return Err(PqError::NotTopLevel.into());
    }
    let parsed = parse(instruction_context.get_instruction_data()).map_err(|e| {
        ic_msg!(invoke_context, "Post-quantum keys: {}", e);
        InstructionError::from(PqError::Malformed)
    })?;
    if let Parsed::Attest { .. } = parsed {
        return Ok(());
    }

    instruction_context.check_number_of_instruction_accounts(2)?;
    if !instruction_context.is_instruction_account_signer(1)? {
        ic_msg!(invoke_context, "Post-quantum keys: the owner must sign");
        return Err(InstructionError::MissingRequiredSignature);
    }
    let owner = *instruction_context.get_key_of_instruction_account(1)?;
    let mut account = instruction_context.try_borrow_instruction_account(0)?;
    if *account.get_key() != record_address(&owner) {
        ic_msg!(invoke_context, "Post-quantum keys: {} is not the record address of {}", account.get_key(), owner);
        return Err(PqError::WrongRecordAddress.into());
    }
    if *account.get_owner() != PROGRAM_ID {
        ic_msg!(invoke_context, "Post-quantum keys: the record must be owned by the program");
        return Err(PqError::WrongRecordOwner.into());
    }
    // `None`: nothing registered yet.
    let current = Record::unpack(account.get_data());
    let fits = |scheme: u8| record_size(scheme) == Some(account.get_data().len());

    let updated = match parsed {
        Parsed::Register { scheme, public_key } => {
            if !fits(scheme) {
                ic_msg!(invoke_context, "Post-quantum keys: the record must be {:?} bytes", record_size(scheme));
                return Err(PqError::WrongRecordSize.into());
            }
            if account.get_data().iter().any(|&b| b != 0) {
                ic_msg!(invoke_context, "Post-quantum keys: {} already has a key; use Rotate", owner);
                return Err(PqError::AlreadyRegistered.into());
            }
            Record { scheme, required: false, owner, key_hash: key_hash(scheme, public_key), public_key: public_key.to_vec() }
        }
        Parsed::SetRequired { required, current: named } => {
            let record = current.filter(|r| r.owner == owner).ok_or(PqError::NotRegistered)?;
            if record.key_hash != named {
                ic_msg!(invoke_context, "Post-quantum keys: the record's key is not the one this instruction names");
                return Err(PqError::KeyChanged.into());
            }
            Record { required, ..record }
        }
        Parsed::Rotate { scheme, current: named, public_key } => {
            let record = current.filter(|r| r.owner == owner).ok_or(PqError::NotRegistered)?;
            if record.key_hash != named {
                ic_msg!(invoke_context, "Post-quantum keys: the record's key is not the one this instruction names");
                return Err(PqError::KeyChanged.into());
            }
            if !fits(scheme) {
                ic_msg!(invoke_context, "Post-quantum keys: the record must be {:?} bytes", record_size(scheme));
                return Err(PqError::WrongRecordSize.into());
            }
            let new_hash = key_hash(scheme, public_key);
            if new_hash == record.key_hash {
                return Err(PqError::SameKey.into());
            }
            Record { scheme, key_hash: new_hash, public_key: public_key.to_vec(), ..record }
        }
        Parsed::Attest { .. } => unreachable!("returned above"),
    };
    account.set_data_from_slice(&updated.pack())?;
    Ok(())
});

#[cfg(test)]
mod tests {
    use super::*;

    /// NIST's ACVP vectors for ML-DSA signature verification (FIPS 204), parameter set
    /// ML-DSA-44, external interface, pure (no pre-hash), with context strings: all 15 cases
    /// of test group 1, valid ones and ones with a modified message, z, hint or commitment.
    /// `ml_dsa_44_verify` is the function admission calls.
    #[test]
    fn ml_dsa_44_matches_the_nist_vectors() {
        let vectors = include_str!("../../fixtures/ml-dsa-44-sigver-acvp.txt");
        let (mut valid, mut invalid) = (0, 0);
        for line in vectors.lines().filter(|l| !l.starts_with('#') && !l.trim().is_empty()) {
            let fields: Vec<&str> = line.split(' ').collect();
            let [tc, passed, public_key, message, context, signature] = fields[..] else {
                panic!("six fields per line: {line:.40}");
            };
            let bytes = |h: &str| if h == "-" { Vec::new() } else { hex::decode(h).expect("hex") };
            let expected = match passed {
                "pass" => true,
                "fail" => false,
                other => panic!("pass or fail, not {other}"),
            };
            let got = ml_dsa_44_verify(&bytes(public_key), &bytes(message), &bytes(context), &bytes(signature));
            assert_eq!(got, expected, "ACVP test case {tc}");
            if expected {
                valid += 1;
            } else {
                invalid += 1;
            }
        }
        assert_eq!((valid, invalid), (3, 12), "every case of the group ran");
    }

    #[test]
    fn wrong_lengths_do_not_verify() {
        assert!(!ml_dsa_44_verify(&[0; 1311], b"m", b"", &[0; 2420]));
        assert!(!ml_dsa_44_verify(&[0; 1312], b"m", b"", &[0; 2419]));
        assert!(!ml_dsa_44_verify(&[0; 1312], b"m", b"", &[0; 2420]));
        assert!(!verify_attestation(0, &[0; 1312], &[0; 32], &[0; 2420]));
        assert!(!verify_attestation(2, &[0; 1312], &[0; 32], &[0; 2420]));
    }

    #[test]
    fn program_id_and_record_layout() {
        assert_eq!(PROGRAM_ID.to_string(), "NeuronPostQuantumKeys1111111111111111111111");
        // Off the curve, so no key pair exists for the address: before the program is there,
        // nothing but lamports can ever be at it (`Rollup::schedule_post_quantum` relies on that).
        assert!(!PROGRAM_ID.is_on_curve());
        assert_eq!(record_size(SCHEME_ML_DSA_44), Some(1386));
        assert_eq!(record_size(0), None);
        let owner = Pubkey::new_from_array([7; 32]);
        let public_key: Vec<u8> = (0..ML_DSA_44_PUBLIC_KEY_LEN).map(|i| i as u8).collect();
        let record = Record {
            scheme: SCHEME_ML_DSA_44,
            required: true,
            owner,
            key_hash: key_hash(SCHEME_ML_DSA_44, &public_key),
            public_key: public_key.clone(),
        };
        let data = record.pack();
        assert_eq!(data.len(), 1386);
        assert_eq!((data[0], data[1], data[2]), (1, 1, 1));
        assert_eq!(data[3..8], [0; 5]);
        assert_eq!(data[8..40], [7; 32]);
        assert_eq!(data[40..72], record.key_hash);
        assert_eq!(data[72..74], 1312u16.to_le_bytes());
        assert_eq!(data[74..], public_key[..]);
        assert_eq!(Record::unpack(&data), Some(record));
        // Empty, truncated, a different version, an unknown scheme: no record.
        assert_eq!(Record::unpack(&vec![0; 1386]), None);
        assert_eq!(Record::unpack(&data[..1385]), None);
        let mut other = data.clone();
        other[0] = 2;
        assert_eq!(Record::unpack(&other), None);
        other = data.clone();
        other[1] = 9;
        assert_eq!(Record::unpack(&other), None);
    }

    #[test]
    fn instructions_parse_back_and_reject_wrong_lengths() {
        let owner = Pubkey::new_from_array([3; 32]);
        let public_key = vec![5u8; ML_DSA_44_PUBLIC_KEY_LEN];
        let hash = [9u8; 32];
        let signature = vec![6u8; ML_DSA_44_SIGNATURE_LEN];
        let register = instruction::register(&owner, SCHEME_ML_DSA_44, &public_key);
        assert_eq!(parse(&register.data), Ok(Parsed::Register { scheme: 1, public_key: &public_key }));
        assert_eq!(register.accounts[0].pubkey, record_address(&owner));
        assert!(register.accounts[1].is_signer);
        let required = instruction::set_required(&owner, true, &hash);
        assert_eq!(parse(&required.data), Ok(Parsed::SetRequired { required: true, current: hash }));
        let rotate = instruction::rotate(&owner, SCHEME_ML_DSA_44, &hash, &public_key);
        assert_eq!(parse(&rotate.data), Ok(Parsed::Rotate { scheme: 1, current: hash, public_key: &public_key }));
        let attest = instruction::attest(&owner, SCHEME_ML_DSA_44, &hash, &signature);
        assert_eq!(attest.accounts, vec![AccountMeta::new_readonly(owner, true)]);
        assert_eq!(attest.data.len(), ATTEST_HEADER_LEN + ML_DSA_44_SIGNATURE_LEN);
        assert_eq!(parse(&attest.data), Ok(Parsed::Attest { scheme: 1, signer: owner, key_hash: hash, signature: &signature }));

        for data in [&register.data, &required.data, &rotate.data, &attest.data] {
            assert!(parse(&data[..data.len() - 1]).is_err(), "one byte short");
            let mut longer = data.clone();
            longer.push(0);
            assert!(parse(&longer).is_err(), "one byte long");
        }
        assert!(parse(&[]).is_err());
        assert!(parse(&[4]).is_err());
        assert!(parse(&[TAG_SET_REQUIRED, 2].iter().copied().chain([0; 32]).collect::<Vec<u8>>()).is_err());
        let mut unknown_scheme = attest.data.clone();
        unknown_scheme[1] = 2;
        assert!(parse(&unknown_scheme).is_err());
    }

    // A builtin that forwards its instruction (data and accounts) to the post-quantum keys
    // program by CPI: what any on-chain program could do with a signature its caller passed.
    declare_process_instruction!(Proxy, 1, |invoke_context| {
        let (data, accounts) = {
            let transaction_context = &invoke_context.transaction_context;
            let instruction_context = transaction_context.get_current_instruction_context()?;
            let mut accounts = Vec::new();
            for i in 0..instruction_context.get_number_of_instruction_accounts() {
                let pubkey = *instruction_context.get_key_of_instruction_account(i)?;
                if pubkey != PROGRAM_ID {
                    accounts.push(AccountMeta {
                        pubkey,
                        is_signer: instruction_context.is_instruction_account_signer(i)?,
                        is_writable: instruction_context.is_instruction_account_writable(i)?,
                    });
                }
            }
            (instruction_context.get_instruction_data().to_vec(), accounts)
        };
        invoke_context.native_invoke(Instruction { program_id: PROGRAM_ID, accounts, data }, &[])
    });

    /// Admission only checks top-level instructions against the transaction's attestations,
    /// so the program must not run by CPI: otherwise an Ed25519 signature alone, handed to
    /// any program that forwards it, could rotate a registered key away from its owner.
    #[test]
    fn the_program_refuses_to_run_by_cpi() {
        use {
            crate::rollup::{Rollup, RollupConfig},
            ml_dsa::{signature::Keypair as _, SigningKey},
            solana_keypair::Keypair,
            solana_program_runtime::loaded_programs::ProgramCacheEntry,
            solana_signer::Signer,
            solana_system_interface::instruction::create_account_with_seed,
            solana_transaction::Transaction,
            solana_transaction_error::TransactionError,
        };
        let mut r = Rollup::with_config(1_790_000_000, RollupConfig { post_quantum_activation_slot: Some(0), big_models: false });
        let proxy = Pubkey::new_from_array([0xC1; 32]);
        r.add_builtin_for_tests(proxy, "proxy", ProgramCacheEntry::new_builtin(0, 5, Proxy::vm));
        let alice = Keypair::new_from_array([1; 32]);
        let me = alice.pubkey();
        r.airdrop(&me, 10_000_000_000);
        let key = |n: u8| {
            let signing = SigningKey::<MlDsa44>::from_seed(&[n; 32].into());
            let public = signing.verifying_key().encode().to_vec();
            (signing, key_hash(SCHEME_ML_DSA_44, &public), public)
        };
        let (signing, hash, public) = key(1);
        let (_, _, another) = key(2);

        // Register properly: top level, with proof of possession.
        let space = record_size(SCHEME_ML_DSA_44).unwrap();
        let create =
            create_account_with_seed(&me, &record_address(&me), &me, RECORD_SEED, solana_rent::Rent::default().minimum_balance(space), space as u64, &PROGRAM_ID);
        let ixs = [
            instruction::attest(&me, SCHEME_ML_DSA_44, &hash, &[0; ML_DSA_44_SIGNATURE_LEN]),
            create,
            instruction::register(&me, SCHEME_ML_DSA_44, &public),
        ];
        let mut message = Message::new_with_blockhash(&ixs, Some(&me), &r.latest_blockhash());
        let signature = signing.expanded_key().sign_deterministic(&signing_digest(&message_digest(&message), &me, &hash), SIGNING_CONTEXT).unwrap().encode();
        assert!(instruction::set_attestation_signature(&mut message, &me, &hash, &signature));
        let block = r.produce_block(vec![Transaction::new(&[&alice], message, r.latest_blockhash())]);
        assert_eq!(block.transactions[0].status, Ok(()), "{:?}", block.transactions[0].logs);
        let registered = r.get_account(&record_address(&me)).unwrap();

        // Through the proxy, signed with Ed25519 only: each instruction reaches the program
        // one level down and is refused there. (Not required yet, so admission has nothing
        // to say about a transaction with no top-level instruction of the program.)
        let through_proxy = |ix: Instruction| {
            let mut accounts = ix.accounts;
            accounts.push(AccountMeta::new_readonly(PROGRAM_ID, false));
            Instruction { program_id: proxy, accounts, data: ix.data }
        };
        for ix in [
            instruction::rotate(&me, SCHEME_ML_DSA_44, &hash, &another),
            instruction::set_required(&me, true, &hash),
            instruction::attest(&me, SCHEME_ML_DSA_44, &hash, &[0; ML_DSA_44_SIGNATURE_LEN]),
        ] {
            let tx = Transaction::new_signed_with_payer(&[through_proxy(ix)], Some(&me), &[&alice], r.latest_blockhash());
            let block = r.produce_block(vec![tx]);
            let outcome = &block.transactions[0];
            assert!(outcome.processed, "admitted, then failed in execution: {:?}", outcome.logs);
            assert_eq!(
                outcome.status,
                Err(TransactionError::InstructionError(0, InstructionError::Custom(PqError::NotTopLevel as u32))),
                "{:?}",
                outcome.logs
            );
        }
        assert_eq!(r.get_account(&record_address(&me)).unwrap(), registered, "the record is untouched");
    }

    #[test]
    fn a_marker_is_never_a_canonical_signature() {
        let marker = seen_marker(&[1; 32]);
        // The scalar half is 2^256 - 1, far above the group order: strict verification
        // refuses it for any key and message.
        assert_eq!(marker.as_ref()[32..], [0xFF; 32]);
        assert_ne!(seen_marker(&[1; 32]), seen_marker(&[2; 32]));
        let key = Pubkey::new_from_array([1; 32]);
        assert!(!marker.verify(key.as_ref(), b"anything"));
    }
}
