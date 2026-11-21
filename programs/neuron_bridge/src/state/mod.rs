use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

use crate::constants::{ACCOUNT_DOMAIN, DEPOSIT_DOMAIN, MAX_PROOF_LEN, NODE_PREFIX, WITHDRAWAL_DOMAIN};

// ======================= Solana side =======================

/// One per rollup, on Solana. FIELD ORDER IS AN INTERFACE: the node's relayer reads
/// `deposit_count` at a fixed offset (admin 8..40, pending_admin 40..72, chain_id
/// 72..80, rollup 80..112, paused 112, deposit_count 113..121, deposit_chain
/// 121..153, withdrawal_count 153..161, bump 161). Only ever append fields.
#[account]
#[derive(InitSpace)]
pub struct Bridge {
    pub admin: Pubkey,
    /// Proposed new admin (two-step handover); default = none.
    pub pending_admin: Pubkey,
    pub chain_id: u64,
    /// neuron_settlement's RollupState for `chain_id`: the only state roots
    /// withdrawals can be proven against.
    pub rollup: Pubkey,
    /// Stops deposits and withdrawals.
    pub paused: bool,
    pub deposit_count: u64,
    /// Hash chain over every deposit (`next_deposit_chain`); the rollup keeps the same one.
    pub deposit_chain: [u8; 32],
    /// Withdrawals paid out.
    pub withdrawal_count: u64,
    pub bump: u8,
}

/// A Solana mint the bridge accepts, and its vault.
#[account]
#[derive(InitSpace)]
pub struct Asset {
    pub bridge: Pubkey,
    pub mint: Pubkey,
    /// Token account (authority: the bridge PDA) holding every deposit of this mint.
    pub vault: Pubkey,
    pub decimals: u8,
    /// A deposit may not take the amount outstanding (deposited − withdrawn) past
    /// this (raw units).
    pub deposit_cap: u64,
    /// Lifetime totals, raw units.
    pub deposited: u64,
    pub withdrawn: u64,
    pub bump: u8,
    pub vault_bump: u8,
}

/// What the relayer copies to the rollup. FIELD ORDER IS AN INTERFACE (the node
/// parses it): index 8..16, depositor 16..48, recipient 48..80, mint 80..112,
/// amount 112..120, decimals 120, chain 121..153, slot 153..161, bump 161.
#[account]
#[derive(InitSpace)]
pub struct Deposit {
    pub index: u64,
    pub depositor: Pubkey,
    /// Owner of the wrapped tokens on the rollup.
    pub recipient: Pubkey,
    /// The Solana mint deposited.
    pub mint: Pubkey,
    pub amount: u64,
    pub decimals: u8,
    /// The bridge's deposit chain after this deposit.
    pub chain: [u8; 32],
    /// Solana slot of the deposit.
    pub slot: u64,
    pub bump: u8,
}

/// A paid withdrawal. Its address is derived from the withdrawal's hash, so the
/// same withdrawal can only ever be paid once.
#[account]
#[derive(InitSpace)]
pub struct Claim {
    pub index: u64,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    /// The settled rollup slot whose state root proved it.
    pub checkpoint_slot: u64,
    pub claimed_at: i64,
    pub bump: u8,
}

// ======================= rollup side =======================

/// The rollup's half of the bridge. FIELD ORDER IS AN INTERFACE (the node reads it):
/// admin 8..40, relayer 40..72, chain_id 72..80, next_deposit 80..88,
/// deposit_chain 88..120, withdrawal_count 120..128, bump 128.
#[account]
#[derive(InitSpace)]
pub struct RollupBridge {
    pub admin: Pubkey,
    /// The only key that may relay deposits (the node's relayer).
    pub relayer: Pubkey,
    pub chain_id: u64,
    /// Index of the next Solana deposit to relay.
    pub next_deposit: u64,
    /// Same chain as `Bridge::deposit_chain` after `next_deposit` deposits.
    pub deposit_chain: [u8; 32],
    pub withdrawal_count: u64,
    pub bump: u8,
}

/// A withdrawal, written on the rollup and never changed or closed: Solana pays it
/// out against any settled state root that contains it.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Withdrawal {
    pub index: u64,
    /// Who burned the wrapped tokens on the rollup.
    pub sender: Pubkey,
    /// Owner of the token account paid on Solana.
    pub recipient: Pubkey,
    /// The Solana mint paid out.
    pub mint: Pubkey,
    pub amount: u64,
    /// Rollup slot of the withdrawal.
    pub slot: u64,
    pub bump: u8,
}

// ======================= hashing =======================

/// Fold one deposit into the chain. Both sides compute it, so the rollup state
/// commits to exactly which Solana deposits it minted.
#[allow(clippy::too_many_arguments)]
pub fn next_deposit_chain(
    prev: &[u8; 32],
    index: u64,
    depositor: &Pubkey,
    recipient: &Pubkey,
    mint: &Pubkey,
    amount: u64,
    decimals: u8,
) -> [u8; 32] {
    hashv(&[
        DEPOSIT_DOMAIN,
        prev,
        &index.to_le_bytes(),
        depositor.as_ref(),
        recipient.as_ref(),
        mint.as_ref(),
        &amount.to_le_bytes(),
        &[decimals],
    ])
    .to_bytes()
}

/// A withdrawal's identity: what the claim marker is derived from.
pub fn withdrawal_hash(chain_id: u64, w: &Withdrawal) -> [u8; 32] {
    hashv(&[
        WITHDRAWAL_DOMAIN,
        &chain_id.to_le_bytes(),
        &w.index.to_le_bytes(),
        w.sender.as_ref(),
        w.recipient.as_ref(),
        w.mint.as_ref(),
        &w.amount.to_le_bytes(),
        &w.slot.to_le_bytes(),
    ])
    .to_bytes()
}

/// One account's leaf in the rollup's state root. Mirrors `account_hash` in
/// rollup/sequencer/src/state_root.rs byte for byte.
pub fn account_leaf(pubkey: &Pubkey, lamports: u64, owner: &Pubkey, executable: bool, data: &[u8]) -> [u8; 32] {
    hashv(&[
        ACCOUNT_DOMAIN,
        pubkey.as_ref(),
        &lamports.to_le_bytes(),
        owner.as_ref(),
        &[executable as u8],
        &(data.len() as u64).to_le_bytes(),
        data,
    ])
    .to_bytes()
}

pub fn hash_node(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    hashv(&[&[NODE_PREFIX], left, right]).to_bytes()
}

/// Check that `leaf` sits at `index` in a tree of `leaf_count` leaves with `root`.
/// The tree is the rollup's state root: sha256, 0x01-prefixed nodes, an odd last
/// node promoted unchanged, so every leaf has exactly one valid proof.
pub fn verify_proof(leaf: &[u8; 32], index: u32, leaf_count: u32, proof: &[[u8; 32]], root: &[u8; 32]) -> bool {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn leaf(i: u8) -> [u8; 32] {
        hashv(&[b"leaf", &[i]]).to_bytes()
    }

    /// Levels as the rollup builds them (rollup/sequencer/src/state_root.rs).
    fn levels(leaves: &[[u8; 32]]) -> Vec<Vec<[u8; 32]>> {
        let mut out = vec![leaves.to_vec()];
        while out.last().unwrap().len() > 1 {
            let next = out
                .last()
                .unwrap()
                .chunks(2)
                .map(|p| if p.len() == 2 { hash_node(&p[0], &p[1]) } else { p[0] })
                .collect();
            out.push(next);
        }
        out
    }

    fn proof(levels: &[Vec<[u8; 32]>], mut index: usize) -> Vec<[u8; 32]> {
        let mut p = Vec::new();
        for level in &levels[..levels.len() - 1] {
            let sibling = index ^ 1;
            if sibling < level.len() {
                p.push(level[sibling]);
            }
            index /= 2;
        }
        p
    }

    #[test]
    fn every_leaf_of_every_tree_size_verifies() {
        for n in 1..=17u32 {
            let leaves: Vec<_> = (0..n as u8).map(leaf).collect();
            let lv = levels(&leaves);
            let root = lv.last().unwrap()[0];
            for i in 0..n {
                let p = proof(&lv, i as usize);
                assert!(verify_proof(&leaves[i as usize], i, n, &p, &root), "n={n} i={i}");
            }
        }
    }

    #[test]
    fn wrong_leaf_index_count_or_proof_fails() {
        let leaves: Vec<_> = (0..7).map(leaf).collect();
        let lv = levels(&leaves);
        let root = lv.last().unwrap()[0];
        let p = proof(&lv, 3);
        assert!(verify_proof(&leaves[3], 3, 7, &p, &root));
        assert!(!verify_proof(&leaf(99), 3, 7, &p, &root), "wrong leaf");
        assert!(!verify_proof(&leaves[3], 2, 7, &p, &root), "wrong index");
        // The count shapes the path only at the right edge: the promoted last leaf.
        let last = proof(&lv, 6);
        assert!(verify_proof(&leaves[6], 6, 7, &last, &root), "promoted leaf");
        assert!(!verify_proof(&leaves[6], 6, 8, &last, &root), "wrong count");
        assert!(!verify_proof(&leaves[3], 3, 7, &p[..p.len() - 1], &root), "short proof");
        let mut extra = p.clone();
        extra.push([0; 32]);
        assert!(!verify_proof(&leaves[3], 3, 7, &extra, &root), "long proof");
        assert!(!verify_proof(&leaves[3], 7, 7, &p, &root), "index past the end");
        assert!(!verify_proof(&leaves[0], 0, 0, &[], &root), "empty tree");
    }

    /// The same vector is asserted in rollup/sequencer/src/state_root.rs, so the
    /// rollup's leaf and this program's leaf can't drift apart.
    #[test]
    fn account_leaf_matches_the_rollup() {
        let pubkey = Pubkey::new_from_array([7; 32]);
        let owner = Pubkey::new_from_array([9; 32]);
        let leaf = account_leaf(&pubkey, 1_234_567, &owner, false, &[1, 2, 3, 4, 5]);
        assert_eq!(
            hex(&leaf),
            "f6de829df7285cbdc9ed709a874ea4114a15a6a9aa45212b81167f65748c7811",
            "update both copies of this vector if the leaf format changes on purpose"
        );
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn hashes_depend_on_every_field() {
        let (a, b, c) = (Pubkey::new_from_array([1; 32]), Pubkey::new_from_array([2; 32]), Pubkey::new_from_array([3; 32]));
        let base = next_deposit_chain(&[0; 32], 0, &a, &b, &c, 5, 6);
        assert_ne!(base, next_deposit_chain(&[1; 32], 0, &a, &b, &c, 5, 6));
        assert_ne!(base, next_deposit_chain(&[0; 32], 1, &a, &b, &c, 5, 6));
        assert_ne!(base, next_deposit_chain(&[0; 32], 0, &b, &a, &c, 5, 6));
        assert_ne!(base, next_deposit_chain(&[0; 32], 0, &a, &b, &a, 5, 6));
        assert_ne!(base, next_deposit_chain(&[0; 32], 0, &a, &b, &c, 4, 6));
        assert_ne!(base, next_deposit_chain(&[0; 32], 0, &a, &b, &c, 5, 9));

        let w = Withdrawal { index: 1, sender: a, recipient: b, mint: c, amount: 10, slot: 99, bump: 255 };
        let h = withdrawal_hash(7, &w);
        assert_ne!(h, withdrawal_hash(8, &w));
        assert_ne!(h, withdrawal_hash(7, &Withdrawal { index: 2, ..w }));
        assert_ne!(h, withdrawal_hash(7, &Withdrawal { sender: c, ..w }));
        assert_ne!(h, withdrawal_hash(7, &Withdrawal { recipient: c, ..w }));
        assert_ne!(h, withdrawal_hash(7, &Withdrawal { mint: a, ..w }));
        assert_ne!(h, withdrawal_hash(7, &Withdrawal { amount: 11, ..w }));
        assert_ne!(h, withdrawal_hash(7, &Withdrawal { slot: 100, ..w }));
        assert_eq!(h, withdrawal_hash(7, &Withdrawal { bump: 1, ..w }), "the bump is not part of its identity");
    }

    #[test]
    fn layouts_match_the_documented_offsets() {
        let mut bytes = Vec::new();
        Bridge {
            admin: Pubkey::new_from_array([1; 32]),
            pending_admin: Pubkey::new_from_array([2; 32]),
            chain_id: 3,
            rollup: Pubkey::new_from_array([4; 32]),
            paused: true,
            deposit_count: 5,
            deposit_chain: [6; 32],
            withdrawal_count: 7,
            bump: 8,
        }
        .try_serialize(&mut bytes)
        .unwrap();
        assert_eq!(bytes.len(), 8 + Bridge::INIT_SPACE);
        assert_eq!(&bytes[8..40], &[1; 32]);
        assert_eq!(&bytes[40..72], &[2; 32]);
        assert_eq!(&bytes[72..80], &3u64.to_le_bytes());
        assert_eq!(&bytes[80..112], &[4; 32]);
        assert_eq!(bytes[112], 1);
        assert_eq!(&bytes[113..121], &5u64.to_le_bytes());
        assert_eq!(&bytes[121..153], &[6; 32]);
        assert_eq!(&bytes[153..161], &7u64.to_le_bytes());
        assert_eq!(bytes[161], 8);

        let mut bytes = Vec::new();
        Deposit {
            index: 1,
            depositor: Pubkey::new_from_array([2; 32]),
            recipient: Pubkey::new_from_array([3; 32]),
            mint: Pubkey::new_from_array([4; 32]),
            amount: 5,
            decimals: 6,
            chain: [7; 32],
            slot: 8,
            bump: 9,
        }
        .try_serialize(&mut bytes)
        .unwrap();
        assert_eq!(bytes.len(), 8 + Deposit::INIT_SPACE);
        assert_eq!(&bytes[8..16], &1u64.to_le_bytes());
        assert_eq!(&bytes[16..48], &[2; 32]);
        assert_eq!(&bytes[48..80], &[3; 32]);
        assert_eq!(&bytes[80..112], &[4; 32]);
        assert_eq!(&bytes[112..120], &5u64.to_le_bytes());
        assert_eq!(bytes[120], 6);
        assert_eq!(&bytes[121..153], &[7; 32]);
        assert_eq!(&bytes[153..161], &8u64.to_le_bytes());
        assert_eq!(bytes[161], 9);

        let mut bytes = Vec::new();
        RollupBridge {
            admin: Pubkey::new_from_array([1; 32]),
            relayer: Pubkey::new_from_array([2; 32]),
            chain_id: 3,
            next_deposit: 4,
            deposit_chain: [5; 32],
            withdrawal_count: 6,
            bump: 7,
        }
        .try_serialize(&mut bytes)
        .unwrap();
        assert_eq!(bytes.len(), 8 + RollupBridge::INIT_SPACE);
        assert_eq!(&bytes[8..40], &[1; 32]);
        assert_eq!(&bytes[40..72], &[2; 32]);
        assert_eq!(&bytes[72..80], &3u64.to_le_bytes());
        assert_eq!(&bytes[80..88], &4u64.to_le_bytes());
        assert_eq!(&bytes[88..120], &[5; 32]);
        assert_eq!(&bytes[120..128], &6u64.to_le_bytes());
        assert_eq!(bytes[128], 7);

        // A withdrawal record is exactly what Solana rebuilds to hash it.
        let mut bytes = Vec::new();
        let w = Withdrawal { index: 1, sender: Pubkey::default(), recipient: Pubkey::default(), mint: Pubkey::default(), amount: 2, slot: 3, bump: 4 };
        w.try_serialize(&mut bytes).unwrap();
        assert_eq!(bytes.len(), 8 + Withdrawal::INIT_SPACE);
        assert_eq!(bytes.len(), 129);
    }
}
