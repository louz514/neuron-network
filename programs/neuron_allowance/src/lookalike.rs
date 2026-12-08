//! Catching address poisoning.
//!
//! An attacker makes an address that begins and ends like one the owner trusts and gets it
//! in front of whoever is paying: a dust transfer that shows up in the history, a doctored
//! invoice. People and assistants compare the ends of an address, so the copy passes.
//!
//! The allowance keeps a mark for every payee on the owner's list: the first and last four
//! characters of the address as wallets show it, and eight bytes from the middle of the key.
//! A destination that matches a payee's mark at either end but isn't that payee is a
//! lookalike. The assistant can't pay it or ask to pay it. The owner can still put it on the
//! list on purpose, and then it is a payee like any other.

use anchor_lang::prelude::*;

use crate::error::NeuronError;

/// Characters compared at each end of an address.
pub const ENDS: usize = 4;
/// A payee's mark: `ENDS` characters from the start, `ENDS` from the end, then key bytes 12..20.
pub const MARK_LEN: usize = 2 * ENDS + 8;
pub type Mark = [u8; MARK_LEN];

const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// The base58 text of a key, as explorers and wallets show it, written into `out`. Returns
/// its length (32 to 44 characters).
fn base58(key: &[u8; 32], out: &mut [u8; 44]) -> usize {
    // Digits in base 58, least significant first.
    let mut digits = [0u8; 44];
    let mut len = 0;
    for &byte in key.iter() {
        let mut carry = byte as u32;
        for d in digits[..len].iter_mut() {
            carry += (*d as u32) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits[len] = (carry % 58) as u8;
            len += 1;
            carry /= 58;
        }
    }
    // Each leading zero byte is written as a '1'.
    let zeros = key.iter().take_while(|&&b| b == 0).count();
    out[..zeros].fill(b'1');
    for i in 0..len {
        out[zeros + i] = ALPHABET[digits[len - 1 - i] as usize];
    }
    zeros + len
}

/// The mark of `key`.
pub fn mark(key: &Pubkey) -> Mark {
    let bytes = key.to_bytes();
    let mut text = [0u8; 44];
    let n = base58(&bytes, &mut text);
    let mut m = [0u8; MARK_LEN];
    m[..ENDS].copy_from_slice(&text[..ENDS]);
    m[ENDS..2 * ENDS].copy_from_slice(&text[n - ENDS..n]);
    m[2 * ENDS..].copy_from_slice(&bytes[12..20]);
    m
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Likeness {
    /// The key is a payee on the list.
    Listed,
    /// The key begins or ends like a payee on the list, and isn't one.
    Lookalike,
    Unrelated,
}

/// How `key` compares with the payees whose marks are `marks`.
pub fn compare(marks: &[Mark], key: &Pubkey) -> Likeness {
    if marks.is_empty() {
        return Likeness::Unrelated;
    }
    let m = mark(key);
    if marks.contains(&m) {
        return Likeness::Listed;
    }
    let same_end = |x: &Mark| x[..ENDS] == m[..ENDS] || x[ENDS..2 * ENDS] == m[ENDS..2 * ENDS];
    if marks.iter().any(same_end) {
        Likeness::Lookalike
    } else {
        Likeness::Unrelated
    }
}

/// Refuses a destination wallet that looks like a listed payee and isn't one.
pub fn refuse_lookalike(marks: &[Mark], wallet: &Pubkey) -> Result<()> {
    require!(
        compare(marks, wallet) != Likeness::Lookalike,
        NeuronError::LookalikePayee
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(key: &Pubkey) -> String {
        let mut out = [0u8; 44];
        let n = base58(&key.to_bytes(), &mut out);
        String::from_utf8(out[..n].to_vec()).unwrap()
    }

    /// A key whose address is `s`.
    fn key(s: &str) -> Pubkey {
        s.parse().unwrap()
    }

    #[test]
    fn base58_matches_the_address_wallets_show() {
        // Edge cases, then a spread of keys.
        let mut keys = vec![
            Pubkey::default(),
            Pubkey::new_from_array([255; 32]),
            Pubkey::new_from_array([1; 32]),
        ];
        let mut zero_led = [7u8; 32];
        zero_led[..3].fill(0);
        keys.push(Pubkey::new_from_array(zero_led));
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        for _ in 0..500 {
            let mut b = [0u8; 32];
            for chunk in b.chunks_mut(8) {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                chunk.copy_from_slice(&x.to_le_bytes());
            }
            keys.push(Pubkey::new_from_array(b));
        }
        for k in keys {
            assert_eq!(text(&k), k.to_string());
        }
    }

    #[test]
    fn a_mark_is_the_ends_and_the_middle() {
        let k = key("7fZRpXZvfPGBLoQnAKuMjsrWRY2qVRKk71QkeC4XJ4ot");
        let m = mark(&k);
        assert_eq!(&m[..4], b"7fZR");
        assert_eq!(&m[4..8], b"J4ot");
        assert_eq!(&m[8..], &k.to_bytes()[12..20]);
    }

    #[test]
    fn a_listed_payee_is_not_its_own_lookalike() {
        let store = key("7fZRpXZvfPGBLoQnAKuMjsrWRY2qVRKk71QkeC4XJ4ot");
        let marks = [mark(&store)];
        assert_eq!(compare(&marks, &store), Likeness::Listed);
    }

    /// Adds `value · 256^shift` to the key read as one big number (most significant byte first).
    fn add(key: &Pubkey, value: u32, shift: usize) -> Pubkey {
        let mut b = key.to_bytes();
        let mut carry = value as u64;
        let mut i = 31 - shift;
        loop {
            carry += b[i] as u64;
            b[i] = carry as u8;
            carry >>= 8;
            if carry == 0 || i == 0 {
                break;
            }
            i -= 1;
        }
        Pubkey::new_from_array(b)
    }

    #[test]
    fn the_same_start_is_a_lookalike() {
        let store = key("7fZRpXZvfPGBLoQnAKuMjsrWRY2qVRKk71QkeC4XJ4ot");
        let marks = [mark(&store)];
        // Changing only the low bytes keeps the start of the address.
        let fake = add(&store, 0x1234_5678, 0);
        assert_eq!(text(&fake)[..4], text(&store)[..4]);
        assert_ne!(text(&fake)[40..], text(&store)[40..]);
        assert_eq!(compare(&marks, &fake), Likeness::Lookalike);
        assert!(refuse_lookalike(&marks, &fake).is_err());
    }

    #[test]
    fn the_same_end_is_a_lookalike() {
        let store = key("7fZRpXZvfPGBLoQnAKuMjsrWRY2qVRKk71QkeC4XJ4ot");
        let marks = [mark(&store)];
        // Adding a multiple of 58^4 keeps the last four characters; adding it far enough up
        // changes the first ones.
        let fake = add(&store, 58 * 58 * 58 * 58, 28);
        let (a, b) = (text(&fake), text(&store));
        assert_eq!(a[a.len() - 4..], b[b.len() - 4..]);
        assert_ne!(a[..4], b[..4]);
        assert_eq!(compare(&marks, &fake), Likeness::Lookalike);
    }

    #[test]
    fn both_ends_the_same_is_still_a_lookalike() {
        let store = key("7fZRpXZvfPGBLoQnAKuMjsrWRY2qVRKk71QkeC4XJ4ot");
        let marks = [mark(&store)];
        // A multiple of 58^4 added in the middle: both ends stay, the middle of the key moves.
        let fake = add(&store, 58 * 58 * 58 * 58, 14);
        let (a, b) = (text(&fake), text(&store));
        assert_eq!(a[..4], b[..4]);
        assert_eq!(a[a.len() - 4..], b[b.len() - 4..]);
        assert_ne!(fake, store);
        assert_eq!(compare(&marks, &fake), Likeness::Lookalike);
    }

    #[test]
    fn strangers_pass_and_an_empty_list_matches_nothing() {
        let store = key("7fZRpXZvfPGBLoQnAKuMjsrWRY2qVRKk71QkeC4XJ4ot");
        let marks = [mark(&store)];
        let stranger = Pubkey::new_from_array([9; 32]);
        assert_eq!(compare(&marks, &stranger), Likeness::Unrelated);
        assert!(refuse_lookalike(&marks, &stranger).is_ok());
        assert!(refuse_lookalike(&marks, &store).is_ok());
        let fake = add(&store, 0x1234_5678, 0);
        assert_eq!(compare(&[], &fake), Likeness::Unrelated);
    }
}
