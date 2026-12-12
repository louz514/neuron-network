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

    /// Invalidate the valid recent checkpoint with this slot and every recent one after
    /// it: each of those was built on it. False if no valid checkpoint has that slot.
    /// A rewind leaves its invalidated checkpoints in the list and the same slots are
    /// posted again, so a slot can be there twice: the valid one is the one meant.
    pub fn invalidate_from(&mut self, slot: u64) -> bool {
        let posted = |c: &Checkpoint| c.posted_at != 0;
        if !self.recent.iter().any(|c| posted(c) && !c.invalidated && c.slot == slot) {
            return false;
        }
        for c in self.recent.iter_mut().filter(|c| posted(c) && c.slot >= slot) {
            c.invalidated = true;
        }
        true
    }

    /// Whether this is the same checkpoint as a recent one, and every such copy has been
    /// invalidated. A rewind followed by the same block posted again leaves an
    /// invalidated copy next to a valid one, which is why one valid copy is enough.
    pub fn only_invalidated(&self, slot: u64, blockhash: &[u8; 32], state_root: &[u8; 32]) -> bool {
        let mut copies = self
            .recent
            .iter()
            .filter(|c| c.posted_at != 0 && c.slot == slot && &c.blockhash == blockhash && &c.state_root == state_root)
            .peekable();
        copies.peek().is_some() && copies.all(|c| c.invalidated)
    }

    /// Whether the latest checkpoint has been invalidated. Nothing is posted on top of
    /// it until the admin rewinds.
    pub fn latest_invalidated(&self) -> bool {
        self.only_invalidated(self.latest_slot, &self.latest_blockhash, &self.latest_state_root)
    }

    /// Make this checkpoint the latest one and fold the rewind into the hash chain.
    pub fn rewind_latest(&mut self, slot: u64, blockhash: [u8; 32], state_root: [u8; 32]) {
        self.latest_slot = slot;
        self.latest_blockhash = blockhash;
        self.latest_state_root = state_root;
        self.chain = rewind_chain(&self.chain, slot, &blockhash, &state_root);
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

    /// A rollup whose recent list holds these (slot, tag, invalidated) checkpoints. The
    /// tag fills the blockhash and the state root.
    fn rollup_with(recent: &[(u64, u8, bool)]) -> RollupState {
        let mut s = RollupState {
            admin: Pubkey::default(),
            sequencer: Pubkey::default(),
            chain_id: 1,
            genesis_blockhash: [0xaa; 32],
            latest_slot: 0,
            latest_blockhash: [0xaa; 32],
            latest_state_root: [0xbb; 32],
            checkpoint_count: recent.len() as u64,
            chain: [0; 32],
            last_posted_at: 0,
            paused: false,
            recent: Default::default(),
            bump: 255,
            challenge_period: 0,
            pending_admin: Pubkey::default(),
        };
        for (i, &(slot, tag, invalidated)) in recent.iter().enumerate() {
            s.recent[i] = Checkpoint { slot, blockhash: [tag; 32], state_root: [tag; 32], posted_at: 1, invalidated };
        }
        if let Some(&(slot, tag, _)) = recent.last() {
            (s.latest_slot, s.latest_blockhash, s.latest_state_root) = (slot, [tag; 32], [tag; 32]);
        }
        s
    }

    fn valid_slots(s: &RollupState) -> Vec<(u64, u8)> {
        let valid = s.recent.iter().filter(|c| c.posted_at != 0 && !c.invalidated);
        valid.map(|c| (c.slot, c.blockhash[0])).collect()
    }

    #[test]
    fn invalidating_a_slot_takes_the_later_ones_and_the_valid_copy() {
        // After a rewind to slot 2, slot 3 was posted again: its old copy is still there.
        let mut s = rollup_with(&[(1, 1, false), (2, 2, false), (3, 3, true), (3, 4, false), (4, 5, false)]);
        assert!(s.invalidate_from(3));
        assert_eq!(valid_slots(&s), [(1, 1), (2, 2)], "the valid copy of slot 3, and slot 4 built on it");
        assert!(!s.invalidate_from(3), "nothing valid is left at that slot, and it says so");
        assert!(!s.invalidate_from(9), "never posted");
        assert!(!s.invalidate_from(0), "an empty place in the list isn't a checkpoint");
        assert!(s.invalidate_from(1));
        assert_eq!(valid_slots(&s), []);
    }

    #[test]
    fn the_latest_checkpoint_is_invalidated_when_every_copy_of_it_is() {
        assert!(!rollup_with(&[]).latest_invalidated(), "genesis isn't in the list");

        // Slot 3 was invalidated by a rewind and then posted again, unchanged.
        let mut s = rollup_with(&[(1, 1, false), (2, 2, false), (3, 3, true), (3, 3, false)]);
        assert!(!s.latest_invalidated(), "the copy posted again is valid");
        assert!(s.invalidate_from(3));
        assert!(s.latest_invalidated());

        // The same slot with another blockhash is another checkpoint.
        assert!(!s.only_invalidated(3, &[7; 32], &[3; 32]));
        assert!(!s.only_invalidated(3, &[3; 32], &[7; 32]));

        // A rewind moves the latest checkpoint off it and is folded into the chain.
        let before = s.chain;
        s.rewind_latest(2, [2; 32], [2; 32]);
        assert!(!s.latest_invalidated());
        assert_eq!((s.latest_slot, s.latest_blockhash, s.latest_state_root), (2, [2; 32], [2; 32]));
        assert_eq!(s.chain, rewind_chain(&before, 2, &[2; 32], &[2; 32]));

        // So does a rewind to a checkpoint the list never held.
        s.rewind_latest(1, [9; 32], [9; 32]);
        assert!(!s.latest_invalidated());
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
