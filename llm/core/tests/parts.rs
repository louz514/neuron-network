//! A model stored in parts runs exactly like the whole blob, and parts are only ever cut
//! between regions. Uses llm/weights (llm/fetch.sh); skipped if they aren't there.
#![cfg(feature = "host")]

use neuron_llm_core::{
    host::{convert::{convert, convert_with, part_lens, part_lens_by_region, part_lens_by_unit}, generate_int, generate_int_parts, llama2c::Checkpoint, tokenizer::Tokenizer},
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

/// The big-model splitter cuts only between whole units: a classifier block keeps its weights
/// and both scale tables together, so a token's embedding comes from one part, and every
/// unit's regions (`unit_regions`) are each inside one part.
#[test]
fn units_are_never_split_across_parts() {
    let Some(blocked) = blob_with(Some(256)) else { return eprintln!("no weights; skipped") };
    let m = Model::parse(&blocked).unwrap();
    assert_eq!(m.lay.n_emb, 2);
    // One layer is ~41 KB and a block ~17 KB: at a cap of 60,000 both are big (a quarter of
    // the cap or more), so each gets its own part.
    let lens = part_lens_by_region(&blocked, 60_000).unwrap();
    let mut starts = vec![0usize];
    for l in &lens {
        starts.push(starts.last().unwrap() + l);
    }
    let part_of = |at: usize, len: usize| -> Option<usize> { (0..lens.len()).find(|&i| at >= starts[i] && at + len <= starts[i + 1]) };
    assert_eq!(lens[0], neuron_llm_core::layout::MODEL_HEADER, "the header goes alone");
    for b in 0..m.lay.n_emb {
        let e = m.lay.emb_block(b);
        let whole = part_of(e.w, e.s + e.n * 4 - e.w).unwrap_or_else(|| panic!("block {b} split: {lens:?}"));
        assert!((0..m.cfg.n_layers).all(|l| part_of(m.lay.layer_base(l), 1) != Some(whole)));
    }
    let layer_parts: Vec<usize> = (0..m.cfg.n_layers).map(|l| part_of(m.lay.layer_base(l), m.lay.layer_stride).unwrap()).collect();
    assert!(layer_parts.windows(2).all(|w| w[0] != w[1]), "each layer alone: {layer_parts:?}");
    for layer in 0..=m.cfg.n_layers {
        for tok in [0u32, 255, 256, 511] {
            for r in m.lay.unit_regions(&m.cfg, layer, true, tok) {
                assert!(part_of(r.0, r.1).is_some(), "unit {layer} region {r:?} crosses a cut");
            }
        }
    }
}

/// Where each part of `lens` starts, and where the last one ends.
fn starts_of(lens: &[usize]) -> Vec<usize> {
    let mut starts = vec![0usize];
    for l in lens {
        starts.push(starts.last().unwrap() + l);
    }
    starts
}

/// A unit that fits no ordinary part gets a part of its own when one unit may be bigger (a
/// chain with room for big models), and nothing else grows: every other part keeps to the
/// ordinary size, and the parts together still run as the whole model does.
#[test]
fn a_unit_over_the_cap_gets_a_part_of_its_own() {
    let Some(blocked) = blob_with(Some(256)) else { return eprintln!("no weights; skipped") };
    let m = Model::parse(&blocked).unwrap();
    let (stride, n) = (m.lay.layer_stride, m.cfg.n_layers);
    // One layer is ~41 KB: at a cap of 30,000 it fits no part.
    let cap = 30_000;
    assert!(stride > cap && stride < 60_000, "{stride}");
    assert!(part_lens_by_region(&blocked, cap).unwrap_err().contains("doesn't fit"));
    assert!(part_lens_by_unit(&blocked, cap, stride - 1).unwrap_err().contains("doesn't fit"), "nor under its own size");
    let lens = part_lens_by_unit(&blocked, cap, 60_000).unwrap();
    assert_eq!(lens.iter().sum::<usize>(), blocked.len());
    let starts = starts_of(&lens);
    // Each layer is a part of its own; no other part is over the ordinary cap.
    let layer_parts: Vec<usize> = (0..n).map(|l| (0..lens.len()).find(|&i| starts[i] == m.lay.layer_base(l)).unwrap_or_else(|| panic!("layer {l} doesn't start a part: {lens:?}"))).collect();
    for (l, &i) in layer_parts.iter().enumerate() {
        let next = if l + 1 < n { m.lay.layer_base(l + 1) } else { m.lay.rms_final };
        assert_eq!(starts[i + 1], next, "layer {l} shares its part");
        assert!(lens[i] > cap && lens[i] <= 60_000);
    }
    for i in (0..lens.len()).filter(|i| !layer_parts.contains(i)) {
        assert!(lens[i] <= cap, "part {i} is {} bytes: {lens:?}", lens[i]);
    }
    let parts: Vec<&[u8]> = (0..lens.len()).map(|i| &blocked[starts[i]..starts[i + 1]]).collect();
    assert_eq!(generate_int_parts(&parts, &[1], 256, Sampling::GREEDY, &mut Reference).tokens, generate_int(&blocked, &[1], 256, Sampling::GREEDY, &mut Reference).tokens);
    // With room for every unit as it is, the cut is the ordinary one.
    assert_eq!(part_lens_by_unit(&blocked, 60_000, 120_000).unwrap(), part_lens_by_region(&blocked, 60_000).unwrap());
}

/// A layer whose part isn't at hand can be named instead (the rollup reads such a part in
/// place): its unit is ready as long as everything else it reads is here. Only a layer's own
/// weights can be reached this way, and a named part can't overlap what's already there.
#[test]
fn a_layer_can_be_in_a_part_that_is_only_named() {
    use neuron_llm_core::layout::{RemotePart, RemoteWeights};
    let Some(blocked) = blob_with(Some(256)) else { return eprintln!("no weights; skipped") };
    let whole = Model::parse(&blocked).unwrap();
    let (lay, n) = (whole.lay, whole.cfg.n_layers);
    let lens = part_lens_by_region(&blocked, 60_000).unwrap();
    let starts = starts_of(&lens);
    let part = |i: usize| (starts[i], &blocked[starts[i]..starts[i + 1]]);
    let part_at = |at: usize| (0..lens.len()).find(|&i| at >= starts[i] && at < starts[i + 1]).unwrap();
    let layer_parts: Vec<usize> = (0..n).map(|l| part_at(lay.layer_base(l))).collect();
    let named = |i: usize, handle: u8| RemotePart { start: starts[i], len: lens[i], handle: [handle; 32], skip: 48 };

    // Everything but the layers is here.
    let mut m = Model::parse_present((0..lens.len()).filter(|i| !layer_parts.contains(i)).map(part).collect(), blocked.len()).unwrap();
    assert!(!m.has_unit(0, false, 1) && m.remote_layer(0).is_none());
    m.add_remote(named(layer_parts[0], 7)).unwrap();
    assert!(m.has_unit(0, false, 1));
    // Where the layer's weights are: in the named account, after the 48 bytes it skips.
    assert_eq!(m.remote_layer(0), Some(RemoteWeights { handle: [7; 32], offset: 48 + lay.layer_base(0) - starts[layer_parts[0]] }));
    assert!(!m.has_unit(1, false, 1) && m.remote_layer(1).is_none(), "only the layer that was named");
    assert!(m.has_unit(n, true, 0), "the classifier is here");
    // Not twice, not over a part that's here, not past the end, not empty.
    assert!(m.add_remote(named(layer_parts[0], 8)).is_err());
    assert!(m.add_remote(named(part_at(lay.rms_final), 8)).is_err());
    assert!(m.add_remote(RemotePart { start: blocked.len() - 8, len: 16, handle: [8; 32], skip: 48 }).is_err());
    assert!(m.add_remote(RemotePart { start: starts[layer_parts[1]], len: 0, handle: [8; 32], skip: 48 }).is_err());
    m.add_remote(named(layer_parts[1], 9)).unwrap();
    assert!(m.has_unit(1, false, 1));

    // The classifier's weights are read as bytes: naming their part doesn't make the unit
    // ready, and neither does naming the part with a token's embedding.
    let classifier = part_at(lay.rms_final);
    let mut m = Model::parse_present((0..lens.len()).filter(|&i| i != classifier).map(part).collect(), blocked.len()).unwrap();
    m.add_remote(named(classifier, 7)).unwrap();
    assert!(!m.has_unit(n, true, 0));
    assert!(!m.has_unit(0, false, 1), "token 1's embedding is in the named part");
    assert!(m.has_unit(1, false, 1), "a layer that is here still runs");
}
