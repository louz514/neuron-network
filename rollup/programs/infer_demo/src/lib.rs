//! Demo program for the Neuron rollup's `sol_infer_matmul_i8` syscall.
//!
//! Instruction data: `[mode u8][m u32][k u32][n u32][a: m*k i8][b: k*n i8]`
//! Accounts:         `[out]` writable, owned by this program, >= m*n*4 bytes
//!
//! mode 0: out = a · b via the `sol_infer_matmul_i8` syscall (rollup only; mainnet
//!         rejects this program at deploy time because the syscall doesn't exist there).
//! mode 1: the same matmul in plain SBF bytecode, to measure what it costs on stock Solana.
//!
//! Output is m*n little-endian i32 values, row-major.

use solana_account_info::AccountInfo;
use solana_msg::msg;
use solana_program_entrypoint::{entrypoint, ProgramResult};
use solana_program_error::ProgramError;
use solana_pubkey::Pubkey;

#[cfg(target_os = "solana")]
extern "C" {
    fn sol_infer_matmul_i8(a: *const i8, b: *const i8, out: *mut u8, dims: *const u32, flags: u64) -> u64;
}

entrypoint!(process_instruction);

const HEADER: usize = 13;

pub fn process_instruction(_program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < HEADER {
        return Err(ProgramError::InvalidInstructionData);
    }
    let read_u32 = |o: usize| u32::from_le_bytes([data[o], data[o + 1], data[o + 2], data[o + 3]]);
    let (m, k, n) = (read_u32(1), read_u32(5), read_u32(9));
    let (mu, ku, nu) = (m as usize, k as usize, n as usize);
    let a_len = mu.checked_mul(ku).ok_or(ProgramError::InvalidInstructionData)?;
    let b_len = ku.checked_mul(nu).ok_or(ProgramError::InvalidInstructionData)?;
    if data.len() != HEADER + a_len + b_len {
        return Err(ProgramError::InvalidInstructionData);
    }
    let a = &data[HEADER..HEADER + a_len];
    let b = &data[HEADER + a_len..];

    let out_info = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    if !out_info.is_writable {
        return Err(ProgramError::InvalidAccountData);
    }
    let out_len = mu.saturating_mul(nu).saturating_mul(4);
    let mut out = out_info.try_borrow_mut_data()?;
    if out.len() < out_len {
        return Err(ProgramError::AccountDataTooSmall);
    }

    match data[0] {
        0 => syscall_matmul(a, b, &mut out[..out_len], [m, k, n])?,
        1 => bytecode_matmul(a, b, &mut out[..out_len], mu, ku, nu),
        _ => return Err(ProgramError::InvalidInstructionData),
    }
    msg!("matmul {}x{}x{} via {}", m, k, n, if data[0] == 0 { "sol_infer" } else { "bytecode" });
    Ok(())
}

/// What a matmul costs today on Solana mainnet: plain bytecode, one multiply-add at a time.
fn bytecode_matmul(a: &[u8], b: &[u8], out: &mut [u8], m: usize, k: usize, n: usize) {
    for i in 0..m {
        for j in 0..n {
            let mut acc: i32 = 0;
            for t in 0..k {
                acc = acc.wrapping_add((a[i * k + t] as i8 as i32) * (b[t * n + j] as i8 as i32));
            }
            out[(i * n + j) * 4..(i * n + j) * 4 + 4].copy_from_slice(&acc.to_le_bytes());
        }
    }
}

#[cfg(target_os = "solana")]
fn syscall_matmul(a: &[u8], b: &[u8], out: &mut [u8], dims: [u32; 3]) -> ProgramResult {
    // SAFETY: pointers come from live slices whose lengths the syscall re-derives from `dims`
    // and checks against the VM memory map.
    let rc = unsafe {
        sol_infer_matmul_i8(a.as_ptr() as *const i8, b.as_ptr() as *const i8, out.as_mut_ptr(), dims.as_ptr(), 0)
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(ProgramError::Custom(rc as u32))
    }
}

#[cfg(not(target_os = "solana"))]
fn syscall_matmul(_a: &[u8], _b: &[u8], _out: &mut [u8], _dims: [u32; 3]) -> ProgramResult {
    // Host builds have no rollup syscalls.
    Err(ProgramError::InvalidArgument)
}
