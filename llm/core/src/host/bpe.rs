//! Byte-level BPE, GPT-2 style: the tokenizer of SmolLM2 and many Hugging Face models,
//! loaded from `tokenizer.json`.
//!
//! Encoding splits the text into pieces (each digit alone, then GPT-2's pattern:
//! contractions, words, numbers, punctuation runs and spaces, a single space joining the piece
//! after it), turns each piece's bytes into printable characters (GPT-2's byte table), and
//! applies the merges in rank order. Every byte is in the vocabulary, so nothing is unknown.

use super::tokenizer::TextTokenizer;
use serde_json::Value;
use std::{collections::HashMap, format, string::{String, ToString}, sync::Mutex, vec::Vec};

pub struct Bpe {
    vocab: HashMap<String, u32>,
    ranks: HashMap<(String, String), usize>,
    /// The bytes each token stands for.
    pieces: Vec<Vec<u8>>,
    byte_char: [char; 256],
    bos: u32,
    /// Added tokens (`<|im_start|>` and the like) by their text, longest first: in text to
    /// encode they're one token each, never split.
    specials: Vec<(String, u32)>,
    /// Pieces already encoded (stories repeat their words).
    cache: Mutex<HashMap<String, Vec<u32>>>,
}

/// GPT-2's table from bytes to printable characters: printable Latin-1 bytes stand for
/// themselves, the rest move up past U+0100.
fn bytes_to_unicode() -> [char; 256] {
    let printable = |b: u32| (b'!' as u32..=b'~' as u32).contains(&b) || (0xA1..=0xAC).contains(&b) || (0xAE..=0xFF).contains(&b);
    let mut table = ['\0'; 256];
    let mut next = 0u32;
    for b in 0..256u32 {
        table[b as usize] = if printable(b) {
            char::from_u32(b).unwrap()
        } else {
            next += 1;
            char::from_u32(255 + next).unwrap()
        };
    }
    table
}

impl Bpe {
    /// `tokenizer.json` with `bos` as the start token (from the model's config).
    pub fn parse(json: &[u8], bos: u32) -> Result<Bpe, String> {
        let t: Value = serde_json::from_slice(json).map_err(|e| format!("tokenizer.json: {e}"))?;
        let model = &t["model"];
        if model["type"].as_str() != Some("BPE") {
            return Err("tokenizer.json: not a BPE model".into());
        }
        let byte_char = bytes_to_unicode();
        let char_byte: HashMap<char, u8> = byte_char.iter().enumerate().map(|(b, &c)| (c, b as u8)).collect();
        let mut vocab: HashMap<String, u32> = HashMap::new();
        for (k, v) in model["vocab"].as_object().ok_or("tokenizer.json: no vocab")? {
            vocab.insert(k.clone(), v.as_u64().ok_or("bad id")? as u32);
        }
        // Added tokens (<|endoftext|> and the like) are whole tokens; they stay as their text.
        let mut special: HashMap<u32, String> = HashMap::new();
        for a in t["added_tokens"].as_array().into_iter().flatten() {
            if let (Some(id), Some(s)) = (a["id"].as_u64(), a["content"].as_str()) {
                special.insert(id as u32, s.into());
                vocab.entry(s.into()).or_insert(id as u32);
            }
        }
        let mut ranks = HashMap::new();
        for (i, m) in model["merges"].as_array().ok_or("tokenizer.json: no merges")?.iter().enumerate() {
            let (a, b) = match m {
                Value::String(s) => {
                    let (a, b) = s.split_once(' ').ok_or("bad merge")?;
                    (a.to_string(), b.to_string())
                }
                Value::Array(p) if p.len() == 2 => (p[0].as_str().unwrap_or("").to_string(), p[1].as_str().unwrap_or("").to_string()),
                _ => return Err("bad merge".into()),
            };
            ranks.insert((a, b), i);
        }
        let mut specials: Vec<(String, u32)> = special.iter().map(|(&id, s)| (s.clone(), id)).collect();
        specials.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then(a.1.cmp(&b.1)));
        let n = vocab.values().copied().max().map_or(0, |m| m as usize + 1);
        let mut pieces = std::vec![Vec::new(); n];
        for (s, &id) in &vocab {
            pieces[id as usize] = match special.get(&id) {
                Some(text) => text.as_bytes().to_vec(),
                None => s.chars().map(|c| char_byte.get(&c).copied().unwrap_or(b'?')).collect(),
            };
        }
        Ok(Bpe { vocab, ranks, pieces, byte_char, bos, specials, cache: Mutex::new(HashMap::new()) })
    }

    pub fn vocab_size(&self) -> usize {
        self.pieces.len()
    }

    /// One piece's tokens: its bytes as characters, merged in rank order.
    fn encode_piece(&self, piece: &str) -> Vec<u32> {
        if let Some(hit) = self.cache.lock().unwrap().get(piece) {
            return hit.clone();
        }
        let mut word: Vec<String> = piece.bytes().map(|b| self.byte_char[b as usize].to_string()).collect();
        while word.len() > 1 {
            let best = (0..word.len() - 1)
                .filter_map(|i| self.ranks.get(&(word[i].clone(), word[i + 1].clone())).map(|&r| (r, i)))
                .min();
            let Some((_, i)) = best else { break };
            let (a, b) = (word[i].clone(), word[i + 1].clone());
            // Merge every occurrence of this pair, left to right.
            let mut out = Vec::with_capacity(word.len());
            let mut j = 0;
            while j < word.len() {
                if j + 1 < word.len() && word[j] == a && word[j + 1] == b {
                    out.push(format!("{a}{b}"));
                    j += 2;
                } else {
                    out.push(word[j].clone());
                    j += 1;
                }
            }
            word = out;
        }
        let ids: Vec<u32> = word.iter().map(|s| self.vocab.get(s).copied().unwrap_or(0)).collect();
        self.cache.lock().unwrap().insert(piece.into(), ids.clone());
        ids
    }
}

/// The text's pieces: each digit on its own, then GPT-2's pattern on what's between
/// (`'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+`).
pub fn split(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    for (i, c) in text.char_indices() {
        if c.is_numeric() {
            gpt2_split(&text[start..i], &mut out);
            out.push(&text[i..i + c.len_utf8()]);
            start = i + c.len_utf8();
        }
    }
    gpt2_split(&text[start..], &mut out);
    out
}

fn gpt2_split<'a>(s: &'a str, out: &mut Vec<&'a str>) {
    let cs: Vec<(usize, char)> = s.char_indices().collect();
    let at = |k: usize| if k < cs.len() { cs[k].0 } else { s.len() };
    let letter = |c: char| c.is_alphabetic();
    let number = |c: char| c.is_numeric();
    let other = |c: char| !c.is_whitespace() && !c.is_alphabetic() && !c.is_numeric();
    let run = |mut k: usize, f: &dyn Fn(char) -> bool| {
        while k < cs.len() && f(cs[k].1) {
            k += 1;
        }
        k
    };
    let mut i = 0;
    while i < cs.len() {
        let c = cs[i].1;
        // Contractions.
        if c == '\'' {
            let rest = &s[at(i + 1)..];
            if let Some(n) = ["s", "t", "re", "ve", "m", "ll", "d"].iter().find(|x| rest.starts_with(**x)).map(|x| x.len()) {
                let j = i + 1 + n;
                out.push(&s[at(i)..at(j)]);
                i = j;
                continue;
            }
        }
        // An optional space, then letters, digits, or other symbols.
        let (lead, k) = if c == ' ' && i + 1 < cs.len() && !cs[i + 1].1.is_whitespace() { (1, i + 1) } else { (0, i) };
        let ck = cs[k].1;
        let end = if letter(ck) {
            run(k, &letter)
        } else if number(ck) {
            run(k, &number)
        } else if other(ck) {
            run(k, &other)
        } else {
            k
        };
        if end > k {
            out.push(&s[at(i)..at(end)]);
            i = end;
            continue;
        }
        let _ = lead;
        // Whitespace: a run, leaving its last character to the piece after it when one follows.
        let j = run(i, &|c: char| c.is_whitespace());
        let end = if j < cs.len() && j - i > 1 { j - 1 } else { j.max(i + 1) };
        out.push(&s[at(i)..at(end)]);
        i = end;
    }
}

impl TextTokenizer for Bpe {
    fn encode(&self, text: &str, bos: bool) -> Vec<u32> {
        let mut ids = if bos { std::vec![self.bos] } else { Vec::new() };
        // Added tokens first (a chat template's <|im_start|>), then ordinary text between them.
        let mut rest = text;
        while !rest.is_empty() {
            let next = self.specials.iter().filter_map(|(s, id)| rest.find(s.as_str()).map(|at| (at, s.len(), *id))).min_by_key(|&(at, len, _)| (at, std::cmp::Reverse(len)));
            let (plain, after) = match next {
                Some((at, len, id)) => {
                    let (plain, tail) = rest.split_at(at);
                    for piece in split(plain) {
                        ids.extend(self.encode_piece(piece));
                    }
                    ids.push(id);
                    (None, &tail[len..])
                }
                None => (Some(rest), ""),
            };
            if let Some(p) = plain {
                for piece in split(p) {
                    ids.extend(self.encode_piece(piece));
                }
            }
            rest = after;
        }
        ids
    }
    fn decoded_piece(&self, tok: u32) -> Vec<u8> {
        self.pieces.get(tok as usize).cloned().unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_like_gpt2() {
        assert_eq!(split("Hello world"), ["Hello", " world"]);
        assert_eq!(split("I'm here, ok?"), ["I", "'m", " here", ",", " ok", "?"]);
        assert_eq!(split("a  b"), ["a", " ", " b"]);
        assert_eq!(split("x\nY"), ["x", "\n", "Y"]);
        assert_eq!(split("in 2024!"), ["in", " ", "2", "0", "2", "4", "!"]);
        assert_eq!(split("end.  "), ["end", ".", "  "]);
        assert_eq!(split(" \"Hi\""), [" \"", "Hi", "\""]);
    }

    #[test]
    fn byte_table_matches_gpt2() {
        let t = bytes_to_unicode();
        assert_eq!(t[b' ' as usize], 'Ġ');
        assert_eq!(t[b'\n' as usize], 'Ċ');
        assert_eq!(t[b'A' as usize], 'A');
    }
}
