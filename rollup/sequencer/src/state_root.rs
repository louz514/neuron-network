//! Deterministic commitment to the whole rollup state, posted to Solana per block.
//! Same Merkle shape as neuron_receipts: sha256, 0x01-prefixed nodes, odd node promoted.

use {
    sha2::{Digest, Sha256},
    solana_account::{AccountSharedData, ReadableAccount},
    solana_pubkey::Pubkey,
    std::collections::BTreeMap,
};

const ACCOUNT_DOMAIN: &[u8] = b"neuron-account-v1";
const NODE_PREFIX: u8 = 0x01;

pub fn account_hash(pubkey: &Pubkey, account: &AccountSharedData) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(ACCOUNT_DOMAIN);
    h.update(pubkey.as_ref());
    h.update(account.lamports().to_le_bytes());
    h.update(account.owner().as_ref());
    h.update([account.executable() as u8]);
    h.update((account.data().len() as u64).to_le_bytes());
    h.update(account.data());
    h.finalize().into()
}

pub fn merkle_root(mut level: Vec<[u8; 32]>) -> [u8; 32] {
    if level.is_empty() {
        return [0; 32];
    }
    while level.len() > 1 {
        level = level
            .chunks(2)
            .map(|pair| match pair {
                [l, r] => {
                    let mut h = Sha256::new();
                    h.update([NODE_PREFIX]);
                    h.update(l);
                    h.update(r);
                    h.finalize().into()
                }
                [only] => *only,
                _ => unreachable!(),
            })
            .collect();
    }
    level[0]
}

/// Root over every live account, in pubkey order.
pub fn state_root(accounts: &BTreeMap<Pubkey, AccountSharedData>) -> [u8; 32] {
    merkle_root(
        accounts
            .iter()
            .filter(|(_, a)| a.lamports() > 0)
            .map(|(k, a)| account_hash(k, a))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use {super::*, solana_account::WritableAccount};

    #[test]
    fn root_changes_with_any_account_field() {
        let key = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let base = AccountSharedData::new(10, 4, &owner);
        let mut map = BTreeMap::from([(key, base.clone())]);
        let r0 = state_root(&map);

        let mut more = base.clone();
        more.set_lamports(11);
        map.insert(key, more);
        assert_ne!(state_root(&map), r0);

        let mut data = base.clone();
        data.data_as_mut_slice()[0] = 1;
        map.insert(key, data);
        assert_ne!(state_root(&map), r0);

        map.insert(key, base);
        assert_eq!(state_root(&map), r0);
    }

    #[test]
    fn empty_state_has_zero_root() {
        assert_eq!(state_root(&BTreeMap::new()), [0; 32]);
    }
}
