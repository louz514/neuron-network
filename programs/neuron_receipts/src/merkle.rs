//! Merkle and hash-chain math shared by the program and (mirrored) by the TS SDK.
//!
//! Tree shape: binary, sha256, levels built left to right. An odd node at the
//! end of a level is promoted unchanged (not duplicated), so proofs depend on
//! `leaf_count` and every leaf has exactly one valid proof.

use solana_sha256_hasher::hashv;

use crate::constants::{CHAIN_DOMAIN, GENESIS_DOMAIN, MAX_PROOF_LEN, NODE_PREFIX};

/// Starting chain value for a log. Binding it to the log address, owner, agent and
/// creation slot means a closed-and-recreated log starts a visibly different history.
pub fn genesis_chain(log: &[u8; 32], owner: &[u8; 32], agent_id: &[u8; 32], slot: u64) -> [u8; 32] {
    hashv(&[GENESIS_DOMAIN, log, owner, agent_id, &slot.to_le_bytes()]).to_bytes()
}

pub fn hash_node(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    hashv(&[&[NODE_PREFIX], left, right]).to_bytes()
}

/// Check that `leaf` sits at `index` in a tree of `leaf_count` leaves with `root`.
pub fn verify_proof(
    leaf: &[u8; 32],
    index: u32,
    leaf_count: u32,
    proof: &[[u8; 32]],
    root: &[u8; 32],
) -> bool {
    if leaf_count == 0 || index >= leaf_count || proof.len() > MAX_PROOF_LEN {
        return false;
    }
    let mut node = *leaf;
    let mut index = index;
    let mut count = leaf_count;
    let mut used = 0usize;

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
        // else: last node of an odd level, promoted without a sibling.
        index /= 2;
        count = count.div_ceil(2);
    }
    used == proof.len() && &node == root
}

/// Fold one batch into the log's running hash chain.
pub fn next_chain(
    prev: &[u8; 32],
    batch_index: u64,
    root: &[u8; 32],
    leaf_count: u32,
    first_at: i64,
    last_at: i64,
    data_hash: &[u8; 32],
) -> [u8; 32] {
    hashv(&[
        CHAIN_DOMAIN,
        prev,
        &batch_index.to_le_bytes(),
        root,
        &leaf_count.to_le_bytes(),
        &first_at.to_le_bytes(),
        &last_at.to_le_bytes(),
        data_hash,
    ])
    .to_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::constants::LEAF_PREFIX;

    fn leaf(i: u32) -> [u8; 32] {
        hashv(&[&[LEAF_PREFIX], format!("receipt-{i}").as_bytes()]).to_bytes()
    }

    fn levels(leaves: &[[u8; 32]]) -> Vec<Vec<[u8; 32]>> {
        let mut levels = vec![leaves.to_vec()];
        while levels.last().unwrap().len() > 1 {
            let prev = levels.last().unwrap();
            let next = prev
                .chunks(2)
                .map(|pair| if pair.len() == 2 { hash_node(&pair[0], &pair[1]) } else { pair[0] })
                .collect();
            levels.push(next);
        }
        levels
    }

    fn proof(levels: &[Vec<[u8; 32]>], mut index: usize) -> Vec<[u8; 32]> {
        let mut out = vec![];
        for level in &levels[..levels.len() - 1] {
            let sibling = index ^ 1;
            if sibling < level.len() {
                out.push(level[sibling]);
            }
            index /= 2;
        }
        out
    }

    #[test]
    fn every_leaf_verifies_for_many_tree_sizes() {
        for n in 1..=33u32 {
            let leaves: Vec<_> = (0..n).map(leaf).collect();
            let lv = levels(&leaves);
            let root = lv.last().unwrap()[0];
            for i in 0..n {
                let p = proof(&lv, i as usize);
                assert!(verify_proof(&leaves[i as usize], i, n, &p, &root), "n={n} i={i}");
            }
        }
    }

    #[test]
    fn rejects_tampering() {
        let leaves: Vec<_> = (0..7).map(leaf).collect();
        let lv = levels(&leaves);
        let root = lv.last().unwrap()[0];
        let p = proof(&lv, 3);

        assert!(!verify_proof(&leaf(99), 3, 7, &p, &root), "wrong leaf");
        assert!(!verify_proof(&leaves[3], 2, 7, &p, &root), "wrong index");
        // Interior leaves have the same path whatever the count, so the count only
        // matters at the right edge. (On chain, leaf_count comes from the stored
        // batch, never from the caller.) The promoted last leaf must not verify
        // against a larger count.
        let last = proof(&lv, 6);
        assert!(verify_proof(&leaves[6], 6, 7, &last, &root), "promoted leaf");
        assert!(!verify_proof(&leaves[6], 6, 8, &last, &root), "wrong count");
        assert!(!verify_proof(&leaves[3], 3, 7, &p[..p.len() - 1], &root), "short proof");
        let mut long = p.clone();
        long.push([0; 32]);
        assert!(!verify_proof(&leaves[3], 3, 7, &long, &root), "long proof");
        assert!(!verify_proof(&leaves[3], 7, 7, &p, &root), "index out of range");
        assert!(!verify_proof(&leaves[3], 0, 0, &[], &root), "empty tree");
    }

    #[test]
    fn single_leaf_root_is_the_leaf() {
        let l = leaf(0);
        assert!(verify_proof(&l, 0, 1, &[], &l));
    }

    #[test]
    fn genesis_differs_per_log_and_creation() {
        let base = genesis_chain(&[1; 32], &[2; 32], &[3; 32], 10);
        assert_ne!(base, genesis_chain(&[9; 32], &[2; 32], &[3; 32], 10));
        assert_ne!(base, genesis_chain(&[1; 32], &[9; 32], &[3; 32], 10));
        assert_ne!(base, genesis_chain(&[1; 32], &[2; 32], &[9; 32], 10));
        assert_ne!(base, genesis_chain(&[1; 32], &[2; 32], &[3; 32], 11), "re-created log");
    }

    #[test]
    fn chain_depends_on_every_field() {
        let base = next_chain(&[0; 32], 0, &[1; 32], 3, 10, 20, &[2; 32]);
        assert_ne!(base, next_chain(&[9; 32], 0, &[1; 32], 3, 10, 20, &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 1, &[1; 32], 3, 10, 20, &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 0, &[7; 32], 3, 10, 20, &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 0, &[1; 32], 4, 10, 20, &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 0, &[1; 32], 3, 11, 20, &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 0, &[1; 32], 3, 10, 21, &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 0, &[1; 32], 3, 10, 20, &[3; 32]));
    }
}
