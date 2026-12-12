use anchor_lang::prelude::*;

use crate::{
    error::SettlementError,
    events::{
        AdminChanged, AdminProposed, ChallengePeriodChanged, CheckpointInvalidated, PauseChanged, Rewound,
        SequencerChanged,
    },
    state::RollupState,
};

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,

    #[account(mut, has_one = admin)]
    pub rollup: Account<'info, RollupState>,
}

/// Rotating the sequencer revokes the old key immediately.
pub fn set_sequencer_handler(ctx: Context<AdminOnly>, sequencer: Pubkey) -> Result<()> {
    let rollup = &mut ctx.accounts.rollup;
    let old_sequencer = rollup.sequencer;
    rollup.sequencer = sequencer;
    emit!(SequencerChanged {
        rollup: rollup.key(),
        old_sequencer,
        new_sequencer: sequencer,
    });
    Ok(())
}

/// Halts new checkpoints and all `verify_state_root` checks (e.g. while
/// investigating a bad state root).
pub fn set_paused_handler(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
    let rollup = &mut ctx.accounts.rollup;
    rollup.paused = paused;
    emit!(PauseChanged {
        rollup: rollup.key(),
        paused,
    });
    Ok(())
}

/// How long a checkpoint must age before it can be verified (the window in which
/// it can still be invalidated).
pub fn set_challenge_period_handler(ctx: Context<AdminOnly>, seconds: i64) -> Result<()> {
    require!(seconds >= 0, SettlementError::InvalidChallengePeriod);
    let rollup = &mut ctx.accounts.rollup;
    rollup.challenge_period = seconds;
    emit!(ChallengePeriodChanged {
        rollup: rollup.key(),
        challenge_period: seconds,
    });
    Ok(())
}

/// Mark a recent checkpoint unverifiable (a bad state root), and every recent one after
/// it, since each of those was built on it. If that takes in the latest checkpoint,
/// `post_checkpoint` refuses to build on it until a rewind.
pub fn invalidate_checkpoint_handler(ctx: Context<AdminOnly>, slot: u64) -> Result<()> {
    let rollup = &mut ctx.accounts.rollup;
    require!(rollup.invalidate_from(slot), SettlementError::UnknownCheckpoint);
    emit!(CheckpointInvalidated {
        rollup: rollup.key(),
        slot
    });
    Ok(())
}

/// While paused: reset the latest checkpoint to a known-good recent one, invalidate
/// everything after it, and record the rewind in the hash chain. The sequencer then
/// re-posts from that block.
pub fn rewind_handler(ctx: Context<AdminOnly>, to_slot: u64) -> Result<()> {
    let rollup = &mut ctx.accounts.rollup;
    require!(rollup.paused, SettlementError::MustBePaused);

    let target = *rollup
        .recent
        .iter()
        .find(|c| c.posted_at != 0 && !c.invalidated && c.slot == to_slot)
        .ok_or(SettlementError::UnknownCheckpoint)?;
    for c in rollup.recent.iter_mut() {
        if c.posted_at != 0 && c.slot > to_slot {
            c.invalidated = true;
        }
    }
    rollup.rewind_latest(target.slot, target.blockhash, target.state_root);

    emit!(Rewound {
        rollup: rollup.key(),
        to_slot,
        blockhash: target.blockhash,
        state_root: target.state_root,
        chain: rollup.chain,
    });
    Ok(())
}

/// While paused: reset the latest checkpoint to one the admin gives in full. `rewind`
/// only reaches the recent checkpoints, and a run of bad ones (a stolen sequencer key
/// can post them in seconds) pushes every good one out. Without this, nothing could be
/// posted on that rollup again.
///
/// The program can't tell which recent checkpoints lead to the one given, so all of
/// them stop verifying, except that checkpoint itself if it is among them. One that
/// was invalidated can't be made the latest again: rewind to the one before it and
/// let the sequencer post it again. The rewind is recorded in the hash chain.
pub fn rewind_to_handler(ctx: Context<AdminOnly>, slot: u64, blockhash: [u8; 32], state_root: [u8; 32]) -> Result<()> {
    let rollup = &mut ctx.accounts.rollup;
    require!(rollup.paused, SettlementError::MustBePaused);
    require!(
        !rollup.only_invalidated(slot, &blockhash, &state_root),
        SettlementError::InvalidatedCheckpoint
    );

    for c in rollup.recent.iter_mut() {
        if c.posted_at != 0 && !(c.slot == slot && c.blockhash == blockhash && c.state_root == state_root) {
            c.invalidated = true;
        }
    }
    rollup.rewind_latest(slot, blockhash, state_root);

    emit!(Rewound {
        rollup: rollup.key(),
        to_slot: slot,
        blockhash,
        state_root,
        chain: rollup.chain,
    });
    Ok(())
}

/// Step 1 of a two-step admin handover.
pub fn propose_admin_handler(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
    let rollup = &mut ctx.accounts.rollup;
    rollup.pending_admin = new_admin;
    emit!(AdminProposed {
        rollup: rollup.key(),
        proposed_admin: new_admin,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub new_admin: Signer<'info>,

    #[account(
        mut,
        constraint = rollup.pending_admin == new_admin.key() @ SettlementError::NotPendingAdmin
    )]
    pub rollup: Account<'info, RollupState>,
}

/// Step 2: the proposed admin accepts (proving the key is real and held).
pub fn accept_admin_handler(ctx: Context<AcceptAdmin>) -> Result<()> {
    let rollup = &mut ctx.accounts.rollup;
    let old_admin = rollup.admin;
    rollup.admin = ctx.accounts.new_admin.key();
    rollup.pending_admin = Pubkey::default();
    emit!(AdminChanged {
        rollup: rollup.key(),
        old_admin,
        new_admin: rollup.admin,
    });
    Ok(())
}
