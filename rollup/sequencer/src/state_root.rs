//! Deterministic commitment to the whole rollup state, posted to Solana per block.
//! Same Merkle shape as neuron_receipts: sha256, 0x01-prefixed nodes, odd node promoted.

use {
    sha2::{Digest, Sha256},
    solana_account::{AccountSharedData, ReadableAccount},
    solana_pubkey::Pubkey,
    std::collections::BTreeMap,
};

const ACCOUNT_DOMAIN: &[u8] = b"neuron-account-v1";
const NODE_PREFIX: u8 = 0x01;

pub fn account_hash(pubkey: &Pubkey, account: &AccountSharedData) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(ACCOUNT_DOMAIN);
    h.update(pubkey.as_ref());
    h.update(account.lamports().to_le_bytes());
    h.update(account.owner().as_ref());
    h.update([account.executable() as u8]);
    h.update((account.data().len() as u64).to_le_bytes());
    h.update(account.data());
    h.finalize().into()
}

pub fn merkle_root(mut level: Vec<[u8; 32]>) -> [u8; 32] {
    if level.is_empty() {
        return [0; 32];
    }
    while level.len() > 1 {
        level = level
            .chunks(2)
            .map(|pair| match pair {
                [l, r] => hash_node(l, r),
                [only] => *only,
                _ => unreachable!(),
            })
            .collect();
    }
    level[0]
}

/// Root over every live account, in pubkey order.
pub fn state_root(accounts: &BTreeMap<Pubkey, AccountSharedData>) -> [u8; 32] {
    merkle_root(state_leaves(accounts).into_iter().map(|(_, leaf)| leaf).collect())
}

/// The state root's leaves, in tree order: every live account by pubkey, with its
/// `account_hash`. What account proofs are built from.
pub fn state_leaves(accounts: &BTreeMap<Pubkey, AccountSharedData>) -> Vec<(Pubkey, [u8; 32])> {
    accounts
        .iter()
        .filter(|(_, a)| a.lamports() > 0)
        .map(|(k, a)| (*k, account_hash(k, a)))
        .collect()
}

fn hash_node(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update([NODE_PREFIX]);
    h.update(left);
    h.update(right);
    h.finalize().into()
}

/// The sibling path from leaf `index` to the root of `merkle_root(leaves)`: one
/// hash per level that has a sibling (an odd last node is promoted, so it has
/// none). `verify_proof` (and `verify_proof` in programs/neuron_bridge) accept it.
pub fn merkle_proof(leaves: &[[u8; 32]], index: usize) -> Vec<[u8; 32]> {
    assert!(index < leaves.len(), "leaf {index} of {}", leaves.len());
    let mut level = leaves.to_vec();
    let mut index = index;
    let mut proof = Vec::new();
    while level.len() > 1 {
        let sibling = index ^ 1;
        if sibling < level.len() {
            proof.push(level[sibling]);
        }
        level = level
            .chunks(2)
            .map(|pair| match pair {
                [l, r] => hash_node(l, r),
                [only] => *only,
                _ => unreachable!(),
            })
            .collect();
        index /= 2;
    }
    proof
}

/// Check that `leaf` sits at `index` in a tree of `leaf_count` leaves with `root`.
/// Same algorithm as the bridge program's on-chain check.
pub fn verify_proof(leaf: &[u8; 32], index: u32, leaf_count: u32, proof: &[[u8; 32]], root: &[u8; 32]) -> bool {
    if leaf_count == 0 || index >= leaf_count || proof.len() > 32 {
        return false;
    }
    let (mut node, mut index, mut count, mut used) = (*leaf, index, leaf_count, 0usize);
    while count > 1 {
        if index % 2 == 1 {
            let Some(sibling) = proof.get(used) else { return false };
            node = hash_node(sibling, &node);
            used += 1;
        } else if index + 1 < count {
            let Some(sibling) = proof.get(used) else { return false };
            node = hash_node(&node, sibling);
            used += 1;
        }
        index /= 2;
        count = count.div_ceil(2);
    }
    used == proof.len() && &node == root
}

#[cfg(test)]
mod tests {
    use {super::*, solana_account::WritableAccount};

    #[test]
    fn root_changes_with_any_account_field() {
        let key = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let base = AccountSharedData::new(10, 4, &owner);
        let mut map = BTreeMap::from([(key, base.clone())]);
        let r0 = state_root(&map);

        let mut more = base.clone();
        more.set_lamports(11);
        map.insert(key, more);
        assert_ne!(state_root(&map), r0);

        let mut data = base.clone();
        data.data_as_mut_slice()[0] = 1;
        map.insert(key, data);
        assert_ne!(state_root(&map), r0);

        map.insert(key, base);
        assert_eq!(state_root(&map), r0);
    }

    #[test]
    fn empty_state_has_zero_root() {
        assert_eq!(state_root(&BTreeMap::new()), [0; 32]);
    }

    /// The same vector is asserted in programs/neuron_bridge (`account_leaf`), which
    /// proves withdrawals against this tree on Solana: the two must never drift.
    #[test]
    fn account_hash_matches_the_bridge_program() {
        let mut account = AccountSharedData::new(1_234_567, 5, &Pubkey::new_from_array([9; 32]));
        account.data_as_mut_slice().copy_from_slice(&[1, 2, 3, 4, 5]);
        let leaf = account_hash(&Pubkey::new_from_array([7; 32]), &account);
        assert_eq!(hex::encode(leaf), "f6de829df7285cbdc9ed709a874ea4114a15a6a9aa45212b81167f65748c7811");
    }

    #[test]
    fn every_account_has_a_proof_to_the_state_root() {
        for n in 1..=13usize {
            let map: BTreeMap<Pubkey, AccountSharedData> =
                (0..n).map(|i| (Pubkey::new_unique(), AccountSharedData::new(1 + i as u64, i, &Pubkey::default()))).collect();
            let root = state_root(&map);
            let leaves: Vec<[u8; 32]> = state_leaves(&map).into_iter().map(|(_, l)| l).collect();
            assert_eq!(merkle_root(leaves.clone()), root);
            for i in 0..n {
                let proof = merkle_proof(&leaves, i);
                assert!(verify_proof(&leaves[i], i as u32, n as u32, &proof, &root), "n={n} i={i}");
                assert!(!verify_proof(&leaves[i], i as u32, n as u32, &proof, &[1; 32]));
            }
        }
    }
}
