use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

use crate::constants::{CHAIN_DOMAIN, RECENT_CHECKPOINTS, REWIND_DOMAIN};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, InitSpace, PartialEq, Eq)]
pub struct Checkpoint {
    pub slot: u64,
    pub blockhash: [u8; 32],
    pub state_root: [u8; 32],
    pub posted_at: i64,
    /// Set by the admin (invalidate or rewind): no longer verifiable.
    pub invalidated: bool,
}

/// One per rollup. FIELD ORDER IS AN INTERFACE: the sequencer node reads raw byte
/// offsets (admin 8..40, sequencer 40..72, chain_id 72..80, genesis_blockhash 80..112,
/// latest_slot 112..120, latest_blockhash 120..152, latest_state_root 152..184,
/// checkpoint_count 184..192, chain 192..224, last_posted_at 224..232, paused 232).
/// Only ever append new fields after `bump`.
#[account]
#[derive(InitSpace)]
pub struct RollupState {
    pub admin: Pubkey,
    /// The only key allowed to post checkpoints.
    pub sequencer: Pubkey,
    pub chain_id: u64,
    pub genesis_blockhash: [u8; 32],
    pub latest_slot: u64,
    pub latest_blockhash: [u8; 32],
    pub latest_state_root: [u8; 32],
    pub checkpoint_count: u64,
    /// Hash chain over every checkpoint (and rewind) ever recorded.
    pub chain: [u8; 32],
    pub last_posted_at: i64,
    pub paused: bool,
    /// Ring buffer, slot = checkpoint index % RECENT_CHECKPOINTS. Literal length so
    /// the IDL can describe it; the assertion below keeps it in sync.
    pub recent: [Checkpoint; 8],
    pub bump: u8,
    // ---- appended fields ----
    /// Seconds a checkpoint must age before `verify_state_root` accepts it.
    pub challenge_period: i64,
    /// Proposed new admin (two-step handover); default = none.
    pub pending_admin: Pubkey,
}

const _: () = assert!(RECENT_CHECKPOINTS == 8);

/// Fold one checkpoint into the chain.
pub fn next_chain(prev: &[u8; 32], slot: u64, blockhash: &[u8; 32], state_root: &[u8; 32]) -> [u8; 32] {
    hashv(&[CHAIN_DOMAIN, prev, &slot.to_le_bytes(), blockhash, state_root]).to_bytes()
}

/// Fold a rewind (back to `slot`) into the chain, so the history records it.
pub fn rewind_chain(prev: &[u8; 32], slot: u64, blockhash: &[u8; 32], state_root: &[u8; 32]) -> [u8; 32] {
    hashv(&[REWIND_DOMAIN, prev, &slot.to_le_bytes(), blockhash, state_root]).to_bytes()
}

impl RollupState {
    /// A posted, not-invalidated recent checkpoint with this slot and root.
    pub fn recent_checkpoint(&self, slot: u64, state_root: &[u8; 32]) -> Option<&Checkpoint> {
        self.recent
            .iter()
            .find(|c| c.posted_at != 0 && !c.invalidated && c.slot == slot && &c.state_root == state_root)
    }

    pub fn recent_by_slot_mut(&mut self, slot: u64) -> Option<&mut Checkpoint> {
        self.recent.iter_mut().find(|c| c.posted_at != 0 && c.slot == slot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chain_depends_on_every_field() {
        let base = next_chain(&[0; 32], 5, &[1; 32], &[2; 32]);
        assert_ne!(base, next_chain(&[9; 32], 5, &[1; 32], &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 6, &[1; 32], &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 5, &[3; 32], &[2; 32]));
        assert_ne!(base, next_chain(&[0; 32], 5, &[1; 32], &[4; 32]));
        assert_ne!(base, rewind_chain(&[0; 32], 5, &[1; 32], &[2; 32]), "rewinds are distinguishable");
    }

    #[test]
    fn layout_offsets_match_the_documented_interface() {
        // Anchor serializes fields in declaration order with no padding.
        let mut s = RollupState {
            admin: Pubkey::new_from_array([1; 32]),
            sequencer: Pubkey::new_from_array([2; 32]),
            chain_id: 3,
            genesis_blockhash: [4; 32],
            latest_slot: 5,
            latest_blockhash: [6; 32],
            latest_state_root: [7; 32],
            checkpoint_count: 8,
            chain: [9; 32],
            last_posted_at: 10,
            paused: true,
            recent: Default::default(),
            bump: 255,
            challenge_period: 0,
            pending_admin: Pubkey::default(),
        };
        s.recent[0].slot = 11;
        let mut bytes = vec![0u8; 8];
        s.serialize(&mut bytes).unwrap();
        assert_eq!(&bytes[8..40], &[1; 32]);
        assert_eq!(&bytes[40..72], &[2; 32]);
        assert_eq!(&bytes[72..80], &3u64.to_le_bytes());
        assert_eq!(&bytes[80..112], &[4; 32]);
        assert_eq!(&bytes[112..120], &5u64.to_le_bytes());
        assert_eq!(&bytes[120..152], &[6; 32]);
        assert_eq!(&bytes[152..184], &[7; 32]);
        assert_eq!(&bytes[184..192], &8u64.to_le_bytes());
        assert_eq!(&bytes[192..224], &[9; 32]);
        assert_eq!(&bytes[224..232], &10i64.to_le_bytes());
        assert_eq!(bytes[232], 1);
        assert_eq!(bytes.len(), 8 + RollupState::INIT_SPACE);
    }
}
