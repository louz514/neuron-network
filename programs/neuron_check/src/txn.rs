//! Reading the transaction a program is running in.
//!
//! Solana gives every transaction an account (the instructions sysvar) that holds all of its
//! instructions: for each one the program it calls, the accounts it names and whether it may
//! change them. This reads it in place. The layout is the runtime's:
//!
//! ```text
//! [count u16][offset u16 for each instruction]
//! at each offset: [accounts u16][flags u8, key 32 for each account][program 32][len u16][data]
//! last two bytes: the index of the instruction that is running
//! ```

use anchor_lang::prelude::*;

const IS_WRITABLE: u8 = 0b10;
/// An account in an instruction: one byte of flags, then its key.
const ACCOUNT_LEN: usize = 33;

fn u16_at(data: &[u8], at: usize) -> Option<usize> {
    let bytes = data.get(at..at + 2)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]) as usize)
}

/// A transaction's instructions.
#[derive(Clone, Copy)]
pub struct Txn<'a> {
    data: &'a [u8],
    count: usize,
}

/// One instruction of a transaction.
#[derive(Clone, Copy)]
pub struct Ix<'a> {
    accounts: &'a [u8],
    pub program: &'a [u8],
    pub data: &'a [u8],
}

impl<'a> Txn<'a> {
    /// `data` is the instructions sysvar's bytes.
    pub fn new(data: &'a [u8]) -> Option<Self> {
        let count = u16_at(data, 0)?;
        // The offsets, and the running index at the end.
        if data.len() < 2 + 2 * count + 2 {
            return None;
        }
        Some(Self { data, count })
    }

    pub fn count(&self) -> usize {
        self.count
    }

    /// The index of the instruction that is running. Inside a call from another program it
    /// is still the index of the instruction the transaction itself named.
    pub fn current(&self) -> usize {
        u16_at(self.data, self.data.len() - 2).unwrap_or(usize::MAX)
    }

    pub fn instruction(&self, index: usize) -> Option<Ix<'a>> {
        if index >= self.count {
            return None;
        }
        let mut at = u16_at(self.data, 2 + 2 * index)?;
        let n = u16_at(self.data, at)?;
        at += 2;
        let accounts = self.data.get(at..at + n * ACCOUNT_LEN)?;
        at += n * ACCOUNT_LEN;
        let program = self.data.get(at..at + 32)?;
        at += 32;
        let len = u16_at(self.data, at)?;
        at += 2;
        let data = self.data.get(at..at + len)?;
        Some(Ix {
            accounts,
            program,
            data,
        })
    }
}

impl<'a> Ix<'a> {
    pub fn calls(&self, program: &Pubkey) -> bool {
        self.program == program.as_ref()
    }

    /// The key of the account at `index`.
    pub fn account(&self, index: usize) -> Option<&'a [u8]> {
        let at = index * ACCOUNT_LEN;
        self.accounts.get(at + 1..at + ACCOUNT_LEN)
    }

    /// The keys of the accounts this instruction may change.
    pub fn writable(&self) -> impl Iterator<Item = &'a [u8]> {
        self.accounts
            .chunks_exact(ACCOUNT_LEN)
            .filter(|a| a[0] & IS_WRITABLE != 0)
            .map(|a| &a[1..])
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// (program, [(key, writable)], data)
    pub type TestIx = (Pubkey, Vec<(Pubkey, bool)>, Vec<u8>);

    /// The sysvar's bytes for `ixs`, with `current` running.
    pub fn sysvar(ixs: &[TestIx], current: u16) -> Vec<u8> {
        let mut d = (ixs.len() as u16).to_le_bytes().to_vec();
        d.resize(2 + 2 * ixs.len(), 0);
        for (i, (program, accounts, data)) in ixs.iter().enumerate() {
            let offset = d.len() as u16;
            d[2 + 2 * i..4 + 2 * i].copy_from_slice(&offset.to_le_bytes());
            d.extend_from_slice(&(accounts.len() as u16).to_le_bytes());
            for (key, writable) in accounts {
                d.push(1 | if *writable { IS_WRITABLE } else { 0 });
                d.extend_from_slice(key.as_ref());
            }
            d.extend_from_slice(program.as_ref());
            d.extend_from_slice(&(data.len() as u16).to_le_bytes());
            d.extend_from_slice(data);
        }
        d.extend_from_slice(&current.to_le_bytes());
        d
    }

    fn k(n: u8) -> Pubkey {
        Pubkey::new_from_array([n; 32])
    }

    #[test]
    fn reads_every_instruction() {
        let ixs = vec![
            (k(1), vec![(k(10), true), (k(11), false)], vec![1, 2, 3]),
            (k(2), vec![], vec![]),
            (
                k(3),
                vec![(k(12), false), (k(13), true), (k(14), true)],
                vec![9; 40],
            ),
        ];
        let d = sysvar(&ixs, 2);
        let t = Txn::new(&d).unwrap();
        assert_eq!(t.count(), 3);
        assert_eq!(t.current(), 2);
        for (i, (program, accounts, data)) in ixs.iter().enumerate() {
            let ix = t.instruction(i).unwrap();
            assert!(ix.calls(program));
            assert_eq!(ix.data, &data[..]);
            for (j, (key, _)) in accounts.iter().enumerate() {
                assert_eq!(ix.account(j).unwrap(), key.as_ref());
            }
            assert!(ix.account(accounts.len()).is_none());
            let writable: Vec<&[u8]> = ix.writable().collect();
            let expected: Vec<&[u8]> = accounts
                .iter()
                .filter(|a| a.1)
                .map(|a| a.0.as_ref())
                .collect();
            assert_eq!(writable, expected);
        }
        assert!(t.instruction(3).is_none());
    }

    #[test]
    fn cut_short_data_is_refused_not_read_past() {
        let d = sysvar(&[(k(1), vec![(k(10), true)], vec![7; 8])], 0);
        for len in 0..d.len() {
            // Whatever is cut off, nothing panics.
            if let Some(t) = Txn::new(&d[..len]) {
                let _ = t.current();
                let _ = t.instruction(0);
            }
        }
        assert!(Txn::new(&[]).is_none());
    }
}
