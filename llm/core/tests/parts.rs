//! A model stored in parts runs exactly like the whole blob, and parts are only ever cut
//! between regions. Uses llm/weights (llm/fetch.sh); skipped if they aren't there.
#![cfg(feature = "host")]

use neuron_llm_core::{
    host::{convert::{convert, convert_with, part_lens}, generate_int, generate_int_parts, llama2c::Checkpoint, tokenizer::Tokenizer},
    layout::{Error, Model, Sampling},
    matmul::{Packed, Reference},
};

fn blob() -> Option<Vec<u8>> {
    blob_with(None)
}

fn blob_with(cols: Option<u32>) -> Option<Vec<u8>> {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../weights");
    let ck = Checkpoint::parse(&std::fs::read(dir.join("stories260K.bin")).ok()?).unwrap();
    let tok = Tokenizer::parse(&std::fs::read(dir.join("tok512.bin")).ok()?, ck.shape.vocab).unwrap();
    Some(if cols.is_some() { convert_with(&ck, &tok, cols) } else { convert(&ck, &tok) })
}

fn split<'a>(blob: &'a [u8], lens: &[usize]) -> Vec<&'a [u8]> {
    let mut at = 0;
    lens.iter().map(|&l| { let p = &blob[at..at + l]; at += l; p }).collect()
}

#[test]
fn parts_generate_the_same_tokens() {
    let Some(blob) = blob() else { return eprintln!("no weights; skipped") };
    // Small parts force several cuts (one layer is ~41 KB, the classifier ~33 KB).
    let lens = part_lens(&blob, 120_000, 100_000).unwrap();
    assert!(lens.len() >= 3, "{lens:?}");
    assert_eq!(lens.iter().sum::<usize>(), blob.len());
    let parts = split(&blob, &lens);
    for sampling in [Sampling::GREEDY, Sampling { temp_q16: 52429, min_p_q16: 6554, seed: 7 }] {
        let whole = generate_int(&blob, &[1], 256, sampling, &mut Packed);
        let split = generate_int_parts(&parts, &[1], 256, sampling, &mut Reference);
        assert_eq!(whole.tokens, split.tokens);
        assert_eq!(whole.units, split.units);
    }
}

#[test]
fn a_cut_inside_a_region_is_refused() {
    let Some(blob) = blob() else { return eprintln!("no weights; skipped") };
    let m = Model::parse(&blob).unwrap();
    // One byte into the first layer's weights.
    let cut = m.lay.layer_base(0) + 100;
    assert_eq!(Model::parse_parts(&[&blob[..cut], &blob[cut..]]).err(), Some(Error::BadParts));
    // A single part still parses, and a region too big for any part is reported.
    assert!(Model::parse_parts(&[&blob]).is_ok());
    assert!(part_lens(&blob, 20_000, 20_000).is_err());
}

#[test]
fn a_classifier_in_blocks_computes_the_same() {
    let (Some(whole), Some(blocked)) = (blob_with(None), blob_with(Some(128))) else { return eprintln!("no weights; skipped") };
    let m = Model::parse(&blocked).unwrap();
    assert_eq!((m.lay.n_emb, m.lay.emb_cols), (4, 128));
    for sampling in [Sampling::GREEDY, Sampling { temp_q16: 52429, min_p_q16: 6554, seed: 7 }] {
        let a = generate_int(&whole, &[1], 256, sampling, &mut Packed);
        let b = generate_int(&blocked, &[1], 256, sampling, &mut Packed);
        assert_eq!(a.tokens, b.tokens);
    }
    // Each block is its own region, so a model in blocks can be cut between them.
    let lens = part_lens(&blocked, 120_000, 60_000).unwrap();
    assert!(lens.len() >= 4, "{lens:?}");
    let mut at = 0;
    let parts: Vec<&[u8]> = lens.iter().map(|&l| { let p = &blocked[at..at + l]; at += l; p }).collect();
    let split = generate_int_parts(&parts, &[1], 256, Sampling::GREEDY, &mut Reference);
    assert_eq!(split.tokens, generate_int(&whole, &[1], 256, Sampling::GREEDY, &mut Packed).tokens);
}
