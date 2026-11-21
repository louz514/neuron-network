//! neuron-llm: host tools for the on-chain LLM.
//!
//!   neuron-llm float   [--prompt TEXT] [--steps N]          float32 reference (llama2.c run.c)
//!   neuron-llm convert [--out FILE]                         checkpoint → on-chain int8 blob
//!   neuron-llm int     [--prompt TEXT] [--steps N] [--kernel ref|packed]
//!                      [--temp T --min-p P --seed S]        the integer path the program runs
//!   neuron-llm compare [--prompt TEXT] [--steps N]          where float and integer diverge
//!
//! Defaults read llm/weights/stories260K.bin and tok512.bin (see llm/fetch.sh).

use neuron_llm_core::{
    host::{convert::convert, decode, float_ref, generate_int, llama2c::Checkpoint, tokenizer::Tokenizer},
    layout::{Model, Sampling},
    matmul::{Packed, Reference},
};
use std::{path::PathBuf, time::Instant};

fn weights(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../weights").join(name)
}

fn read(path: &PathBuf) -> Vec<u8> {
    std::fs::read(path).unwrap_or_else(|e| panic!("{}: {e} (run llm/fetch.sh)", path.display()))
}

struct Args(Vec<String>);
impl Args {
    fn get(&self, flag: &str) -> Option<&str> {
        self.0.iter().position(|a| a == flag).and_then(|i| self.0.get(i + 1)).map(|s| s.as_str())
    }
    fn num<T: std::str::FromStr>(&self, flag: &str, default: T) -> T {
        self.get(flag).map(|v| v.parse().unwrap_or_else(|_| panic!("bad {flag}"))).unwrap_or(default)
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    // Small, dependency-free SHA-256 for printing the model fingerprint.
    let k: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut msg = bytes.to_vec();
    let bits = (bytes.len() as u64) * 8;
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bits.to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(chunk[i * 4..i * 4 + 4].try_into().unwrap());
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let mut v = h;
        for i in 0..64 {
            let s1 = v[4].rotate_right(6) ^ v[4].rotate_right(11) ^ v[4].rotate_right(25);
            let ch = (v[4] & v[5]) ^ (!v[4] & v[6]);
            let t1 = v[7].wrapping_add(s1).wrapping_add(ch).wrapping_add(k[i]).wrapping_add(w[i]);
            let s0 = v[0].rotate_right(2) ^ v[0].rotate_right(13) ^ v[0].rotate_right(22);
            let maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
            let t2 = s0.wrapping_add(maj);
            v = [t1.wrapping_add(t2), v[0], v[1], v[2], v[3].wrapping_add(t1), v[4], v[5], v[6]];
        }
        for i in 0..8 {
            h[i] = h[i].wrapping_add(v[i]);
        }
    }
    h.iter().map(|x| format!("{x:08x}")).collect()
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let cmd = argv.first().cloned().unwrap_or_default();
    let a = Args(argv);
    let ck = Checkpoint::parse(&read(&weights("stories260K.bin"))).expect("checkpoint");
    let tok = Tokenizer::parse(&read(&weights("tok512.bin")), ck.shape.vocab).expect("tokenizer");
    let prompt_text = a.get("--prompt").unwrap_or("");
    let prompt = tok.encode(prompt_text, true);
    let steps: usize = a.num("--steps", 256);

    match cmd.as_str() {
        "float" => {
            let out = float_ref::generate(&ck, &prompt, steps);
            let blob = convert(&ck, &tok);
            let model = Model::parse(&blob).unwrap();
            let last = *prompt.last().unwrap();
            print!("{prompt_text}{}", String::from_utf8_lossy(&decode(&model, last, &out)));
            println!();
        }
        "convert" => {
            let out = a.get("--out").map(PathBuf::from).unwrap_or_else(|| weights("stories260K.nllm"));
            let blob = convert(&ck, &tok);
            Model::parse(&blob).expect("converted blob parses");
            std::fs::write(&out, &blob).unwrap();
            println!("{} ({} bytes) sha256 {}", out.display(), blob.len(), sha256_hex(&blob));
        }
        "int" | "compare" => {
            let blob = convert(&ck, &tok);
            let model = Model::parse(&blob).unwrap();
            let p16: Vec<u16> = prompt.iter().map(|&t| t as u16).collect();
            let sampling = Sampling {
                temp_q16: (a.num::<f64>("--temp", 0.0) * 65536.0).round() as u32,
                min_p_q16: (a.num::<f64>("--min-p", 0.0) * 65536.0).round() as u32,
                seed: a.num("--seed", 1u64),
            };
            let t0 = Instant::now();
            let run = match a.get("--kernel").unwrap_or("ref") {
                "packed" => generate_int(&blob, &p16, steps, sampling, &mut Packed),
                _ => generate_int(&blob, &p16, steps, sampling, &mut Reference),
            };
            let dt = t0.elapsed();
            let last = *prompt.last().unwrap();
            if cmd == "int" {
                print!("{prompt_text}{}", String::from_utf8_lossy(&decode(&model, last, &run.tokens)));
                println!();
                eprintln!("{} tokens, {} units, stop={}, {:.1} ms", run.tokens.len(), run.units, run.done, dt.as_secs_f64() * 1e3);
            } else {
                let float = float_ref::generate(&ck, &prompt, steps);
                let same = float.iter().zip(&run.tokens).take_while(|(a, b)| a == b).count();
                println!("float {} tokens, int {} tokens, identical for the first {same}", float.len(), run.tokens.len());
                let show = |t: &[u32]| String::from_utf8_lossy(&decode(&model, last, t)).replace('\n', " / ");
                println!("float: {}", show(&float[..float.len().min(same + 12)]));
                println!("int:   {}", show(&run.tokens[..run.tokens.len().min(same + 12)]));
            }
        }
        "pieces" => {
            // The generated tokens as a JSON array of strings (for the site's replay).
            let blob = convert(&ck, &tok);
            let model = Model::parse(&blob).unwrap();
            let p16: Vec<u16> = prompt.iter().map(|&t| t as u16).collect();
            let run = generate_int(&blob, &p16, steps, Sampling::GREEDY, &mut Packed);
            let mut prev = *prompt.last().unwrap();
            let parts: Vec<String> = run
                .tokens
                .iter()
                .map(|&t| {
                    let s = String::from_utf8_lossy(&decode(&model, prev, &[t])).into_owned();
                    prev = t;
                    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n"))
                })
                .collect();
            println!("[{}]", parts.join(","));
        }
        "client-info" => {
            // What a client needs to drive the program: the converted blob (written next to
            // the weights), session size and token offset, prompt tokens, and the vocabulary.
            let blob = convert(&ck, &tok);
            let model = Model::parse(&blob).unwrap();
            let out = weights("stories260K.nllm");
            std::fs::write(&out, &blob).unwrap();
            let lay = neuron_llm_core::layout::SessionLayout::new(&model.cfg, steps).expect("--steps fits the model's context");
            // Pieces as raw bytes: some are single bytes of a multi-byte character.
            let vocab: Vec<String> = (0..model.cfg.vocab as u32)
                .map(|t| format!("[{}]", model.piece(t).iter().map(|b| b.to_string()).collect::<Vec<_>>().join(",")))
                .collect();
            let prompt_ids: Vec<String> = prompt.iter().map(|t| t.to_string()).collect();
            // The tokenizer's own pieces and merge scores (byte tokens still as "<0xAB>"), so a
            // client can encode text exactly like llama2.c.
            let raw: Vec<String> = tok.pieces.iter().map(|p| format!("[{}]", p.iter().map(|b| b.to_string()).collect::<Vec<_>>().join(","))).collect();
            let scores: Vec<String> = tok.scores.iter().map(|s| format!("{s:?}")).collect();
            println!(
                "{{\"blob\":\"{}\",\"blob_len\":{},\"sha256\":\"{}\",\"max_seq\":{},\"session_len\":{},\"tokens_offset\":{},\"bos\":{},\"prompt\":[{}],\"tok_pieces\":[{}],\"tok_scores\":[{}],\"vocab\":[{}]}}",
                out.display(),
                blob.len(),
                sha256_hex(&blob),
                steps,
                lay.len,
                lay.tokens,
                model.cfg.bos,
                prompt_ids.join(","),
                raw.join(","),
                scores.join(","),
                vocab.join(",")
            );
        }
        _ => eprintln!("usage: neuron-llm float|convert|int|compare|pieces|client-info [--prompt TEXT] [--steps N]"),
    }
}
