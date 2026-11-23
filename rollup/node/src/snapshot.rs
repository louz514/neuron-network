//! Snapshots: the chain at one slot, so a node restarts from there instead of re-executing
//! every block since genesis.
//!
//! A snapshot holds what `Rollup::meta` returns, the tip's header, the transaction count, and
//! the accounts: only those that differ from genesis (a model placed at genesis is hundreds
//! of megabytes that never change), plus the genesis accounts that no longer exist. Restoring
//! rebuilds genesis from the data dir, applies them and recomputes the state root, which must
//! equal the saved one.
//!
//! Files are `data_dir/snapshots/snapshot-<slot>.bin`, written to a `.tmp` file, fsynced and
//! renamed, and end with the SHA-256 of everything before it, so a torn or damaged file is
//! never mistaken for a snapshot. The format, little-endian:
//!
//! ```text
//! "NSNP" u32 version
//! [32] genesis blockhash
//! u64 slot  i64 unix_timestamp  [32] blockhash  [32] state_root  [32] parent_blockhash
//! [32] transactions_root  u64 transaction_count
//! u32 n × [32]                                   recent blockhashes, oldest first
//! u32 n × ([32] blockhash, u32 m × [64])          signatures seen, by blockhash
//! u32 n × [32]                                   genesis accounts deleted since
//! u32 n × ([32] pubkey, u64 lamports, [32] owner, u8 executable, u64 rent_epoch,
//!          u64 len, len bytes)                   accounts that differ from genesis
//! [32] sha256 of all of the above
//! ```

use {
    crate::{chain::Header, genesis::sync_dir},
    anyhow::{bail, Context, Result},
    neuron_sequencer::RollupMeta,
    sha2::{Digest, Sha256},
    solana_account::{AccountSharedData, ReadableAccount, WritableAccount},
    solana_clock::Slot,
    solana_hash::Hash,
    solana_pubkey::Pubkey,
    solana_signature::Signature,
    std::{
        io::Write,
        path::{Path, PathBuf},
    },
};

pub const SNAPSHOT_DIR: &str = "snapshots";
const MAGIC: &[u8; 4] = b"NSNP";
const VERSION: u32 = 1;

#[derive(Debug, Clone)]
pub struct Snapshot {
    /// The chain it belongs to.
    pub genesis_blockhash: Hash,
    pub meta: RollupMeta,
    /// The header of block `meta.slot`.
    pub tip: Header,
    pub transaction_count: u64,
    /// Accounts that differ from genesis, in pubkey order.
    pub changed: Vec<(Pubkey, AccountSharedData)>,
    /// Genesis accounts that no longer exist.
    pub deleted: Vec<Pubkey>,
}

impl Snapshot {
    pub fn slot(&self) -> Slot {
        self.meta.slot
    }

    /// Bytes of account data it carries.
    pub fn data_bytes(&self) -> usize {
        self.changed.iter().map(|(_, a)| a.data().len()).sum()
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut b = Vec::with_capacity(1024 + self.data_bytes() + self.changed.len() * 128);
        b.extend_from_slice(MAGIC);
        b.extend_from_slice(&VERSION.to_le_bytes());
        b.extend_from_slice(self.genesis_blockhash.as_ref());
        let m = &self.meta;
        b.extend_from_slice(&m.slot.to_le_bytes());
        b.extend_from_slice(&m.unix_timestamp.to_le_bytes());
        b.extend_from_slice(m.blockhash.as_ref());
        b.extend_from_slice(&m.state_root);
        b.extend_from_slice(self.tip.parent_blockhash.as_ref());
        b.extend_from_slice(&self.tip.transactions_root);
        b.extend_from_slice(&self.transaction_count.to_le_bytes());
        b.extend_from_slice(&(m.recent_blockhashes.len() as u32).to_le_bytes());
        for h in &m.recent_blockhashes {
            b.extend_from_slice(h.as_ref());
        }
        b.extend_from_slice(&(m.seen_signatures.len() as u32).to_le_bytes());
        for (h, sigs) in &m.seen_signatures {
            b.extend_from_slice(h.as_ref());
            b.extend_from_slice(&(sigs.len() as u32).to_le_bytes());
            for s in sigs {
                b.extend_from_slice(s.as_ref());
            }
        }
        b.extend_from_slice(&(self.deleted.len() as u32).to_le_bytes());
        for k in &self.deleted {
            b.extend_from_slice(k.as_ref());
        }
        b.extend_from_slice(&(self.changed.len() as u32).to_le_bytes());
        for (k, a) in &self.changed {
            b.extend_from_slice(k.as_ref());
            b.extend_from_slice(&a.lamports().to_le_bytes());
            b.extend_from_slice(a.owner().as_ref());
            b.push(a.executable() as u8);
            b.extend_from_slice(&a.rent_epoch().to_le_bytes());
            b.extend_from_slice(&(a.data().len() as u64).to_le_bytes());
            b.extend_from_slice(a.data());
        }
        let sum = Sha256::digest(&b);
        b.extend_from_slice(&sum);
        b
    }

    pub fn decode(bytes: &[u8]) -> Result<Snapshot> {
        if bytes.len() < MAGIC.len() + 4 + 32 || &bytes[..4] != MAGIC {
            bail!("not a snapshot");
        }
        let (body, sum) = bytes.split_at(bytes.len() - 32);
        if Sha256::digest(body).as_slice() != sum {
            bail!("checksum mismatch (a damaged or incomplete file)");
        }
        let mut r = Reader { b: body, at: 4 };
        let version = r.u32()?;
        if version != VERSION {
            bail!("snapshot version {version}, this node reads version {VERSION}");
        }
        let genesis_blockhash = r.hash()?;
        let slot = r.u64()?;
        let unix_timestamp = r.u64()? as i64;
        let blockhash = r.hash()?;
        let state_root = r.array32()?;
        let parent_blockhash = r.hash()?;
        let transactions_root = r.array32()?;
        let transaction_count = r.u64()?;
        let recent_blockhashes = (0..r.u32()?).map(|_| r.hash()).collect::<Result<Vec<_>>>()?;
        let mut seen_signatures = Vec::new();
        for _ in 0..r.u32()? {
            let h = r.hash()?;
            let sigs = (0..r.u32()?)
                .map(|_| Ok(Signature::from(<[u8; 64]>::try_from(r.take(64)?).expect("64 bytes"))))
                .collect::<Result<Vec<_>>>()?;
            seen_signatures.push((h, sigs));
        }
        let deleted = (0..r.u32()?).map(|_| Ok(Pubkey::new_from_array(r.array32()?))).collect::<Result<Vec<_>>>()?;
        let mut changed = Vec::new();
        for _ in 0..r.u32()? {
            let key = Pubkey::new_from_array(r.array32()?);
            let lamports = r.u64()?;
            let owner = Pubkey::new_from_array(r.array32()?);
            let executable = r.take(1)?[0] != 0;
            let rent_epoch = r.u64()?;
            let len = r.u64()? as usize;
            let mut a = AccountSharedData::new(lamports, 0, &owner);
            a.set_data_from_slice(r.take(len)?);
            a.set_executable(executable);
            a.set_rent_epoch(rent_epoch);
            changed.push((key, a));
        }
        if r.at != body.len() {
            bail!("{} unread bytes at the end", body.len() - r.at);
        }
        let meta = RollupMeta { slot, unix_timestamp, blockhash, state_root, recent_blockhashes, seen_signatures };
        let tip = Header { slot, unix_timestamp, parent_blockhash, blockhash, state_root, transactions_root };
        Ok(Snapshot { genesis_blockhash, meta, tip, transaction_count, changed, deleted })
    }

    /// Write it to the data dir (atomically) and return its path.
    pub fn write(&self, data_dir: &Path) -> Result<PathBuf> {
        let dir = snapshot_dir(data_dir);
        std::fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
        let path = dir.join(file_name(self.slot()));
        let tmp = path.with_extension("bin.tmp");
        {
            let mut f = std::fs::File::create(&tmp).with_context(|| format!("creating {}", tmp.display()))?;
            f.write_all(&self.encode())?;
            f.sync_all().with_context(|| format!("syncing {}", tmp.display()))?;
        }
        std::fs::rename(&tmp, &path)?;
        sync_dir(&dir)?;
        Ok(path)
    }

    pub fn read(path: &Path) -> Result<Snapshot> {
        let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
        Snapshot::decode(&bytes).with_context(|| format!("{}", path.display()))
    }
}

struct Reader<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self.at.checked_add(n).filter(|&e| e <= self.b.len());
        let Some(end) = end else { bail!("truncated at byte {}", self.at) };
        let s = &self.b[self.at..end];
        self.at = end;
        Ok(s)
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().expect("4 bytes")))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().expect("8 bytes")))
    }
    fn array32(&mut self) -> Result<[u8; 32]> {
        Ok(self.take(32)?.try_into().expect("32 bytes"))
    }
    fn hash(&mut self) -> Result<Hash> {
        Ok(Hash::new_from_array(self.array32()?))
    }
}

pub fn snapshot_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(SNAPSHOT_DIR)
}

fn file_name(slot: Slot) -> String {
    format!("snapshot-{slot:012}.bin")
}

/// The snapshots in the data dir, oldest first: (slot, path). Unfinished `.tmp` files
/// aren't snapshots.
pub fn list(data_dir: &Path) -> Result<Vec<(Slot, PathBuf)>> {
    let dir = snapshot_dir(data_dir);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("reading {}", dir.display())),
    };
    let mut out = Vec::new();
    for entry in entries {
        let path = entry?.path();
        let slot = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_prefix("snapshot-")?.strip_suffix(".bin")?.parse::<Slot>().ok());
        if let Some(slot) = slot {
            out.push((slot, path));
        }
    }
    out.sort();
    Ok(out)
}

/// Remove what an interrupted write left behind (`.tmp` files). Only before the node starts
/// writing snapshots: a `.tmp` may be one being written.
pub fn tidy(data_dir: &Path) -> Result<()> {
    if let Ok(entries) = std::fs::read_dir(snapshot_dir(data_dir)) {
        for entry in entries.flatten() {
            if entry.path().extension().is_some_and(|e| e == "tmp") {
                std::fs::remove_file(entry.path())?;
            }
        }
    }
    Ok(())
}

/// Keep the newest `keep` snapshots (at least one) and delete the rest. Returns the oldest
/// slot kept.
pub fn prune(data_dir: &Path, keep: usize) -> Result<Option<Slot>> {
    let all = list(data_dir)?;
    let drop = all.len().saturating_sub(keep.max(1));
    for (_, path) in &all[..drop] {
        std::fs::remove_file(path).with_context(|| format!("removing {}", path.display()))?;
    }
    Ok(all.get(drop).map(|(slot, _)| *slot))
}
