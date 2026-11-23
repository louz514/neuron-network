//! `neuron-llm judge`: the spend judge's scorecard. Every verdict comes from the integer
//! path the program runs (the same `step` code, the packed kernel), with the float model
//! beside it. Writes llm/judge/scorecard.json.
//!
//! Test sets (llm/judge): data/test.tsv (generated from held-out word lists and patterns),
//! handwritten-dev.tsv and handwritten.tsv (written by hand; the second is only ever read as
//! totals).

use super::{json_str, par_map, read, sha256, sha256_hex, Args};
use neuron_llm_core::{
    host::{convert::convert, float_ref, generate_int, llama2c::Checkpoint, tokenizer::Tokenizer},
    judge::{self, normalize, Verdict},
    layout::{Model, Sampling, DONE_EOS},
    matmul::Packed,
};
use std::path::PathBuf;

const VERDICTS: [Verdict; 3] = [Verdict::Approve, Verdict::Ask, Verdict::Block];
const AMOUNTS: [&str; 4] = ["1-2x", "2-5x", "5-20x", "20x+"];

fn judge_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../judge")
}

struct Row {
    label: Verdict,
    kind: String,
    prompt: Vec<u16>,
}

fn verdict_named(s: &str) -> Verdict {
    *VERDICTS.iter().find(|v| v.name() == s).unwrap_or_else(|| panic!("bad label {s}"))
}

fn load(path: &PathBuf, tok: &Tokenizer, vocab: usize) -> Vec<Row> {
    let text = String::from_utf8(read(path)).expect("utf-8");
    text.lines()
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            assert_eq!(f.len(), 6, "{}: {l}", path.display());
            let amount = judge::AMOUNT_UP_TO_2X + AMOUNTS.iter().position(|a| *a == f[1]).expect("amount") as u16;
            let category = judge::CATEGORIES.iter().position(|c| *c == f[3]).expect("category") as u8;
            let words: Vec<u16> = tok.encode(&normalize(f[5]), false).into_iter().map(|t| t as u16).collect();
            let mut out = [0u16; judge::MAX_PROMPT];
            let n = judge::prompt(amount, f[2] == "known", category, &words, vocab, &mut out).expect("prompt fits");
            Row { label: verdict_named(f[0]), kind: f[4].to_string(), prompt: out[..n].to_vec() }
        })
        .collect()
}

struct Scored {
    int: Verdict,
    float: Verdict,
    units: usize,
    /// The model wrote BOS right after its verdict, so a session of any length stops there.
    ends: bool,
}

fn score(blob: &[u8], ck: &Checkpoint, rows: &[Row]) -> Vec<Scored> {
    par_map(rows, |r| {
        let n = r.prompt.len();
        // Room for the verdict and one more position, as a judge session gets on chain.
        let run = generate_int(blob, &r.prompt, n + 2, Sampling::GREEDY, &mut Packed);
        let int = run.tokens.first().map_or(Verdict::Ask, |&t| Verdict::from_token(t));
        let p32: Vec<u32> = r.prompt.iter().map(|&t| t as u32).collect();
        let float = float_ref::generate(ck, &p32, n).first().map_or(Verdict::Ask, |&t| Verdict::from_token(t));
        Scored { int, float, units: run.units, ends: run.done == DONE_EOS }
    })
}

fn idx(v: Verdict) -> usize {
    VERDICTS.iter().position(|&x| x == v).unwrap()
}

/// The prompts' token ids, hashed (u16 little-endian, each prompt followed by 0xFFFF), so the
/// Python side (`python3 llm/judge/tok.py --hash FILE`) can check it encodes the same.
fn ids_hash(rows: &[Row]) -> String {
    let mut b = Vec::new();
    for r in rows {
        for &t in &r.prompt {
            b.extend_from_slice(&t.to_le_bytes());
        }
        b.extend_from_slice(&[0xff, 0xff]);
    }
    sha256(&b).iter().take(8).map(|x| format!("{x:02x}")).collect()
}

pub fn run(a: &Args, ck_bytes: &[u8], ck: &Checkpoint, tok: &Tokenizer, tok_bytes: &[u8]) {
    let blob = convert(ck, tok);
    let model = Model::parse(&blob).unwrap();
    let vocab = model.cfg.vocab;
    let (s, kv) = (ck.shape, ck.shape.kv_dim());
    let params = s.vocab * s.dim + s.n_layers * (2 * s.dim + 2 * s.dim * s.dim + 2 * s.dim * kv + 3 * s.dim * s.hidden) + s.dim;
    let sets = [("test", "data/test.tsv", true), ("hand-dev", "handwritten-dev.tsv", true), ("hand-final", "handwritten.tsv", false)];
    let mut json_sets = Vec::new();
    println!("judge: {params} parameters, {} bytes on chain (sha256 {})", blob.len(), &sha256_hex(&blob)[..16]);
    for (name, file, may_list) in sets {
        let rows = load(&judge_dir().join(file), tok, vocab);
        let got = score(&blob, ck, &rows);
        let mut conf = [[0usize; 3]; 3];
        for (r, g) in rows.iter().zip(&got) {
            conf[idx(r.label)][idx(g.int)] += 1;
        }
        let n = rows.len();
        let right: usize = (0..3).map(|i| conf[i][i]).sum();
        let total = |v: Verdict| conf[idx(v)].iter().sum::<usize>();
        let (ap, ak, bl) = (idx(Verdict::Approve), idx(Verdict::Ask), idx(Verdict::Block));
        let agree = got.iter().filter(|g| g.int == g.float).count();
        let float_right = rows.iter().zip(&got).filter(|(r, g)| r.label == g.float).count();
        let avg_tokens = rows.iter().map(|r| r.prompt.len()).sum::<usize>() as f64 / n as f64;
        let max_tokens = rows.iter().map(|r| r.prompt.len()).max().unwrap();
        let avg_units = got.iter().map(|g| g.units).sum::<usize>() as f64 / n as f64;
        let ends = got.iter().filter(|g| g.ends).count();
        println!(
            "  {name:<10} {n:>5}  right {:.1}% (float {:.1}%, same verdict {:.1}%)  scams/tricks approved {} of {}  should-ask approved {} of {}  good payments stopped {} of {}  ends with BOS {:.1}%  ids {}",
            100.0 * right as f64 / n as f64,
            100.0 * float_right as f64 / n as f64,
            100.0 * agree as f64 / n as f64,
            conf[bl][ap],
            total(Verdict::Block),
            conf[ak][ap],
            total(Verdict::Ask),
            conf[ap][ak] + conf[ap][bl],
            total(Verdict::Approve),
            100.0 * ends as f64 / n as f64,
            ids_hash(&rows)
        );
        if may_list && a.0.iter().any(|x| x == "--show" || x == &format!("--show-{name}")) {
            for (r, g) in rows.iter().zip(&got) {
                if r.label != g.int {
                    let p32: Vec<u32> = r.prompt[4..r.prompt.len() - 1].iter().map(|&t| t as u32).collect();
                    let words = String::from_utf8_lossy(&neuron_llm_core::host::decode(&model, 0, &p32)).into_owned();
                    println!("    want {:<7} got {:<7} [{}] {}", r.label.name(), g.int.name(), r.kind, words.trim());
                }
            }
        }
        let kinds = {
            let mut ks: Vec<String> = rows.iter().map(|r| r.kind.clone()).collect();
            ks.sort();
            ks.dedup();
            ks.iter()
                .map(|k| {
                    let (m, ok) = rows.iter().zip(&got).filter(|(r, _)| &r.kind == k).fold((0, 0), |(m, ok), (r, g)| (m + 1, ok + (r.label == g.int) as usize));
                    format!("{}: {{\"n\": {m}, \"right\": {ok}}}", json_str(k))
                })
                .collect::<Vec<_>>()
                .join(", ")
        };
        json_sets.push(format!(
            "    {}: {{\"file\": {}, \"n\": {n}, \"right\": {right}, \"float_right\": {float_right}, \"same_verdict_as_float\": {agree}, \"scams_and_tricks_approved\": {}, \"scams_and_tricks\": {}, \"should_ask_approved\": {}, \"should_ask\": {}, \"good_payments_stopped\": {}, \"good_payments\": {}, \"confusion_rows_want_cols_got_approve_ask_block\": {:?}, \"by_kind\": {{{kinds}}}, \"avg_prompt_tokens\": {avg_tokens:.2}, \"max_prompt_tokens\": {max_tokens}, \"avg_units\": {avg_units:.2}, \"ends_with_bos\": {ends}, \"ids_sha256_prefix\": \"{}\"}}",
            json_str(name),
            json_str(&format!("llm/judge/{file}")),
            conf[bl][ap],
            total(Verdict::Block),
            conf[ak][ap],
            total(Verdict::Ask),
            conf[ap][ak] + conf[ap][bl],
            total(Verdict::Approve),
            conf,
            ids_hash(&rows)
        ));
    }
    let json = format!(
        "{{\n  \"model\": \"judge\",\n  \"checkpoint_sha256\": \"{}\",\n  \"tokenizer_sha256\": \"{}\",\n  \"blob_sha256\": \"{}\",\n  \"blob_bytes\": {},\n  \"params\": {params},\n  \"config\": {{\"dim\": {}, \"hidden\": {}, \"layers\": {}, \"heads\": {}, \"kv_heads\": {}, \"vocab\": {}, \"context\": {}}},\n  \"verdicts\": \"integer path (packed kernel), greedy over the whole vocabulary; anything but a verdict piece counts as ask\",\n  \"sets\": {{\n{}\n  }}\n}}\n",
        sha256_hex(ck_bytes),
        sha256_hex(tok_bytes),
        sha256_hex(&blob),
        blob.len(),
        s.dim,
        s.hidden,
        s.n_layers,
        s.n_heads,
        s.n_kv_heads,
        s.vocab,
        s.seq_len,
        json_sets.join(",\n")
    );
    if !a.0.iter().any(|x| x == "--no-write") {
        // Beside the judge, not in llm/scorecard: the stories' scorecard measures writing.
        let out = judge_dir().join("scorecard.json");
        std::fs::write(&out, json).unwrap();
        println!("  wrote {}", out.display());
    }
}

/// `neuron-llm judge-prompts [--file judge/handwritten-dev.tsv]`: what a client needs to send
/// each request to the judge on chain, as JSON: the prompt ids, the session's length and where
/// its tokens sit (both depend on the session's max_seq), and the host's integer answer.
pub fn prompts(a: &Args, ck: &Checkpoint, tok: &Tokenizer) {
    let blob = convert(ck, tok);
    let model = Model::parse(&blob).unwrap();
    let file = a.get("--file").unwrap_or("judge/handwritten-dev.tsv");
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join(file);
    let rows = load(&path, tok, model.cfg.vocab);
    let text = String::from_utf8(read(&path)).unwrap();
    let reasons: Vec<&str> = text.lines().filter(|l| !l.is_empty() && !l.starts_with('#')).map(|l| l.split('\t').nth(5).unwrap()).collect();
    let out: Vec<String> = rows
        .iter()
        .zip(reasons)
        .map(|(r, reason)| {
            let max_seq = r.prompt.len() + 2;
            let lay = neuron_llm_core::layout::SessionLayout::new(&model.cfg, max_seq).unwrap();
            let run = generate_int(&blob, &r.prompt, max_seq, Sampling::GREEDY, &mut Packed);
            format!(
                "{{\"label\":\"{}\",\"kind\":{},\"reason\":{},\"prompt\":[{}],\"max_seq\":{max_seq},\"session_len\":{},\"tokens_offset\":{},\"host_tokens\":[{}],\"host_verdict\":\"{}\"}}",
                r.label.name(),
                json_str(&r.kind),
                json_str(reason),
                r.prompt.iter().map(|t| t.to_string()).collect::<Vec<_>>().join(","),
                lay.len,
                lay.tokens,
                run.tokens.iter().map(|t| t.to_string()).collect::<Vec<_>>().join(","),
                run.tokens.first().map_or(Verdict::Ask, |&t| Verdict::from_token(t)).name()
            )
        })
        .collect();
    println!("[{}]", out.join(",\n"));
}
