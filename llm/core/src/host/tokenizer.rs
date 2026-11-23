//! llama2.c's tokenizer (`tokenizer.bin` format): BPE over UTF-8 code points with byte
//! fallback, merging the highest-scoring pair first. A port of `encode` and `decode` in run.c.

use std::{string::String, vec::Vec};

pub struct Tokenizer {
    pub pieces: Vec<Vec<u8>>,
    pub scores: Vec<f32>,
    sorted: Vec<(Vec<u8>, u32)>,
}

pub const BOS: u32 = 1;

/// What the converter and the host tools need from a tokenizer: llama2.c's ([`Tokenizer`]) or
/// a Hugging Face byte-level BPE (`super::bpe::Bpe`).
pub trait TextTokenizer: Sync {
    /// Token ids for `text`, with the start token first if `bos`.
    fn encode(&self, text: &str, bos: bool) -> Vec<u32>;
    /// The bytes a token stands for.
    fn decoded_piece(&self, tok: u32) -> Vec<u8>;
}

impl TextTokenizer for Tokenizer {
    fn encode(&self, text: &str, bos: bool) -> Vec<u32> {
        Tokenizer::encode(self, text, bos)
    }
    fn decoded_piece(&self, tok: u32) -> Vec<u8> {
        Tokenizer::decoded_piece(self, tok)
    }
}

impl Tokenizer {
    pub fn parse(bytes: &[u8], vocab: usize) -> Result<Tokenizer, String> {
        let mut at = 4; // max_token_length (unused)
        let mut rd = |n: usize| -> Result<&[u8], String> {
            let s = bytes.get(at..at + n).ok_or("tokenizer truncated")?;
            at += n;
            Ok(s)
        };
        let mut pieces = Vec::with_capacity(vocab);
        let mut scores = Vec::with_capacity(vocab);
        for _ in 0..vocab {
            let score = f32::from_le_bytes(rd(4)?.try_into().unwrap());
            let len = i32::from_le_bytes(rd(4)?.try_into().unwrap());
            if len < 0 {
                return Err("negative piece length".into());
            }
            pieces.push(rd(len as usize)?.to_vec());
            scores.push(score);
        }
        let mut sorted: Vec<(Vec<u8>, u32)> = pieces.iter().cloned().zip(0u32..).collect();
        sorted.sort();
        Ok(Tokenizer { pieces, scores, sorted })
    }

    fn lookup(&self, s: &[u8]) -> Option<u32> {
        // run.c uses bsearch over strcmp order; with duplicates it may return any match.
        // llama2.c vocabularies have unique pieces, so this is the same.
        self.sorted.binary_search_by(|(p, _)| p.as_slice().cmp(s)).ok().map(|i| self.sorted[i].1)
    }

    /// Like run.c `encode(text, bos=1, eos=0)`.
    pub fn encode(&self, text: &str, bos: bool) -> Vec<u32> {
        let mut tokens = Vec::new();
        if bos {
            tokens.push(BOS);
        }
        if !text.is_empty() {
            if let Some(sp) = self.lookup(b" ") {
                tokens.push(sp);
            }
        }
        for ch in text.chars() {
            let mut buf = [0u8; 4];
            let s = ch.encode_utf8(&mut buf).as_bytes();
            match self.lookup(s) {
                Some(id) => tokens.push(id),
                // Byte fallback: the first 3 ids are <unk>, <s>, </s>.
                None => tokens.extend(s.iter().map(|&b| b as u32 + 3)),
            }
        }
        // Merge the best-scoring adjacent pair until none is in the vocabulary.
        loop {
            let mut best: Option<(f32, u32, usize)> = None;
            for i in 0..tokens.len().saturating_sub(1) {
                let mut merged = self.pieces[tokens[i] as usize].clone();
                merged.extend_from_slice(&self.pieces[tokens[i + 1] as usize]);
                if let Some(id) = self.lookup(&merged) {
                    let sc = self.scores[id as usize];
                    if best.map_or(true, |(b, _, _)| sc > b) {
                        best = Some((sc, id, i));
                    }
                }
            }
            match best {
                Some((_, id, i)) => {
                    tokens[i] = id;
                    tokens.remove(i + 1);
                }
                None => break,
            }
        }
        tokens
    }

    /// The bytes a piece stands for: `<0xAB>` byte tokens become the byte itself.
    pub fn decoded_piece(&self, tok: u32) -> Vec<u8> {
        let p = &self.pieces[tok as usize];
        if p.len() == 6 && p.starts_with(b"<0x") && p[5] == b'>' {
            if let Ok(b) = u8::from_str_radix(std::str::from_utf8(&p[3..5]).unwrap_or(""), 16) {
                return std::vec![b];
            }
        }
        p.clone()
    }
}
