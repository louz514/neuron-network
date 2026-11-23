//! Account state and the callbacks the SVM uses to read it.

use {
    crate::state_root,
    solana_account::{Account, AccountSharedData, ReadableAccount},
    solana_clock::Slot,
    solana_program_runtime::loaded_programs::{BlockRelation, ForkGraph},
    solana_pubkey::Pubkey,
    solana_svm_callback::{InvokeContextCallback, TransactionProcessingCallback},
    std::{
        cmp::Ordering,
        collections::{BTreeMap, HashMap},
        sync::{Arc, RwLock},
    },
};

/// Single sequencer, no forks: every earlier slot is an ancestor.
pub struct LinearForkGraph;

impl ForkGraph for LinearForkGraph {
    fn relationship(&self, a: Slot, b: Slot) -> BlockRelation {
        match a.cmp(&b) {
            Ordering::Less => BlockRelation::Ancestor,
            Ordering::Equal => BlockRelation::Equal,
            Ordering::Greater => BlockRelation::Descendant,
        }
    }
}

/// What execution reads from and commits to: the live accounts for a block, or a
/// copy-on-write overlay for a simulation.
pub trait AccountStore: TransactionProcessingCallback {
    fn get(&self, pubkey: &Pubkey) -> Option<AccountSharedData>;
    /// Zero-lamport accounts are deleted, as on Solana.
    fn store(&self, pubkey: Pubkey, account: AccountSharedData);
}

/// All rollup accounts. A BTreeMap so iteration order, and therefore the state
/// root, is deterministic.
#[derive(Clone, Default)]
pub struct AccountsDb {
    inner: Arc<RwLock<Accounts>>,
}

#[derive(Default)]
struct Accounts {
    map: BTreeMap<Pubkey, AccountSharedData>,
    /// Each account's state-root leaf, kept until the account is stored again. A block
    /// rehashes only the accounts it wrote, not the whole state (a model's weights are
    /// hundreds of megabytes that never change).
    hashes: HashMap<Pubkey, [u8; 32]>,
}

impl AccountsDb {
    pub fn get(&self, pubkey: &Pubkey) -> Option<AccountSharedData> {
        self.inner.read().unwrap().map.get(pubkey).cloned()
    }

    /// Zero-lamport accounts are deleted, as on Solana.
    pub fn store(&self, pubkey: Pubkey, account: AccountSharedData) {
        let mut db = self.inner.write().unwrap();
        db.hashes.remove(&pubkey);
        if account.lamports() == 0 {
            db.map.remove(&pubkey);
        } else {
            db.map.insert(pubkey, account);
        }
    }

    pub fn with_all<R>(&self, f: impl FnOnce(&BTreeMap<Pubkey, AccountSharedData>) -> R) -> R {
        f(&self.inner.read().unwrap().map)
    }

    /// The state root's leaves in tree order, the same as `state_root::state_leaves` over
    /// every account, hashing only the accounts stored since the last call.
    pub fn state_leaves(&self) -> Vec<(Pubkey, [u8; 32])> {
        let mut db = self.inner.write().unwrap();
        let Accounts { map, hashes } = &mut *db;
        map.iter()
            .filter(|(_, a)| a.lamports() > 0)
            .map(|(k, a)| (*k, *hashes.entry(*k).or_insert_with(|| state_root::account_hash(k, a))))
            .collect()
    }
}

impl AccountStore for AccountsDb {
    fn get(&self, pubkey: &Pubkey) -> Option<AccountSharedData> {
        AccountsDb::get(self, pubkey)
    }
    fn store(&self, pubkey: Pubkey, account: AccountSharedData) {
        AccountsDb::store(self, pubkey, account)
    }
}

impl InvokeContextCallback for AccountsDb {}

impl TransactionProcessingCallback for AccountsDb {
    fn get_account_shared_data(&self, pubkey: &Pubkey) -> Option<(AccountSharedData, Slot)> {
        self.get(pubkey).map(|account| (account, 0))
    }

    fn add_builtin_account(&self, name: &str, program_id: &Pubkey) {
        self.store(
            *program_id,
            AccountSharedData::from(Account {
                lamports: 1,
                data: name.as_bytes().to_vec(),
                owner: solana_sdk_ids::native_loader::id(),
                executable: true,
                rent_epoch: 0,
            }),
        );
    }
}

/// A copy-on-write view of `base` for simulation: reads fall through to it, writes
/// stay in the overlay. Costs O(accounts touched), not a copy of every account.
/// `base` must not change while the overlay is in use (the node holds the chain's
/// read lock for the whole simulation).
pub struct OverlayAccounts<'a> {
    base: &'a AccountsDb,
    /// `None`: deleted in the overlay.
    changes: RwLock<HashMap<Pubkey, Option<AccountSharedData>>>,
}

impl<'a> OverlayAccounts<'a> {
    pub fn new(base: &'a AccountsDb) -> Self {
        Self { base, changes: RwLock::default() }
    }
}

impl AccountStore for OverlayAccounts<'_> {
    fn get(&self, pubkey: &Pubkey) -> Option<AccountSharedData> {
        match self.changes.read().unwrap().get(pubkey) {
            Some(change) => change.clone(),
            None => self.base.get(pubkey),
        }
    }
    fn store(&self, pubkey: Pubkey, account: AccountSharedData) {
        let value = (account.lamports() > 0).then_some(account);
        self.changes.write().unwrap().insert(pubkey, value);
    }
}

impl InvokeContextCallback for OverlayAccounts<'_> {}

impl TransactionProcessingCallback for OverlayAccounts<'_> {
    fn get_account_shared_data(&self, pubkey: &Pubkey) -> Option<(AccountSharedData, Slot)> {
        self.get(pubkey).map(|account| (account, 0))
    }
}

#[cfg(test)]
mod tests {
    use {super::*, solana_account::WritableAccount};

    #[test]
    fn overlay_reads_through_and_keeps_writes_to_itself() {
        let base = AccountsDb::default();
        let (a, b) = (Pubkey::new_unique(), Pubkey::new_unique());
        base.store(a, AccountSharedData::new(10, 0, &Pubkey::default()));
        base.store(b, AccountSharedData::new(20, 0, &Pubkey::default()));

        let overlay = OverlayAccounts::new(&base);
        assert_eq!(AccountStore::get(&overlay, &a).unwrap().lamports(), 10);
        let mut more = AccountStore::get(&overlay, &a).unwrap();
        more.set_lamports(11);
        AccountStore::store(&overlay, a, more);
        AccountStore::store(&overlay, b, AccountSharedData::new(0, 0, &Pubkey::default())); // deleted
        assert_eq!(AccountStore::get(&overlay, &a).unwrap().lamports(), 11);
        assert!(AccountStore::get(&overlay, &b).is_none());
        // The base is untouched.
        assert_eq!(base.get(&a).unwrap().lamports(), 10);
        assert_eq!(base.get(&b).unwrap().lamports(), 20);
    }

    /// The cached leaves always equal a full rehash, through writes, rewrites and deletes.
    #[test]
    fn cached_leaves_match_a_full_rehash() {
        let db = AccountsDb::default();
        let keys: Vec<Pubkey> = (0..6).map(|_| Pubkey::new_unique()).collect();
        let full = |db: &AccountsDb| db.with_all(state_root::state_leaves);
        for (i, k) in keys.iter().enumerate() {
            db.store(*k, AccountSharedData::new(1 + i as u64, i, &Pubkey::default()));
        }
        assert_eq!(db.state_leaves(), full(&db));
        let mut changed = db.get(&keys[2]).unwrap();
        changed.data_as_mut_slice()[0] = 7;
        db.store(keys[2], changed);
        db.store(keys[4], AccountSharedData::new(0, 0, &Pubkey::default())); // deleted
        db.store(Pubkey::new_unique(), AccountSharedData::new(9, 3, &Pubkey::default()));
        let leaves = db.state_leaves();
        assert_eq!(leaves, full(&db));
        assert_eq!(leaves.len(), 6);
        assert_eq!(db.state_leaves(), leaves); // a second call, all cached
    }
}
