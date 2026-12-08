//! Catching address poisoning.
//!
//! An attacker makes an address that begins and ends like one the wallet's owner pays and
//! gets it in front of them: a dust transfer that shows up in their history, a doctored
//! invoice. People compare the ends of an address, so the copy passes.
//!
//! The rules keep a mark for every saved contact: the first and last four characters of the
//! address as wallets show it, and eight bytes from the middle of the key. An address that
//! matches a contact's mark at either end and isn't that contact is a lookalike. The
//! allowance program (`programs/neuron_allowance/src/lookalike.rs`) keeps the same marks for
//! its payees.

use anchor_lang::prelude::*;

/// Characters compared at each end of an address.
pub const ENDS: usize = 4;
/// A contact's mark: `ENDS` characters from the start, `ENDS` from the end, then key bytes 12..20.
pub const MARK_LEN: usize = 2 * ENDS + 8;
pub type Mark = [u8; MARK_LEN];

const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/// 58^5: five characters come out of each pass over the key.
const CHUNK: u64 = 656_356_768;

/// The base58 text of a key, as explorers and wallets show it, written into `out`. Returns
/// its length (32 to 44 characters).
fn base58(key: &[u8; 32], out: &mut [u8; 44]) -> usize {
    let mut limbs = [0u32; 8];
    for (limb, bytes) in limbs.iter_mut().zip(key.chunks_exact(4)) {
        *limb = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    }
    // Digits in base 58, least significant first. 256 bits never need more than 44.
    let mut digits = [0u8; 45];
    let mut len = 0;
    loop {
        // Divide the whole number by 58^5; what is left over is the next five digits.
        let mut rest = 0u64;
        let mut more = false;
        for limb in limbs.iter_mut() {
            let value = (rest << 32) | *limb as u64;
            *limb = (value / CHUNK) as u32;
            rest = value % CHUNK;
            more |= *limb != 0;
        }
        if more {
            for _ in 0..5 {
                digits[len] = (rest % 58) as u8;
                rest /= 58;
                len += 1;
            }
        } else {
            while rest > 0 {
                digits[len] = (rest % 58) as u8;
                rest /= 58;
                len += 1;
            }
            break;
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
    /// The key is a saved contact.
    Contact,
    /// The key begins or ends like a saved contact, and isn't one.
    Lookalike,
    Unrelated,
}

/// How `key` compares with the contacts whose marks are `marks`.
pub fn compare(marks: &[Mark], key: &Pubkey) -> Likeness {
    if marks.is_empty() {
        return Likeness::Unrelated;
    }
    let m = mark(key);
    if marks.contains(&m) {
        return Likeness::Contact;
    }
    let same_end = |x: &Mark| x[..ENDS] == m[..ENDS] || x[ENDS..2 * ENDS] == m[ENDS..2 * ENDS];
    if marks.iter().any(same_end) {
        Likeness::Lookalike
    } else {
        Likeness::Unrelated
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(key: &Pubkey) -> String {
        let mut out = [0u8; 44];
        let n = base58(&key.to_bytes(), &mut out);
        String::from_utf8(out[..n].to_vec()).unwrap()
    }

    /// A key from a counter, spread over all 32 bytes.
    fn key(i: u64) -> Pubkey {
        let mut bytes = [0u8; 32];
        let mut x = i.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        for b in bytes.iter_mut() {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            *b = x as u8;
        }
        Pubkey::new_from_array(bytes)
    }

    #[test]
    fn base58_is_what_wallets_show() {
        for i in 0..2000 {
            let k = key(i);
            assert_eq!(text(&k), k.to_string());
        }
        // Short numbers, leading zero bytes, the largest key.
        let mut edge = vec![[0u8; 32], [0xff; 32]];
        for zeros in [1usize, 2, 5, 16, 28, 31] {
            let mut k = key(zeros as u64).to_bytes();
            k[..zeros].fill(0);
            edge.push(k);
        }
        let mut one = [0u8; 32];
        one[31] = 1;
        edge.push(one);
        let mut chunk = [0u8; 32];
        chunk[28..].copy_from_slice(&(CHUNK as u32).to_be_bytes());
        edge.push(chunk);
        for k in edge {
            let k = Pubkey::new_from_array(k);
            assert_eq!(text(&k), k.to_string());
        }
    }

    /// `key` with its last bytes changed: the text still starts the same way.
    fn same_start(key: &Pubkey) -> Pubkey {
        let mut b = key.to_bytes();
        b[30] ^= 0x5a;
        b[31] ^= 0xa5;
        Pubkey::new_from_array(b)
    }

    /// `key` plus a multiple of 58^4 in the middle of the number: the text still ends the
    /// same way, and the middle bytes a mark keeps are different.
    fn same_end(key: &Pubkey) -> Pubkey {
        let mut b = key.to_bytes();
        // 58^4 = 0xACAD10, added at bytes 17..20 (so times 256^12).
        let add = [0xACu8, 0xAD, 0x10];
        let mut carry = 0u16;
        for (i, a) in add.iter().rev().enumerate() {
            let at = 19 - i;
            let sum = b[at] as u16 + *a as u16 + carry;
            b[at] = sum as u8;
            carry = sum >> 8;
        }
        let mut at = 16;
        while carry > 0 {
            let sum = b[at] as u16 + carry;
            b[at] = sum as u8;
            carry = sum >> 8;
            at -= 1;
        }
        Pubkey::new_from_array(b)
    }

    #[test]
    fn a_contact_is_a_contact_and_a_stranger_is_unrelated() {
        let contacts: Vec<Mark> = (0..8).map(|i| mark(&key(i))).collect();
        for i in 0..8 {
            assert_eq!(compare(&contacts, &key(i)), Likeness::Contact);
        }
        for i in 100..400 {
            assert_eq!(compare(&contacts, &key(i)), Likeness::Unrelated);
        }
        assert_eq!(compare(&[], &key(1)), Likeness::Unrelated);
    }

    #[test]
    fn the_same_start_or_the_same_end_is_a_lookalike() {
        for i in 0..200 {
            // Keys whose high bytes leave room to add without overflowing.
            let mut b = key(i).to_bytes();
            b[0] &= 0x7f;
            let k = Pubkey::new_from_array(b);
            let contacts = [mark(&k)];

            let start = same_start(&k);
            assert_eq!(text(&start)[..ENDS], text(&k)[..ENDS]);
            assert_eq!(compare(&contacts, &start), Likeness::Lookalike);

            let end = same_end(&k);
            let (a, b) = (text(&end), text(&k));
            assert_eq!(a[a.len() - ENDS..], b[b.len() - ENDS..]);
            assert_eq!(compare(&contacts, &end), Likeness::Lookalike);
        }
    }
}
