//! The allowlist behind "Only buy from these stores".

use anchor_lang::prelude::*;

use crate::{
    constants::{MAX_PAYEES, PAYEE_SEED},
    error::NeuronError,
    events::{PayeeAdded, PayeeRemoved},
    lookalike,
    state::{Allowance, PayeeEntry},
};

/// Whether the account at a payee's list address holds an entry. The address is fixed by
/// the allowance and the wallet, and only `add_payee` can make an account there, so an
/// account of this program at that address means the wallet is on the list.
pub fn is_listed(entry_address: &AccountInfo) -> bool {
    entry_address.owner == &crate::ID && !entry_address.data_is_empty()
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(payee: Pubkey)]
pub struct AddPayee<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner)]
    pub allowance: Account<'info, Allowance>,

    #[account(
        init,
        payer = owner,
        space = 8 + PayeeEntry::INIT_SPACE,
        seeds = [PAYEE_SEED, allowance.key().as_ref(), payee.as_ref()],
        bump
    )]
    pub payee_entry: Account<'info, PayeeEntry>,

    pub system_program: Program<'info, System>,
}

pub fn add_payee_handler(ctx: Context<AddPayee>, payee: Pubkey) -> Result<()> {
    let allowance_key = ctx.accounts.allowance.key();

    let entry = &mut ctx.accounts.payee_entry;
    entry.allowance = allowance_key;
    entry.payee = payee;
    entry.bump = ctx.bumps.payee_entry;

    let allowance = &mut ctx.accounts.allowance;
    require!(
        allowance.payee_marks.len() < MAX_PAYEES as usize,
        NeuronError::TooManyPayees
    );
    allowance.payee_marks.push(lookalike::mark(&payee));
    allowance.payee_count = allowance
        .payee_count
        .checked_add(1)
        .ok_or(NeuronError::Overflow)?;

    emit_cpi!(PayeeAdded {
        allowance: allowance_key,
        payee,
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct RemovePayee<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner)]
    pub allowance: Account<'info, Allowance>,

    #[account(mut, has_one = allowance, close = owner)]
    pub payee_entry: Account<'info, PayeeEntry>,
}

pub fn remove_payee_handler(ctx: Context<RemovePayee>) -> Result<()> {
    let payee = ctx.accounts.payee_entry.payee;
    let allowance = &mut ctx.accounts.allowance;
    let mark = lookalike::mark(&payee);
    if let Some(i) = allowance.payee_marks.iter().position(|m| *m == mark) {
        allowance.payee_marks.swap_remove(i);
    }
    allowance.payee_count = allowance.payee_count.saturating_sub(1);

    emit_cpi!(PayeeRemoved {
        allowance: allowance.key(),
        payee,
    });
    Ok(())
}
