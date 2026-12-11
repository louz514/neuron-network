//! Post-quantum keys (`neuron_sequencer::pq`): real transactions through `produce_block`.

mod common;

use {
    common::*,
    ml_dsa::{signature::Keypair as _, MlDsa44, SigningKey},
    neuron_sequencer::{
        pq::{self, PqError, Record, SCHEME_ML_DSA_44},
        Block, Rollup, RollupConfig, RollupMeta, LAMPORTS_PER_SIGNATURE,
    },
    solana_account::{AccountSharedData, ReadableAccount},
    solana_hash::Hash,
    solana_instruction::{error::InstructionError, Instruction},
    solana_keypair::Keypair,
    solana_message::Message,
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_signature::Signature,
    solana_signer::Signer,
    solana_system_interface::instruction::{allocate_with_seed, create_account_with_seed, transfer},
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::collections::BTreeMap,
};

const FROM_GENESIS: RollupConfig = RollupConfig { post_quantum_activation_slot: Some(0), big_models: false };

// ----- helpers -----

/// A deterministic ML-DSA-44 key pair.
struct PqKey {
    signing: SigningKey<MlDsa44>,
    public: Vec<u8>,
    hash: [u8; 32],
}

fn pq_key(n: u8) -> PqKey {
    let signing = SigningKey::<MlDsa44>::from_seed(&[n; 32].into());
    let public = signing.verifying_key().encode().to_vec();
    let hash = pq::key_hash(SCHEME_ML_DSA_44, &public);
    PqKey { signing, public, hash }
}

impl PqKey {
    fn sign(&self, digest: &[u8; 32]) -> Vec<u8> {
        self.signing.expanded_key().sign_deterministic(digest, pq::SIGNING_CONTEXT).expect("signs").encode().to_vec()
    }

    /// This key's signature for the attestation in `message` that is for `signer` and names
    /// the key `named` (its own hash, unless a test is forging).
    fn attest(&self, message: &Message, signer: &Pubkey, named: &[u8; 32]) -> Vec<u8> {
        self.sign(&pq::signing_digest(&pq::message_digest(message), signer, named))
    }
}

/// A message with an attestation placeholder for each of `attest`, then `ixs`.
fn message_with_attestations(blockhash: Hash, payer: &Pubkey, ixs: &[Instruction], attest: &[(Pubkey, &PqKey)]) -> Message {
    let blank = [0u8; pq::ML_DSA_44_SIGNATURE_LEN];
    let mut all: Vec<Instruction> =
        attest.iter().map(|(signer, key)| pq::instruction::attest(signer, SCHEME_ML_DSA_44, &key.hash, &blank)).collect();
    all.extend_from_slice(ixs);
    Message::new_with_blockhash(&all, Some(payer), &blockhash)
}

/// Sign each attestation over the finished message, then sign with Ed25519.
fn sign_attested(mut message: Message, signers: &[&Keypair], attest: &[(Pubkey, &PqKey)]) -> Transaction {
    for (signer, key) in attest {
        let signature = key.attest(&message, signer, &key.hash);
        assert!(pq::instruction::set_attestation_signature(&mut message, signer, &key.hash, &signature));
    }
    let blockhash = message.recent_blockhash;
    Transaction::new(signers, message, blockhash)
}

/// `ixs` paid and signed by `payer` (and `extra`), with an attestation by each of `attest`.
fn attested(r: &Rollup, payer: &Keypair, ixs: &[Instruction], extra: &[&Keypair], attest: &[(Pubkey, &PqKey)]) -> Transaction {
    let message = message_with_attestations(r.latest_blockhash(), &payer.pubkey(), ixs, attest);
    let mut signers = vec![payer];
    signers.extend_from_slice(extra);
    sign_attested(message, &signers, attest)
}

/// The system instruction that creates `owner`'s empty record.
fn create_record(owner: &Pubkey) -> Instruction {
    let space = pq::record_size(SCHEME_ML_DSA_44).unwrap();
    create_account_with_seed(
        owner,
        &pq::record_address(owner),
        owner,
        pq::RECORD_SEED,
        Rent::default().minimum_balance(space),
        space as u64,
        &pq::PROGRAM_ID,
    )
}

/// Create the record and register `key`, proving possession of it.
fn register(r: &Rollup, owner: &Keypair, key: &PqKey) -> Transaction {
    let me = owner.pubkey();
    attested(r, owner, &[create_record(&me), pq::instruction::register(&me, SCHEME_ML_DSA_44, &key.public)], &[], &[(me, key)])
}

fn set_required(r: &Rollup, owner: &Keypair, key: &PqKey, required: bool) -> Transaction {
    let me = owner.pubkey();
    attested(r, owner, &[pq::instruction::set_required(&me, required, &key.hash)], &[], &[(me, key)])
}

fn record(r: &Rollup, owner: &Pubkey) -> Option<Record> {
    r.get_account(&pq::record_address(owner)).and_then(|a| Record::of(owner, &a))
}

/// A rollup with post-quantum keys from genesis where `owner` has registered `key` and
/// requires it (three blocks in: registering and requiring each take a block to apply).
fn with_required_key(owner: &Keypair, key: &PqKey) -> Rollup {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    r.airdrop(&owner.pubkey(), 100 * SOL);
    assert_ok(&r.produce_block(vec![register(&r, owner, key)]), 0);
    assert_ok(&r.produce_block(vec![set_required(&r, owner, key, true)]), 0);
    assert!(record(&r, &owner.pubkey()).unwrap().required);
    r
}

#[track_caller]
fn assert_rejected(block: &Block, i: usize, error: TransactionError, detail: &str) {
    let t = &block.transactions[i];
    assert!(!t.processed, "tx {i} landed: {:?}", t.status);
    assert_eq!(t.status, Err(error), "tx {i}: {}", t.logs.join("\n"));
    assert_eq!(t.fee, 0);
    assert!(t.logs.join("\n").contains(detail), "tx {i} was rejected for another reason: {}", t.logs.join("\n"));
}

/// The same message under another Ed25519 signature that also verifies: what someone who
/// can forge the key's signatures could make. (Standard signing is deterministic; a
/// different nonce, here one per `variant`, gives a different, equally valid signature.)
fn resigned(tx: &Transaction, signer: &Keypair, variant: u8) -> Transaction {
    use {
        ed25519_dalek::{hazmat, SigningKey as Ed25519Key},
        sha2::Sha512,
    };
    let secret: [u8; 32] = signer.secret_bytes()[..32].try_into().unwrap();
    let key = Ed25519Key::from_bytes(&secret);
    let mut expanded = hazmat::ExpandedSecretKey::from(&secret);
    assert_ne!(variant, 0, "variant 0 is the standard signature");
    expanded.hash_prefix[0] ^= variant;
    let signature = hazmat::raw_sign::<Sha512>(&expanded, &tx.message_data(), &key.verifying_key());
    let mut again = tx.clone();
    again.signatures[0] = Signature::from(signature.to_bytes());
    assert_ne!(again.signatures[0], tx.signatures[0]);
    assert!(again.verify().is_ok(), "the second signature verifies too");
    again
}

/// Every account of `r`, for comparing states and building snapshots.
fn accounts_of(r: &Rollup) -> BTreeMap<Pubkey, AccountSharedData> {
    let mut all = BTreeMap::new();
    r.scan_accounts(|k, a| {
        all.insert(*k, a.clone());
    });
    all
}

/// What a snapshot of `r` holds besides its meta, relative to `genesis`: the accounts that
/// differ and the genesis accounts that are gone.
fn snapshot_of(r: &Rollup, genesis: &Rollup) -> (RollupMeta, Vec<(Pubkey, AccountSharedData)>, Vec<Pubkey>) {
    let (now, then) = (accounts_of(r), accounts_of(genesis));
    let changed = now.iter().filter(|(k, a)| then.get(*k) != Some(*a)).map(|(k, a)| (*k, a.clone())).collect();
    let deleted = then.keys().filter(|k| !now.contains_key(*k)).copied().collect();
    (r.meta(), changed, deleted)
}

// ----- the chain without post-quantum keys is the chain it was -----

/// Five blocks of ordinary transactions from fixed keys: transfers, one that fails and pays
/// its fee, one with a forged signature, an account created with a seed, and empty blocks.
/// Returns each block with the transactions it was given.
fn plain_chain(r: &mut Rollup) -> Vec<(Vec<Transaction>, Block)> {
    let (alice, bob, carol, dave) = (keypair(1), keypair(2), keypair(3), keypair(4));
    r.airdrop(&alice.pubkey(), 100 * SOL);
    r.airdrop(&bob.pubkey(), 5 * SOL);
    r.airdrop(&dave.pubkey(), 10_000);
    let mut blocks = Vec::new();
    let mut produce = |r: &mut Rollup, txs: Vec<Transaction>| {
        let block = r.produce_block(txs.clone());
        blocks.push((txs, block));
    };
    let t = tx(r, &alice, &[transfer(&alice.pubkey(), &bob.pubkey(), SOL)], &[]);
    produce(r, vec![t]);
    produce(r, vec![]);
    let broke = tx(r, &dave, &[transfer(&dave.pubkey(), &carol.pubkey(), SOL)], &[]);
    let mut forged = tx(r, &alice, &[transfer(&alice.pubkey(), &carol.pubkey(), 7 * SOL)], &[]);
    forged.signatures[0] = Signature::from([7u8; 64]);
    let txs = vec![
        tx(r, &alice, &[transfer(&alice.pubkey(), &carol.pubkey(), 2 * SOL)], &[]),
        tx(r, &bob, &[transfer(&bob.pubkey(), &alice.pubkey(), SOL / 2)], &[]),
        broke,
        forged,
    ];
    produce(r, txs);
    let owner = Pubkey::new_from_array([9; 32]);
    let seeded = Pubkey::create_with_seed(&alice.pubkey(), "pq", &owner).unwrap();
    let create = create_account_with_seed(&alice.pubkey(), &seeded, &alice.pubkey(), "pq", SOL, 1386, &owner);
    let t = tx(r, &alice, &[create], &[]);
    produce(r, vec![t]);
    produce(r, vec![]);
    blocks
}

/// What `plain_chain` hashed to on main before post-quantum keys existed (commit d683483):
/// the genesis blockhash, then each block's blockhash and state root.
const PLAIN_GENESIS: &str = "Hi15Bb1v3CQv3usbDTWUPxkWSLvSwUkB3vuYk5tGcxq2";
const PLAIN_BLOCKS: [(&str, &str); 5] = [
    ("4MRyMZ5vwCXLYhAsKNyBmw4emBruXv4fTVTbMzGcLPpb", "c7db84f6c87476484f8131bd2c71f496677cc3e904067645fa2bd0a3079085b8"),
    ("9j1BQwts6K53dYZZQi4meKhWz5Xj5ysepF92ko9nnxz7", "67955fc5fdcf48f13866a8ee8ebd213648c5e1cad9320b70be06247d9e5846c7"),
    ("9uy9evZ3MeVZ8d1DynTFt6tRpA5efCLHCTu1V5QZoTFx", "e409cae8d8de67b28512be32c7022228dfa17f15a39dcc5c6d1405963ced969c"),
    ("2d2LpKzcg1WDKUZ7rUmy4M7psLPPRUYW9cNT4SDaeAtK", "18a92d13b408dd53d8245a1f3884386549254aa78789589b9c845ecb1fa6c00a"),
    ("Ap1XnUuNS4Rf3aM8CU9Yi6eE6BaPPDHUyWV1g1cqW1ad", "70469ca718eee833325af5332be279b851817c935bc40f978997fffcbdc6cff8"),
];

fn hashes(blocks: &[(Vec<Transaction>, Block)]) -> Vec<(String, String)> {
    blocks.iter().map(|(_, b)| (b.blockhash.to_string(), hex::encode(b.state_root))).collect()
}

fn plain_hashes() -> Vec<(String, String)> {
    PLAIN_BLOCKS.iter().map(|(b, s)| (b.to_string(), s.to_string())).collect()
}

/// With no activation slot, nothing about the chain changed: the same transactions give the
/// blockhashes and state roots they gave before this code existed.
#[test]
fn without_activation_the_chain_hashes_as_before() {
    for mut r in [Rollup::new(GENESIS), Rollup::with_config(GENESIS, RollupConfig::default())] {
        assert_eq!(r.config().post_quantum_activation_slot, None);
        assert_eq!(r.latest_blockhash().to_string(), PLAIN_GENESIS);
        let blocks = plain_chain(&mut r);
        assert_eq!(hashes(&blocks), plain_hashes());
        assert!(r.get_account(&pq::PROGRAM_ID).is_none());
    }
}

/// And its instructions do what an instruction to any missing program does.
#[test]
fn without_activation_the_program_does_not_exist() {
    let mut r = Rollup::new(GENESIS);
    let (alice, key) = (keypair(1), pq_key(1));
    r.airdrop(&alice.pubkey(), 100 * SOL);
    let t = register(&r, &alice, &key);
    assert_eq!(r.fee_for_message(&t.message), Ok(LAMPORTS_PER_SIGNATURE), "attestations aren't counted");
    let block = r.produce_block(vec![t]);
    assert_eq!(block.transactions[0].status, Err(TransactionError::ProgramAccountNotFound));
    assert!(record(&r, &alice.pubkey()).is_none());
    // A transfer carrying an attestation nobody checks: the same error, nothing moves.
    let bob = Pubkey::new_unique();
    let t = attested(&r, &alice, &[transfer(&alice.pubkey(), &bob, SOL)], &[], &[(alice.pubkey(), &key)]);
    assert_eq!(r.produce_block(vec![t]).transactions[0].status, Err(TransactionError::ProgramAccountNotFound));
    assert_eq!(r.balance(&bob), 0);
}

// ----- registering -----

#[test]
fn from_genesis_the_program_is_part_of_the_genesis_state() {
    let r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let program = r.get_account(&pq::PROGRAM_ID).expect("the builtin's account");
    assert!(program.executable());
    assert_eq!(*program.owner(), solana_sdk_ids::native_loader::id());
    assert_ne!(r.latest_blockhash().to_string(), PLAIN_GENESIS, "a different genesis state, a different chain");
    assert!(r.post_quantum_active_at(0) && r.post_quantum_active_at(1));
}

#[test]
fn registering_a_key_needs_proof_of_possession() {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let (alice, key, other) = (keypair(1), pq_key(1), pq_key(2));
    let me = alice.pubkey();
    r.airdrop(&me, 100 * SOL);
    let ixs = [create_record(&me), pq::instruction::register(&me, SCHEME_ML_DSA_44, &key.public)];

    // No attestation at all.
    let bare = tx(&r, &alice, &ixs, &[]);
    // An attestation by another key, named honestly: it isn't the key being registered.
    let by_another = attested(&r, &alice, &ixs, &[], &[(me, &other)]);
    // An attestation that names the new key but is signed by another.
    let mut message = message_with_attestations(r.latest_blockhash(), &me, &ixs, &[(me, &key)]);
    let by_other = other.attest(&message, &me, &key.hash);
    assert!(pq::instruction::set_attestation_signature(&mut message, &me, &key.hash, &by_other));
    let forged = Transaction::new(&[&alice], message, r.latest_blockhash());
    // The placeholder left blank.
    let message = message_with_attestations(r.latest_blockhash(), &me, &ixs, &[(me, &key)]);
    let blank = Transaction::new(&[&alice], message, r.latest_blockhash());

    let block = r.produce_block(vec![bare, by_another, forged, blank]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, "needs an attestation");
    assert_rejected(&block, 1, TransactionError::SignatureFailure, "neither registered for");
    assert_rejected(&block, 2, TransactionError::SignatureFailure, "doesn't verify");
    assert_rejected(&block, 3, TransactionError::SignatureFailure, "doesn't verify");
    assert!(r.get_account(&pq::record_address(&me)).is_none());

    // With it: the record holds the key, not yet required. One Ed25519 signature and one
    // attestation, so two signature fees.
    let good = register(&r, &alice, &key);
    assert_eq!(r.fee_for_message(&good.message), Ok(2 * LAMPORTS_PER_SIGNATURE));
    assert_eq!(r.check_transaction(&good, true).unwrap().fee, 2 * LAMPORTS_PER_SIGNATURE);
    let block = r.produce_block(vec![good]);
    assert_ok(&block, 0);
    assert_eq!(block.transactions[0].fee, 2 * LAMPORTS_PER_SIGNATURE);
    let stored = record(&r, &me).expect("registered");
    assert_eq!(
        stored,
        Record { scheme: SCHEME_ML_DSA_44, required: false, owner: me, key_hash: key.hash, public_key: key.public.clone() }
    );
    let account = r.get_account(&pq::record_address(&me)).unwrap();
    assert_eq!(account.data().len(), 1386);
    assert_eq!(*account.owner(), pq::PROGRAM_ID);

    // A second Register (the record exists, so no create) fails in the program.
    let again = attested(&r, &alice, &[pq::instruction::register(&me, SCHEME_ML_DSA_44, &other.public)], &[], &[(me, &other)]);
    let block = r.produce_block(vec![again]);
    assert_eq!(
        block.transactions[0].status,
        Err(TransactionError::InstructionError(1, InstructionError::Custom(PqError::AlreadyRegistered as u32)))
    );
    assert_eq!(record(&r, &me), Some(stored));
}

/// The record must be the owner's: someone else's account, or an account of the wrong size,
/// can't be registered into.
#[test]
fn registering_checks_the_record_account() {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let (alice, mallory, key) = (keypair(1), keypair(5), pq_key(1));
    let (me, them) = (alice.pubkey(), mallory.pubkey());
    r.airdrop(&me, 100 * SOL);
    r.airdrop(&them, 100 * SOL);

    // Mallory's key into Alice's record address: Mallory signs as "owner" of a record that isn't hers.
    let mut into_alices = pq::instruction::register(&them, SCHEME_ML_DSA_44, &key.public);
    into_alices.accounts[0].pubkey = pq::record_address(&me);
    let t = attested(&r, &mallory, &[create_record(&them), into_alices], &[], &[(them, &key)]);
    let block = r.produce_block(vec![t]);
    assert_eq!(
        block.transactions[0].status,
        Err(TransactionError::InstructionError(2, InstructionError::Custom(PqError::WrongRecordAddress as u32)))
    );

    // A record one byte short.
    let space = pq::record_size(SCHEME_ML_DSA_44).unwrap() - 1;
    let short = create_account_with_seed(&me, &pq::record_address(&me), &me, pq::RECORD_SEED, SOL, space as u64, &pq::PROGRAM_ID);
    let t = attested(&r, &alice, &[short, pq::instruction::register(&me, SCHEME_ML_DSA_44, &key.public)], &[], &[(me, &key)]);
    let block = r.produce_block(vec![t]);
    assert_eq!(
        block.transactions[0].status,
        Err(TransactionError::InstructionError(2, InstructionError::Custom(PqError::WrongRecordSize as u32)))
    );
    assert!(record(&r, &me).is_none() && record(&r, &them).is_none());
}

// ----- requiring -----

#[test]
fn a_required_key_gates_every_transaction_the_account_signs() {
    let (alice, key, other) = (keypair(1), pq_key(1), pq_key(2));
    let (me, bob, carol) = (alice.pubkey(), keypair(2), Pubkey::new_unique());
    let mut r = with_required_key(&alice, &key);
    r.airdrop(&bob.pubkey(), 10 * SOL);
    let send = |lamports| transfer(&me, &carol, lamports);

    // Ed25519 alone no longer moves the account.
    let plain = tx(&r, &alice, &[send(SOL)], &[]);
    assert_eq!(r.check_transaction(&plain, true).unwrap_err().error, TransactionError::SignatureFailure);
    // Nor as a co-signer of someone else's transaction.
    let cosigned = tx(&r, &bob, &[send(SOL)], &[&alice]);
    // Nor with an attestation by a key that isn't hers...
    let by_another = attested(&r, &alice, &[send(SOL)], &[], &[(me, &other)]);
    // ...or one that names her key but was signed by another.
    let mut message = message_with_attestations(r.latest_blockhash(), &me, &[send(SOL)], &[(me, &key)]);
    let by_other = other.attest(&message, &me, &key.hash);
    assert!(pq::instruction::set_attestation_signature(&mut message, &me, &key.hash, &by_other));
    let forged = Transaction::new(&[&alice], message, r.latest_blockhash());
    // Nor with her attestation for a different message: 1 SOL signed, 50 SOL sent.
    let small = message_with_attestations(r.latest_blockhash(), &me, &[send(SOL)], &[(me, &key)]);
    let mut big = message_with_attestations(r.latest_blockhash(), &me, &[send(50 * SOL)], &[(me, &key)]);
    assert!(pq::instruction::set_attestation_signature(&mut big, &me, &key.hash, &key.attest(&small, &me, &key.hash)));
    let moved = Transaction::new(&[&alice], big, r.latest_blockhash());

    let block = r.produce_block(vec![plain, cosigned, by_another, forged, moved]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, "requires its post-quantum key");
    assert_rejected(&block, 1, TransactionError::SignatureFailure, "requires its post-quantum key");
    assert_rejected(&block, 2, TransactionError::SignatureFailure, "neither registered for");
    assert_rejected(&block, 3, TransactionError::SignatureFailure, "doesn't verify");
    assert_rejected(&block, 4, TransactionError::SignatureFailure, "doesn't verify");
    assert_eq!(r.balance(&carol), 0);

    // With her key: it lands, alone or as a co-signer.
    let good = attested(&r, &alice, &[send(SOL)], &[], &[(me, &key)]);
    let cosigned = attested(&r, &bob, &[send(2 * SOL)], &[&alice], &[(me, &key)]);
    let block = r.produce_block(vec![good, cosigned]);
    assert_ok(&block, 0);
    assert_ok(&block, 1);
    assert_eq!(block.transactions[0].fee, 2 * LAMPORTS_PER_SIGNATURE);
    assert_eq!(block.transactions[1].fee, 3 * LAMPORTS_PER_SIGNATURE, "two Ed25519 signatures and one attestation");
    assert_eq!(r.balance(&carol), 3 * SOL);

    // Turning it off needs the key too, and applies from the next block.
    let off_without = tx(&r, &alice, &[pq::instruction::set_required(&me, false, &key.hash)], &[]);
    let off = set_required(&r, &alice, &key, false);
    let still_gated = tx(&r, &alice, &[send(SOL)], &[]);
    let block = r.produce_block(vec![off_without, off, still_gated]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, "by the registered key");
    assert_ok(&block, 1);
    assert_rejected(&block, 2, TransactionError::SignatureFailure, "requires its post-quantum key");
    assert!(!record(&r, &me).unwrap().required);
    assert_ok(&r.produce_block(vec![tx(&r, &alice, &[send(SOL)], &[])]), 0);
}

/// Registering and requiring apply from the next block: admission reads the accounts as the
/// block started.
#[test]
fn requiring_takes_effect_from_the_next_block() {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let (alice, key) = (keypair(1), pq_key(1));
    let (me, carol) = (alice.pubkey(), Pubkey::new_unique());
    r.airdrop(&me, 100 * SOL);
    let send = |r: &Rollup, lamports| tx(r, &alice, &[transfer(&me, &carol, lamports)], &[]);

    // SetRequired in the block that registers: the key isn't in the record when the block
    // starts, so its attestation names an unknown key.
    let block = r.produce_block(vec![register(&r, &alice, &key), set_required(&r, &alice, &key, true)]);
    assert_ok(&block, 0);
    assert_rejected(&block, 1, TransactionError::SignatureFailure, "neither registered for");

    // In the block that requires, a plain transaction after it still lands.
    let block = r.produce_block(vec![set_required(&r, &alice, &key, true), send(&r, SOL)]);
    assert_ok(&block, 0);
    assert_ok(&block, 1);
    assert!(record(&r, &me).unwrap().required);
    // From the next block it doesn't.
    let block = r.produce_block(vec![send(&r, 2 * SOL)]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, "requires its post-quantum key");
    assert_eq!(r.balance(&carol), SOL);
}

/// A simulation that skips signature checks skips the post-quantum signature too, but not
/// the rule that there must be an attestation.
#[test]
fn simulation_without_signature_checks_still_needs_the_attestation() {
    let (alice, key) = (keypair(1), pq_key(1));
    let (me, carol) = (alice.pubkey(), Pubkey::new_unique());
    let r = with_required_key(&alice, &key);
    let plain = tx(&r, &alice, &[transfer(&me, &carol, SOL)], &[]);
    assert_eq!(r.simulate(&plain, false).outcome.status, Err(TransactionError::SignatureFailure));
    let message = message_with_attestations(r.latest_blockhash(), &me, &[transfer(&me, &carol, SOL)], &[(me, &key)]);
    let unsigned = Transaction::new_unsigned(message);
    let simulated = r.simulate(&unsigned, false);
    assert_eq!(simulated.outcome.status, Ok(()));
    assert_eq!(simulated.outcome.fee, 2 * LAMPORTS_PER_SIGNATURE);
    assert_eq!(r.simulate(&unsigned, true).outcome.status, Err(TransactionError::SignatureFailure));
}

// ----- replays -----

/// Someone who can forge Ed25519 can sign the same message again. With an attestation the
/// message itself is remembered, so it lands once.
#[test]
fn an_attested_message_lands_once_whatever_signs_it() {
    let (alice, key) = (keypair(1), pq_key(1));
    let (me, carol) = (alice.pubkey(), Pubkey::new_unique());
    let mut r = with_required_key(&alice, &key);
    let remembered = r.seen_signature_count();

    let first = attested(&r, &alice, &[transfer(&me, &carol, SOL)], &[], &[(me, &key)]);
    let second = resigned(&first, &alice, 1);
    let third = resigned(&first, &alice, 2);
    assert_ne!(third.signatures[0], second.signatures[0]);

    // In the same block, and in later ones.
    let block = r.produce_block(vec![first.clone(), second.clone()]);
    assert_ok(&block, 0);
    assert_rejected(&block, 1, TransactionError::AlreadyProcessed, "already landed with a post-quantum attestation");
    let block = r.produce_block(vec![third.clone(), second, first]);
    assert_rejected(&block, 0, TransactionError::AlreadyProcessed, "already landed with a post-quantum attestation");
    assert_rejected(&block, 1, TransactionError::AlreadyProcessed, "already landed with a post-quantum attestation");
    assert_eq!(block.transactions[2].status, Err(TransactionError::AlreadyProcessed));
    assert_eq!(r.check_transaction(&third, true).unwrap_err().error, TransactionError::AlreadyProcessed);
    assert_eq!(r.balance(&carol), SOL);

    // Each landed attested transaction is remembered twice (its signature and its message);
    // both expire with the blockhash, after which the blockhash check refuses it.
    assert_eq!(r.seen_signature_count(), remembered + 2);
    for _ in 0..150 {
        r.produce_block(vec![]);
    }
    assert_eq!(r.seen_signature_count(), 0);
    assert_eq!(r.produce_block(vec![third]).transactions[0].status, Err(TransactionError::BlockhashNotFound));
}

/// Without an attestation nothing changed: a transaction is still known by its signature,
/// so the key's holder signing the same message twice makes two transactions.
#[test]
fn an_unattested_message_is_still_known_by_its_signature() {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let (bob, carol) = (keypair(2), Pubkey::new_unique());
    r.airdrop(&bob.pubkey(), 10 * SOL);
    let first = tx(&r, &bob, &[transfer(&bob.pubkey(), &carol, SOL)], &[]);
    let second = resigned(&first, &bob, 1);
    let block = r.produce_block(vec![first, second]);
    assert_ok(&block, 0);
    assert_ok(&block, 1);
    assert_eq!(r.balance(&carol), 2 * SOL);
    assert_eq!(r.seen_signature_count(), 2);
}

// ----- rotating -----

#[test]
fn rotating_needs_the_old_key_and_the_new_one() {
    let (alice, old, new, other) = (keypair(1), pq_key(1), pq_key(2), pq_key(3));
    let (me, carol) = (alice.pubkey(), Pubkey::new_unique());
    let mut r = with_required_key(&alice, &old);
    let rotate = pq::instruction::rotate(&me, SCHEME_ML_DSA_44, &old.hash, &new.public);
    let send = |r: &Rollup, key: &PqKey, lamports| attested(r, &alice, &[transfer(&me, &carol, lamports)], &[], &[(me, key)]);

    // The new key alone (what someone holding only the Ed25519 key could do), the old key
    // alone, and a rotation that names the wrong current key.
    let new_only = attested(&r, &alice, &[rotate.clone()], &[], &[(me, &new)]);
    let old_only = attested(&r, &alice, &[rotate.clone()], &[], &[(me, &old)]);
    let wrong_current = pq::instruction::rotate(&me, SCHEME_ML_DSA_44, &other.hash, &new.public);
    let wrong = attested(&r, &alice, &[wrong_current], &[], &[(me, &old), (me, &new)]);
    let block = r.produce_block(vec![new_only, old_only, wrong]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, "by the current key");
    assert_rejected(&block, 1, TransactionError::SignatureFailure, "by the new key");
    assert_rejected(&block, 2, TransactionError::SignatureFailure, "by the current key");
    assert_eq!(record(&r, &me).unwrap().key_hash, old.hash);

    // Both: the record holds the new key and stays required. In the same block the old key
    // still signs (the block started with it), and a SetRequired it backs runs after the
    // rotation and finds the key changed.
    let both = attested(&r, &alice, &[rotate], &[], &[(me, &old), (me, &new)]);
    let turn_off = set_required(&r, &alice, &old, false);
    let block = r.produce_block(vec![both, send(&r, &old, SOL), turn_off]);
    assert_ok(&block, 0);
    assert_eq!(block.transactions[0].fee, 3 * LAMPORTS_PER_SIGNATURE);
    assert_ok(&block, 1);
    assert_eq!(
        block.transactions[2].status,
        Err(TransactionError::InstructionError(1, InstructionError::Custom(PqError::KeyChanged as u32)))
    );
    let stored = record(&r, &me).unwrap();
    assert_eq!((stored.key_hash, stored.required, &stored.public_key), (new.hash, true, &new.public));

    // From the next block the old key is refused and the new one signs.
    let block = r.produce_block(vec![send(&r, &old, 2 * SOL), send(&r, &new, 4 * SOL)]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, "neither registered for");
    assert_ok(&block, 1);
    assert_eq!(r.balance(&carol), 5 * SOL);

    // Rotating to the key it already holds is refused by the program.
    let same = pq::instruction::rotate(&me, SCHEME_ML_DSA_44, &new.hash, &new.public);
    let block = r.produce_block(vec![attested(&r, &alice, &[same], &[], &[(me, &new)])]);
    assert_eq!(
        block.transactions[0].status,
        Err(TransactionError::InstructionError(1, InstructionError::Custom(PqError::SameKey as u32)))
    );
}

/// A registered key that isn't required yet is still the only thing that can replace
/// itself: an Ed25519 signature alone can't rotate it, and a transaction can't vouch for
/// its own "current" key by introducing that key itself.
#[test]
fn a_registered_key_cannot_be_replaced_without_it() {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let (alice, real, mine, next) = (keypair(1), pq_key(1), pq_key(2), pq_key(3));
    let me = alice.pubkey();
    r.airdrop(&me, 100 * SOL);
    assert_ok(&r.produce_block(vec![register(&r, &alice, &real)]), 0);
    assert!(!record(&r, &me).unwrap().required);
    let rotate = |current: &PqKey, to: &PqKey| pq::instruction::rotate(&me, SCHEME_ML_DSA_44, &current.hash, &to.public);

    // The new key alone.
    let plain = attested(&r, &alice, &[rotate(&real, &mine)], &[], &[(me, &mine)]);
    // Two rotations that name each other's new key as current, each attested: every
    // signature verifies, but neither "current" key is the one in the record.
    let circular = attested(&r, &alice, &[rotate(&mine, &next), rotate(&next, &mine)], &[], &[(me, &mine), (me, &next)]);
    // The same trick for SetRequired: a rotation is only there to bring the key along.
    let require = pq::instruction::set_required(&me, true, &mine.hash);
    let sneaky = attested(&r, &alice, &[require, rotate(&mine, &mine)], &[], &[(me, &mine)]);
    let block = r.produce_block(vec![plain, circular, sneaky]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, "by the current key");
    assert_rejected(&block, 1, TransactionError::SignatureFailure, "by the current key");
    assert_rejected(&block, 2, TransactionError::SignatureFailure, "by the registered key");
    assert_eq!(record(&r, &me).unwrap().key_hash, real.hash);
}

// ----- co-signers -----

/// A key that only co-signs: no instruction but its own attestation refers to it. The
/// attestation lists it as a read-only signer account, which is what makes it a signer of
/// the transaction. A fee payer and such a co-signer, each with their own key.
#[test]
fn a_co_signer_nothing_else_refers_to_carries_its_own_attestation() {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let (payer, character) = (keypair(1), keypair(2));
    let (payer_key, character_key) = (pq_key(1), pq_key(2));
    let (p, c, carol) = (payer.pubkey(), character.pubkey(), Pubkey::new_unique());
    r.airdrop(&p, 100 * SOL);
    r.airdrop(&c, SOL);
    let block = r.produce_block(vec![register(&r, &payer, &payer_key), register(&r, &character, &character_key)]);
    assert_ok(&block, 0);
    assert_ok(&block, 1);
    assert_ok(&r.produce_block(vec![set_required(&r, &payer, &payer_key, true)]), 0);
    let send = |lamports| transfer(&p, &carol, lamports);

    // Both attested. The character appears in the message only as its attestation's account.
    let both = attested(&r, &payer, &[send(SOL)], &[&character], &[(p, &payer_key), (c, &character_key)]);
    assert_eq!(both.message.header.num_required_signatures, 2);
    assert_eq!(both.message.header.num_readonly_signed_accounts, 1);
    assert_eq!(both.message.account_keys[..2], [p, c]);
    let uses_character = |ix: &solana_message::compiled_instruction::CompiledInstruction| ix.accounts.contains(&1);
    assert_eq!(both.message.instructions.iter().filter(|ix| uses_character(ix)).count(), 1, "only its Attest");

    // The character's key is registered but not required yet: the payer's attestation alone
    // is enough, with the character co-signing or not.
    let payer_only = attested(&r, &payer, &[send(2 * SOL)], &[], &[(p, &payer_key)]);
    let mut cosigned_transfer = send(4 * SOL);
    cosigned_transfer.accounts.push(solana_instruction::AccountMeta::new_readonly(c, true));
    let cosigned_unattested = attested(&r, &payer, &[cosigned_transfer.clone()], &[&character], &[(p, &payer_key)]);
    // The character's attestation without its account, in a transaction it doesn't sign.
    let mut bare = pq::instruction::attest(&c, SCHEME_ML_DSA_44, &character_key.hash, &[0; pq::ML_DSA_44_SIGNATURE_LEN]);
    bare.accounts.clear();
    let mut message = message_with_attestations(r.latest_blockhash(), &p, &[bare, send(SOL)], &[(p, &payer_key)]);
    let signature = character_key.attest(&message, &c, &character_key.hash);
    assert!(pq::instruction::set_attestation_signature(&mut message, &c, &character_key.hash, &signature));
    let unsigned_by_character = sign_attested(message, &[&payer], &[(p, &payer_key)]);
    // The character's attestation signed with the payer's post-quantum key.
    let mut message = message_with_attestations(r.latest_blockhash(), &p, &[send(SOL / 2)], &[(p, &payer_key), (c, &character_key)]);
    let (payers, characters) = (payer_key.attest(&message, &p, &payer_key.hash), payer_key.attest(&message, &c, &character_key.hash));
    assert!(pq::instruction::set_attestation_signature(&mut message, &p, &payer_key.hash, &payers));
    assert!(pq::instruction::set_attestation_signature(&mut message, &c, &character_key.hash, &characters));
    let wrong_key = Transaction::new(&[&payer, &character], message, r.latest_blockhash());

    let block = r.produce_block(vec![both, payer_only, cosigned_unattested, unsigned_by_character, wrong_key]);
    assert_ok(&block, 0);
    assert_eq!(block.transactions[0].fee, 4 * LAMPORTS_PER_SIGNATURE, "two Ed25519 signatures, two attestations");
    assert_ok(&block, 1);
    assert_ok(&block, 2);
    assert_rejected(&block, 3, TransactionError::SignatureFailure, "doesn't sign this transaction");
    assert_rejected(&block, 4, TransactionError::SignatureFailure, "doesn't verify");
    assert_eq!(r.balance(&carol), 7 * SOL);

    // The character requires its key (its own transaction: it pays and attests).
    assert_ok(&r.produce_block(vec![set_required(&r, &character, &character_key, true)]), 0);

    // Now a transaction the character co-signs needs the character's attestation too.
    let without = attested(&r, &payer, &[cosigned_transfer], &[&character], &[(p, &payer_key)]);
    let payer_missing = attested(&r, &payer, &[send(SOL)], &[&character], &[(c, &character_key)]);
    let both = attested(&r, &payer, &[send(8 * SOL)], &[&character], &[(p, &payer_key), (c, &character_key)]);
    // An Attest that lists no accounts is as good, when the key signs for another reason
    // (here the payer's: it is the fee payer).
    let mut payers = pq::instruction::attest(&p, SCHEME_ML_DSA_44, &payer_key.hash, &[0; pq::ML_DSA_44_SIGNATURE_LEN]);
    payers.accounts.clear();
    let mut message = message_with_attestations(r.latest_blockhash(), &p, &[payers, send(16 * SOL)], &[(c, &character_key)]);
    let signature = payer_key.attest(&message, &p, &payer_key.hash);
    assert!(pq::instruction::set_attestation_signature(&mut message, &p, &payer_key.hash, &signature));
    let no_accounts = sign_attested(message, &[&payer, &character], &[(c, &character_key)]);
    let block = r.produce_block(vec![without, payer_missing, both, no_accounts]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, &format!("{c} requires its post-quantum key"));
    assert_rejected(&block, 1, TransactionError::SignatureFailure, &format!("{p} requires its post-quantum key"));
    assert_ok(&block, 2);
    assert_ok(&block, 3);
    assert_eq!(r.balance(&carol), 31 * SOL);
}

// ----- everyone else -----

#[test]
fn accounts_without_a_key_behave_as_before() {
    let (alice, key) = (keypair(1), pq_key(1));
    let (bob, carol) = (keypair(2), Pubkey::new_unique());
    let mut r = with_required_key(&alice, &key);
    r.airdrop(&bob.pubkey(), 10 * SOL);

    let plain = tx(&r, &bob, &[transfer(&bob.pubkey(), &carol, SOL)], &[]);
    assert_eq!(r.fee_for_message(&plain.message), Ok(LAMPORTS_PER_SIGNATURE));
    // An attestation for an account with no key, and one for an account that doesn't sign
    // (an Attest that lists no accounts: Alice's key is named in its data only).
    let unregistered = attested(&r, &bob, &[transfer(&bob.pubkey(), &carol, SOL)], &[], &[(bob.pubkey(), &key)]);
    let mut for_alice = pq::instruction::attest(&alice.pubkey(), SCHEME_ML_DSA_44, &key.hash, &[0; pq::ML_DSA_44_SIGNATURE_LEN]);
    for_alice.accounts.clear();
    let mut message =
        Message::new_with_blockhash(&[for_alice, transfer(&bob.pubkey(), &carol, SOL)], Some(&bob.pubkey()), &r.latest_blockhash());
    let signature = key.attest(&message, &alice.pubkey(), &key.hash);
    assert!(pq::instruction::set_attestation_signature(&mut message, &alice.pubkey(), &key.hash, &signature));
    let not_a_signer = Transaction::new(&[&bob], message, r.latest_blockhash());
    // Bob paying Alice needs nothing from Alice: she doesn't sign.
    let to_alice = tx(&r, &bob, &[transfer(&bob.pubkey(), &alice.pubkey(), SOL)], &[]);
    let block = r.produce_block(vec![plain, unregistered, not_a_signer, to_alice]);
    assert_ok(&block, 0);
    assert_eq!(block.transactions[0].fee, LAMPORTS_PER_SIGNATURE);
    assert_rejected(&block, 1, TransactionError::SignatureFailure, "neither registered for");
    assert_rejected(&block, 2, TransactionError::SignatureFailure, "doesn't sign this transaction");
    assert_ok(&block, 3);
    assert_eq!(r.balance(&carol), SOL);
}

#[test]
fn malformed_instructions_are_refused_at_admission() {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let alice = keypair(1);
    r.airdrop(&alice.pubkey(), 10 * SOL);
    let ix = |data: Vec<u8>| Instruction { program_id: pq::PROGRAM_ID, accounts: vec![], data };
    let mut short_attest = pq::instruction::attest(&alice.pubkey(), SCHEME_ML_DSA_44, &[0; 32], &[0; pq::ML_DSA_44_SIGNATURE_LEN]);
    short_attest.data.pop();
    let no_accounts = ix(pq::instruction::set_required(&alice.pubkey(), true, &[0; 32]).data);
    let block = r.produce_block(vec![
        tx(&r, &alice, &[ix(vec![])], &[]),
        tx(&r, &alice, &[ix(vec![9, 9, 9])], &[]),
        tx(&r, &alice, &[short_attest], &[]),
        tx(&r, &alice, &[no_accounts], &[]),
    ]);
    for i in 0..3 {
        assert_rejected(&block, i, TransactionError::SanitizeFailure, "post-quantum keys");
    }
    assert_rejected(&block, 3, TransactionError::SanitizeFailure, "needs the record and the owner accounts");
}

// ----- activation in the middle of a chain -----

/// A chain that turns post-quantum keys on at slot 3: before it nothing differs from the
/// chain without them, from it the program exists, and the whole log replays to the same
/// blockhashes with the same setting (and only with it).
#[test]
fn activation_mid_chain_replays_block_for_block() {
    let config = RollupConfig { post_quantum_activation_slot: Some(3), big_models: false };
    let (alice, key) = (keypair(1), pq_key(1));
    let (me, carol) = (alice.pubkey(), keypair(3).pubkey());

    let mut r = Rollup::with_config(GENESIS, config);
    assert_eq!(r.latest_blockhash().to_string(), PLAIN_GENESIS, "the same genesis");
    let mut log = plain_chain(&mut r);
    let got = hashes(&log);
    assert_eq!(got[..2], plain_hashes()[..2], "blocks before activation are the blocks they were");
    assert_ne!(got[2], plain_hashes()[2], "the activation block has one more account");
    assert!(r.get_account(&pq::PROGRAM_ID).is_some());

    // After activation: register, require, and a gated transfer, with rejected ones mixed in.
    let mut produce = |r: &mut Rollup, txs: Vec<Transaction>| {
        let block = r.produce_block(txs.clone());
        log.push((txs, block.clone()));
        block
    };
    let txs = vec![register(&r, &alice, &key)];
    assert_ok(&produce(&mut r, txs), 0);
    let txs = vec![set_required(&r, &alice, &key, true)];
    assert_ok(&produce(&mut r, txs), 0);
    let good = attested(&r, &alice, &[transfer(&me, &carol, SOL)], &[], &[(me, &key)]);
    let txs = vec![tx(&r, &alice, &[transfer(&me, &carol, SOL)], &[]), good.clone(), resigned(&good, &alice, 1)];
    let block = produce(&mut r, txs);
    assert!(!block.transactions[0].processed && block.transactions[1].status.is_ok() && !block.transactions[2].processed);
    produce(&mut r, vec![]);
    assert_eq!(log.len(), 9);

    // The same transactions, block by block, on a fresh rollup with the same setting.
    let replay = |config: RollupConfig| {
        let mut again = Rollup::with_config(GENESIS, config);
        for k in [1u8, 2, 4] {
            // plain_chain's airdrops, in its order
            again.airdrop(&keypair(k).pubkey(), [0, 100 * SOL, 5 * SOL, 0, 10_000][k as usize]);
        }
        log.iter().map(|(txs, _)| again.produce_block(txs.clone())).map(|b| (b.blockhash, b.state_root)).collect::<Vec<_>>()
    };
    let expected: Vec<_> = log.iter().map(|(_, b)| (b.blockhash, b.state_root)).collect();
    assert_eq!(replay(config), expected);
    // Without the setting the first two blocks agree and nothing after does.
    let without = replay(RollupConfig::default());
    assert_eq!(without[..2], expected[..2]);
    assert!(without[2..].iter().zip(&expected[2..]).all(|(a, b)| a != b));
    // Nor with another activation slot.
    assert_ne!(replay(RollupConfig { post_quantum_activation_slot: Some(4), big_models: false })[2..], expected[2..]);
}

/// Before the activation slot the program's instructions fail like any missing program's,
/// in the block before it too.
#[test]
fn before_activation_the_program_is_missing() {
    let mut r = Rollup::with_config(GENESIS, RollupConfig { post_quantum_activation_slot: Some(3), big_models: false });
    let (alice, key) = (keypair(1), pq_key(1));
    r.airdrop(&alice.pubkey(), 100 * SOL);
    for slot in 1..3 {
        let block = r.produce_block(vec![register(&r, &alice, &key)]);
        assert_eq!(block.slot, slot);
        assert_eq!(block.transactions[0].status, Err(TransactionError::ProgramAccountNotFound));
        assert!(r.get_account(&pq::PROGRAM_ID).is_none());
    }
    let block = r.produce_block(vec![register(&r, &alice, &key)]);
    assert_eq!(block.slot, 3);
    assert_ok(&block, 0);
    assert!(record(&r, &alice.pubkey()).is_some());
}

/// A chain that was running without post-quantum keys takes them on from a later block
/// (`schedule_post_quantum`), and is then the chain it would be had it been configured with
/// that slot from the start: the same blocks before, at and after it.
#[test]
fn scheduling_mid_chain_is_the_same_chain_as_configuring_it() {
    let (alice, key) = (keypair(1), pq_key(1));
    // `plain_chain` is five blocks; the upgrade starts with the sixth.
    let after = |r: &mut Rollup| {
        let mut blocks = vec![r.produce_block(vec![register(r, &alice, &key)])];
        blocks.push(r.produce_block(vec![set_required(r, &alice, &key, true)]));
        blocks.push(r.produce_block(vec![tx(r, &alice, &[transfer(&alice.pubkey(), &keypair(3).pubkey(), SOL)], &[])]));
        blocks.into_iter().map(|b| (b.blockhash, b.state_root, b.transactions[0].status.clone())).collect::<Vec<_>>()
    };

    let mut scheduled = Rollup::new(GENESIS);
    assert_eq!(hashes(&plain_chain(&mut scheduled)), plain_hashes());
    assert_eq!(scheduled.schedule_post_quantum(5), Err("post-quantum keys can only start after the tip (slot 5), not at slot 5".into()));
    assert_eq!(scheduled.schedule_post_quantum(6), Ok(()));
    assert_eq!(scheduled.config(), RollupConfig { post_quantum_activation_slot: Some(6), big_models: false });
    assert_eq!(scheduled.schedule_post_quantum(7), Err("post-quantum keys already start at slot 6".into()));
    assert!(scheduled.get_account(&pq::PROGRAM_ID).is_none(), "not before its block");

    let mut configured = Rollup::with_config(GENESIS, RollupConfig { post_quantum_activation_slot: Some(6), big_models: false });
    assert_eq!(hashes(&plain_chain(&mut configured)), plain_hashes());

    let (a, b) = (after(&mut scheduled), after(&mut configured));
    assert_eq!(a, b);
    assert!(a[0].2.is_ok() && a[1].2.is_ok(), "registered and required: {a:?}");
    assert_eq!(a[2].2, Err(TransactionError::SignatureFailure), "the key is required now");
    assert_eq!(scheduled.state_root(), configured.state_root());
}

/// Lamports sent to the program's address before the upgrade (anyone can, it's an ordinary
/// address until then) don't stop it: the activation block puts the program there.
#[test]
fn lamports_at_the_program_address_do_not_block_the_upgrade() {
    let (alice, key) = (keypair(1), pq_key(1));
    let mut r = Rollup::new(GENESIS);
    r.airdrop(&alice.pubkey(), 100 * SOL);
    assert_ok(&r.produce_block(vec![tx(&r, &alice, &[transfer(&alice.pubkey(), &pq::PROGRAM_ID, SOL)], &[])]), 0);
    assert_eq!(r.balance(&pq::PROGRAM_ID), SOL);
    assert_eq!(r.schedule_post_quantum(2), Ok(()));
    assert_ok(&r.produce_block(vec![register(&r, &alice, &key)]), 0);
    let program = r.get_account(&pq::PROGRAM_ID).unwrap();
    assert!(program.executable() && *program.owner() == solana_sdk_ids::native_loader::id());
    // And it can't be paid afterwards: the address is reserved, so never writable.
    let block = r.produce_block(vec![tx(&r, &alice, &[transfer(&alice.pubkey(), &pq::PROGRAM_ID, SOL)], &[])]);
    assert!(block.transactions[0].status.is_err(), "{:?}", block.transactions[0].status);
    assert_eq!(r.get_account(&pq::PROGRAM_ID).unwrap(), program);
}

// ----- snapshots -----

/// A snapshot taken after activation, with attested transactions in the recent window,
/// restores to the same rollup: the same root, the same next block, and the messages that
/// landed are still remembered.
#[test]
fn snapshots_round_trip_across_activation() {
    for activation in [0, 2] {
        let config = RollupConfig { post_quantum_activation_slot: Some(activation), big_models: false };
        let (alice, key) = (keypair(1), pq_key(1));
        let (me, carol) = (alice.pubkey(), keypair(3).pubkey());
        let genesis = || {
            let mut r = Rollup::with_config(GENESIS, config);
            r.airdrop(&me, 100 * SOL);
            r
        };
        let mut r = genesis();
        r.produce_block(vec![]);
        r.produce_block(vec![]);
        assert_ok(&r.produce_block(vec![register(&r, &alice, &key)]), 0);
        assert_ok(&r.produce_block(vec![set_required(&r, &alice, &key, true)]), 0);
        let landed = attested(&r, &alice, &[transfer(&me, &carol, SOL)], &[], &[(me, &key)]);
        assert_ok(&r.produce_block(vec![landed.clone()]), 0);

        let (meta, changed, deleted) = snapshot_of(&r, &genesis());
        assert!(meta.seen_signatures.iter().any(|(_, sigs)| sigs.contains(&pq::seen_marker(&pq::message_digest(&landed.message)))));
        let mut restored = genesis();
        restored.restore(meta.clone(), changed.clone(), &deleted).expect("restores");
        assert_eq!(restored.meta(), meta);
        assert_eq!(restored.state_root(), r.state_root());

        // The same next block on both: a replay of the landed message under a new signature
        // (refused), a plain transfer (refused: the key is required) and an attested one.
        let next = vec![
            resigned(&landed, &alice, 1),
            tx(&r, &alice, &[transfer(&me, &carol, SOL)], &[]),
            attested(&r, &alice, &[transfer(&me, &carol, 2 * SOL)], &[], &[(me, &key)]),
        ];
        let (a, b) = (r.produce_block(next.clone()), restored.produce_block(next));
        assert_eq!((a.blockhash, a.state_root), (b.blockhash, b.state_root));
        assert_eq!(b.transactions[0].status, Err(TransactionError::AlreadyProcessed));
        assert_eq!(b.transactions[1].status, Err(TransactionError::SignatureFailure));
        assert_ok(&b, 2);
        assert_eq!(restored.balance(&carol), 3 * SOL);

        // A rollup with other rules refuses the snapshot rather than carry on under them:
        // one that doesn't know about the activation, and one that activates later.
        if activation > 0 {
            for other in [None, Some(meta.slot + 1)] {
                let mut wrong = Rollup::with_config(GENESIS, RollupConfig { post_quantum_activation_slot: other, big_models: false });
                wrong.airdrop(&me, 100 * SOL);
                let error = wrong.restore(meta.clone(), changed.clone(), &deleted).unwrap_err();
                assert!(error.contains("has the post-quantum keys program"), "{error}");
            }
        }
        // And one whose rules say the program should exist can't take a snapshot without it.
        let mut early = Rollup::with_config(GENESIS, config);
        early.airdrop(&me, 100 * SOL);
        let without: Vec<_> = changed.iter().filter(|(k, _)| *k != pq::PROGRAM_ID).cloned().collect();
        if activation > 0 {
            let error = early.restore(meta, without, &deleted).unwrap_err();
            assert!(error.contains("has no such program"), "{error}");
        }
    }
}

// ----- cost -----

// ----- the verifier against a second implementation -----

/// What the cross-check below hashes to. `llm/pq.test.cjs` has the same constant and computes
/// it with @noble/post-quantum, the library the JavaScript signer uses.
const CROSS_CHECK: &str = "d5e0c220a10a6958b97f5e8d73756a79eb3f7ddb4208bb3f1230c0ac7128a264";

/// The chain verifies with the `ml-dsa` crate; clients here sign with @noble/post-quantum.
/// Both derive the same keys from the same seeds, sign the same messages deterministically
/// and try the same broken variants. Everything they produce goes into one hash: the same
/// hash on both sides means the same public keys, the same signature bytes, and the same
/// yes or no for every variant, from two implementations that share no code.
#[test]
fn ml_dsa_44_agrees_with_the_javascript_implementation() {
    use sha2::{Digest, Sha256};
    const KEYS: u8 = 6;
    const MESSAGES: u8 = 4;
    // An ML-DSA-44 signature's three parts: the challenge, the response, the hints.
    const C_TILDE: usize = 32;
    const Z_BYTES: usize = 2304;
    const HINT_BYTES: usize = 84;
    assert_eq!(C_TILDE + Z_BYTES + HINT_BYTES, pq::ML_DSA_44_SIGNATURE_LEN);
    let sha = |parts: &[&[u8]]| -> [u8; 32] {
        let mut h = Sha256::new();
        parts.iter().for_each(|p| h.update(p));
        h.finalize().into()
    };
    let flip = |sig: &[u8], bit: usize| {
        let mut out = sig.to_vec();
        out[bit >> 3] ^= 1 << (bit & 7);
        out
    };
    let yes = |public: &[u8], msg: &[u8], context: &[u8], sig: &[u8]| pq::ml_dsa_44_verify(public, msg, context, sig);

    let keys: Vec<_> = (0..KEYS).map(|k| SigningKey::<MlDsa44>::from_seed(&sha(&[b"neuron-pq-cross-key", &[k]]).into())).collect();
    let publics: Vec<Vec<u8>> = keys.iter().map(|key| key.verifying_key().encode().to_vec()).collect();
    let mut all = Sha256::new();
    let (mut total, mut accepted) = (0usize, 0usize);
    let mut record = |all: &mut Sha256, bits: &[bool]| {
        all.update(bits.iter().map(|b| *b as u8).collect::<Vec<_>>());
        total += bits.len();
        accepted += bits.iter().filter(|b| **b).count();
    };
    for k in 0..KEYS as usize {
        let public = &publics[k];
        all.update(public);
        for m in 0..MESSAGES as usize {
            let msg = sha(&[b"neuron-pq-cross-msg", &[k as u8, m as u8]]);
            let sig = keys[k].expanded_key().sign_deterministic(&msg, pq::SIGNING_CONTEXT).expect("signs").encode().to_vec();
            all.update(&sig);
            let mut other = msg;
            other[0] ^= 1;
            let bits = [
                yes(public, &msg, pq::SIGNING_CONTEXT, &sig),
                yes(public, &msg, pq::SIGNING_CONTEXT, &flip(&sig, (k * 37 + m * 11) % (C_TILDE * 8))),
                yes(public, &msg, pq::SIGNING_CONTEXT, &flip(&sig, C_TILDE * 8 + (k * 1009 + m * 7919) % (Z_BYTES * 8))),
                yes(public, &msg, pq::SIGNING_CONTEXT, &flip(&sig, (C_TILDE + Z_BYTES) * 8 + (k * 53 + m * 29) % (HINT_BYTES * 8))),
                yes(public, &other, pq::SIGNING_CONTEXT, &sig),
                yes(&publics[(k + 1) % KEYS as usize], &msg, pq::SIGNING_CONTEXT, &sig),
                yes(public, &msg, b"neuron-network/tx/v2", &sig),
                yes(public, &msg, pq::SIGNING_CONTEXT, &sig[..sig.len() - 1]),
            ];
            assert_eq!(bits, [true, false, false, false, false, false, false, false], "key {k}, message {m}");
            record(&mut all, &bits);
            if k == 0 && m == 0 {
                // The hints are where an encoding can be bent without changing a number: every bit.
                let bits: Vec<bool> =
                    (0..HINT_BYTES * 8).map(|b| yes(public, &msg, pq::SIGNING_CONTEXT, &flip(&sig, (C_TILDE + Z_BYTES) * 8 + b))).collect();
                assert!(bits.iter().all(|b| !b), "a signature with a hint bit flipped verifies");
                record(&mut all, &bits);
            }
        }
    }
    assert_eq!((total, accepted), (KEYS as usize * MESSAGES as usize * 8 + HINT_BYTES * 8, KEYS as usize * MESSAGES as usize));
    assert_eq!(hex::encode(all.finalize()), CROSS_CHECK, "this verifier and the JavaScript one disagree");
}

/// Anyone can send lamports to an address, so anyone could put some at the address an
/// owner's record will have, and creating an account there then fails for good. A record is
/// therefore made in place: a transfer of the rent, then an allocation (which also hands the
/// account to the program). That works whether or not someone paid the address first.
#[test]
fn a_record_is_made_in_place_even_where_someone_paid_first() {
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    let (alice, bob, mallory) = (keypair(1), keypair(2), keypair(5));
    let (alices, bobs) = (pq_key(1), pq_key(2));
    for who in [&alice, &bob, &mallory] {
        r.airdrop(&who.pubkey(), 100 * SOL);
    }
    let space = pq::record_size(SCHEME_ML_DSA_44).unwrap();
    let rent = Rent::default().minimum_balance(space);
    // In place: top the address up to the rent, allocate, register.
    let in_place = |r: &Rollup, owner: &Keypair, key: &PqKey| {
        let me = owner.pubkey();
        let address = pq::record_address(&me);
        let there = r.get_account(&address).map(|a| a.lamports()).unwrap_or(0);
        let mut ixs = Vec::new();
        if there < rent {
            ixs.push(transfer(&me, &address, rent - there));
        }
        ixs.push(allocate_with_seed(&address, &me, pq::RECORD_SEED, space as u64, &pq::PROGRAM_ID));
        ixs.push(pq::instruction::register(&me, SCHEME_ML_DSA_44, &key.public));
        attested(r, owner, &ixs, &[], &[(me, key)])
    };

    // Mallory pays Alice's record address before Alice gets to it.
    let paid = tx(&r, &mallory, &[transfer(&mallory.pubkey(), &pq::record_address(&alice.pubkey()), 1_000_000)], &[]);
    assert_ok(&r.produce_block(vec![paid]), 0);
    // Creating the account there fails (the system program's "already in use"), fee paid.
    let block = r.produce_block(vec![register(&r, &alice, &alices)]);
    assert_eq!(block.transactions[0].status, Err(TransactionError::InstructionError(1, InstructionError::Custom(0))));
    assert!(record(&r, &alice.pubkey()).is_none());

    // Made in place, it registers: for Alice, whose address was paid, and for Bob, whose wasn't.
    let block = r.produce_block(vec![in_place(&r, &alice, &alices), in_place(&r, &bob, &bobs)]);
    assert_ok(&block, 0);
    assert_ok(&block, 1);
    for (owner, key) in [(&alice, &alices), (&bob, &bobs)] {
        let record = record(&r, &owner.pubkey()).expect("registered");
        assert_eq!(record.key_hash, key.hash);
        let account = r.get_account(&pq::record_address(&owner.pubkey())).unwrap();
        assert_eq!((account.lamports(), account.data().len(), *account.owner()), (rent.max(1_000_000), space, pq::PROGRAM_ID));
    }
}

/// An attestation is for one signer: its signature covers the signer and the key it names.
/// So the signature a key made for one account can't be used again, in the same message,
/// to register that key for someone else.
#[test]
fn a_signature_attests_for_one_signer_only() {
    let (alice, mallory, key) = (keypair(1), keypair(5), pq_key(1));
    let (a, m) = (alice.pubkey(), mallory.pubkey());
    let mut r = with_required_key(&alice, &key);
    r.airdrop(&m, 10 * SOL);
    // Alice co-signs a transaction of Mallory's that also registers Alice's key for Mallory.
    let ixs = [transfer(&a, &m, 1), create_record(&m), pq::instruction::register(&m, SCHEME_ML_DSA_44, &key.public)];
    let build = |r: &Rollup| message_with_attestations(r.latest_blockhash(), &m, &ixs, &[(a, &key), (m, &key)]);

    // Alice's own attestation, copied into the one that is for Mallory.
    let mut message = build(&r);
    let alices = key.attest(&message, &a, &key.hash);
    assert!(pq::instruction::set_attestation_signature(&mut message, &a, &key.hash, &alices));
    assert!(pq::instruction::set_attestation_signature(&mut message, &m, &key.hash, &alices));
    let copied = Transaction::new(&[&mallory, &alice], message, r.latest_blockhash());
    let block = r.produce_block(vec![copied]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, &format!("the post-quantum signature for {m} doesn't verify"));
    assert!(record(&r, &m).is_none());

    // One key can still stand behind two accounts, when its holder signs for each of them.
    let on_purpose = sign_attested(build(&r), &[&mallory, &alice], &[(a, &key), (m, &key)]);
    assert_ok(&r.produce_block(vec![on_purpose]), 0);
    assert_eq!(record(&r, &m).unwrap().key_hash, key.hash);
}

/// A block records the error of each transaction it refused, and a replay must refuse it
/// with the same one. So which check answers first, for a transaction that fails two, is
/// part of the chain and can't be reordered later: shape, then the post-quantum rules, then
/// the blockhash and duplicates, then the signatures.
#[test]
fn the_order_of_admission_checks_is_part_of_the_chain() {
    let (alice, key) = (keypair(1), pq_key(1));
    let me = alice.pubkey();
    let carol = keypair(3).pubkey();
    let mut r = Rollup::with_config(GENESIS, FROM_GENESIS);
    r.airdrop(&me, 100 * SOL);
    r.airdrop(&carol, SOL);
    assert_ok(&r.produce_block(vec![register(&r, &alice, &key)]), 0);
    // Landed while Ed25519 alone was enough.
    let early = tx(&r, &alice, &[transfer(&me, &carol, 7)], &[]);
    assert_ok(&r.produce_block(vec![early.clone(), set_required(&r, &alice, &key, true)]), 0);

    let unknown = Hash::new_from_array([9; 32]);
    let send = |lamports| transfer(&me, &carol, lamports);
    let with_key = |blockhash: Hash, ixs: &[Instruction]| sign_attested(message_with_attestations(blockhash, &me, ixs, &[(me, &key)]), &[&alice], &[(me, &key)]);
    let mut malformed = pq::instruction::set_required(&me, true, &key.hash);
    malformed.data.push(0);
    // A post-quantum signature by the wrong key, on an otherwise complete transaction.
    let forged = |blockhash: Hash, lamports: u64| {
        let mut message = message_with_attestations(blockhash, &me, &[send(lamports)], &[(me, &key)]);
        let by_other = pq_key(2).attest(&message, &me, &key.hash);
        assert!(pq::instruction::set_attestation_signature(&mut message, &me, &key.hash, &by_other));
        Transaction::new(&[&alice], message, blockhash)
    };
    let unsigned = |mut t: Transaction| {
        t.signatures[0] = Signature::from([1u8; 64]);
        t
    };

    let fresh = r.latest_blockhash();
    let landed = with_key(fresh, &[send(1)]);
    assert_ok(&r.produce_block(vec![landed.clone()]), 0);

    let block = r.produce_block(vec![
        // 0: an unknown blockhash and no attestation.
        sign(unknown, &alice, &[send(2)], &[]),
        // 1: an unknown blockhash and a malformed instruction of the program.
        with_key(unknown, &[malformed.clone()]),
        // 2: an unknown blockhash and a post-quantum signature that doesn't verify.
        forged(unknown, 3),
        // 3: already landed, and since then its signer requires a key it doesn't carry.
        early,
        // 4: a malformed instruction and an Ed25519 signature that doesn't verify.
        unsigned(with_key(fresh, &[malformed])),
        // 5: already landed, sent again with an Ed25519 signature that doesn't verify.
        unsigned(landed),
        // 6: only its post-quantum signature is wrong.
        forged(fresh, 4),
    ]);
    assert_rejected(&block, 0, TransactionError::SignatureFailure, "requires its post-quantum key");
    assert_rejected(&block, 1, TransactionError::SanitizeFailure, "SetRequired needs");
    assert_rejected(&block, 2, TransactionError::BlockhashNotFound, "");
    assert_rejected(&block, 3, TransactionError::SignatureFailure, "requires its post-quantum key");
    assert_rejected(&block, 4, TransactionError::SanitizeFailure, "SetRequired needs");
    assert_rejected(&block, 5, TransactionError::AlreadyProcessed, "under another signature");
    assert_rejected(&block, 6, TransactionError::SignatureFailure, "doesn't verify");
}

/// `cargo test --release -p neuron-sequencer --test post_quantum -- --ignored --nocapture`
#[test]
#[ignore = "a measurement, not a check"]
fn measure_verification_cost() {
    let key = pq_key(1);
    let digest = [7u8; 32];
    let signature = key.sign(&digest);
    let rounds = 2_000;
    let started = std::time::Instant::now();
    for _ in 0..rounds {
        assert!(pq::verify_attestation(SCHEME_ML_DSA_44, &key.public, &digest, &signature));
    }
    let each = started.elapsed() / rounds;
    println!("ML-DSA-44 verification (key decoding included): {each:?} per signature, {rounds} rounds");

    // And a whole admission: a transfer with one attestation against a plain one.
    let alice = keypair(1);
    let (me, carol) = (alice.pubkey(), Pubkey::new_unique());
    let r = with_required_key(&alice, &key);
    let with = attested(&r, &alice, &[transfer(&me, &carol, SOL)], &[], &[(me, &key)]);
    let bob = keypair(2);
    let without = tx(&r, &bob, &[transfer(&bob.pubkey(), &carol, SOL)], &[]);
    for (name, t) in [("attested", &with), ("plain", &without)] {
        let started = std::time::Instant::now();
        for _ in 0..rounds {
            let _ = r.check_transaction(t, true);
        }
        println!("check_transaction, {name}: {:?} each ({} bytes)", started.elapsed() / rounds, bincode::serialized_size(t).unwrap());
    }
}
