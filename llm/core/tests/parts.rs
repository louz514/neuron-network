//! A model stored in parts runs exactly like the whole blob, and parts are only ever cut
//! between regions. Uses llm/weights (llm/fetch.sh); skipped if they aren't there.
#![cfg(feature = "host")]

use neuron_llm_core::{
    host::{convert::{convert, part_lens}, generate_int, generate_int_parts, llama2c::Checkpoint, tokenizer::Tokenizer},
    layout::{Error, Model, Sampling},
    matmul::{Packed, Reference},
};

fn blob() -> Option<Vec<u8>> {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../weights");
    let ck = Checkpoint::parse(&std::fs::read(dir.join("stories260K.bin")).ok()?).unwrap();
    let tok = Tokenizer::parse(&std::fs::read(dir.join("tok512.bin")).ok()?, ck.shape.vocab).unwrap();
    Some(convert(&ck, &tok))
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
