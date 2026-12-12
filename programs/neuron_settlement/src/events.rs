use anchor_lang::prelude::*;

#[event]
pub struct RollupInitialized {
    pub rollup: Pubkey,
    pub chain_id: u64,
    pub admin: Pubkey,
    pub sequencer: Pubkey,
    pub genesis_blockhash: [u8; 32],
    pub genesis_state_root: [u8; 32],
}

/// One per checkpoint. Replaying these from genesis must reproduce `RollupState::chain`.
#[event]
pub struct CheckpointPosted {
    pub rollup: Pubkey,
    pub index: u64,
    pub slot: u64,
    pub blockhash: [u8; 32],
    pub state_root: [u8; 32],
    pub prev_blockhash: [u8; 32],
    pub chain: [u8; 32],
    pub posted_at: i64,
}

#[event]
pub struct SequencerChanged {
    pub rollup: Pubkey,
    pub old_sequencer: Pubkey,
    pub new_sequencer: Pubkey,
}

#[event]
pub struct AdminChanged {
    pub rollup: Pubkey,
    pub old_admin: Pubkey,
    pub new_admin: Pubkey,
}

#[event]
pub struct PauseChanged {
    pub rollup: Pubkey,
    pub paused: bool,
}

#[event]
pub struct AdminProposed {
    pub rollup: Pubkey,
    pub proposed_admin: Pubkey,
}

#[event]
pub struct ChallengePeriodChanged {
    pub rollup: Pubkey,
    pub challenge_period: i64,
}

/// A recent checkpoint was marked unusable (e.g. a bad state root), and with it every
/// recent checkpoint after that slot.
#[event]
pub struct CheckpointInvalidated {
    pub rollup: Pubkey,
    pub slot: u64,
}

/// Settlement was rewound to a known-good checkpoint (`rewind` or `rewind_to`), and the
/// checkpoints that don't lead to it were invalidated. Replays fold this in with
/// `rewind_chain`.
#[event]
pub struct Rewound {
    pub rollup: Pubkey,
    pub to_slot: u64,
    pub blockhash: [u8; 32],
    pub state_root: [u8; 32],
    pub chain: [u8; 32],
}
