//! Small helpers: encodings, paths, keypairs, time, environment expansion and
//! credential redaction.

use {
    anyhow::{anyhow, bail, Context, Result},
    solana_keypair::Keypair,
    std::{
        path::{Path, PathBuf},
        time::{SystemTime, UNIX_EPOCH},
    },
};

pub fn now_unix() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

pub fn parse_hex32(s: &str) -> Result<[u8; 32]> {
    let bytes = hex::decode(s).with_context(|| format!("not hex: {s}"))?;
    bytes.try_into().map_err(|_| anyhow!("expected 32 bytes of hex: {s}"))
}

pub fn b64(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

pub fn unb64(s: &str) -> Result<Vec<u8>, base64::DecodeError> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s)
}

/// `~/x` → `$HOME/x`; relative paths are taken relative to `base`.
pub fn resolve_path(base: &Path, path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    if path.is_absolute() {
        normalize(path)
    } else {
        normalize(&base.join(path))
    }
}

/// Drop `.` and resolve `..` lexically (`a/b/../c` → `a/c`), for readable paths.
fn normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir if matches!(out.components().next_back(), Some(Component::Normal(_))) => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn read_keypair(path: &Path) -> Result<Keypair> {
    solana_keypair::read_keypair_file(path).map_err(|e| anyhow!("reading keypair {}: {e}", path.display()))
}

/// Replace every `${NAME}` with the environment variable `NAME` (unset is an error).
/// Errors name the variable, never the surrounding text, which may hold secrets.
pub fn expand_env(s: &str) -> Result<String> {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else { bail!("unterminated `${{` (expected `${{NAME}}`)") };
        let name = &after[..end];
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            bail!("invalid environment variable reference `${{{name}}}`");
        }
        let value = std::env::var(name).map_err(|_| anyhow!("environment variable {name} is not set"))?;
        out.push_str(&value);
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

pub fn expand_env_path(path: &Path) -> Result<PathBuf> {
    Ok(PathBuf::from(expand_env(&path.to_string_lossy())?))
}

const REDACTED: &str = "***";
/// Path segments at least this long that look like tokens are treated as API keys
/// (`/v2/<key>`, `https://x.quiknode.pro/<token>/`).
const MIN_PATH_TOKEN_LEN: usize = 16;

fn is_path_token(segment: &str) -> bool {
    segment.len() >= MIN_PATH_TOKEN_LEN && segment.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// `url` with its credentials replaced by `***`: userinfo, every query value, long
/// token-like path segments, and the fragment. Scheme, host, port, short path
/// segments and query keys stay, so logs still say where requests went.
pub fn redact_url(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(mut u) if u.has_host() => {
            if !u.username().is_empty() || u.password().is_some() {
                let _ = u.set_password(None);
                let _ = u.set_username(REDACTED);
            }
            if u.query().is_some() {
                let keys: Vec<String> = u.query_pairs().map(|(k, _)| k.into_owned()).collect();
                let query = keys.iter().map(|k| format!("{k}={REDACTED}")).collect::<Vec<_>>().join("&");
                u.set_query(if query.is_empty() { None } else { Some(&query) });
            }
            let path: Vec<String> = u
                .path_segments()
                .map(|s| s.map(|seg| if is_path_token(seg) { REDACTED.to_string() } else { seg.to_string() }).collect())
                .unwrap_or_default();
            if !path.is_empty() {
                u.set_path(&path.join("/"));
            }
            u.set_fragment(None);
            // `Url` percent-encodes `*` in userinfo; keep the marker readable.
            u.to_string().replace("%2A%2A%2A", REDACTED)
        }
        // Not parseable: keep only what precedes any userinfo, path or query.
        _ => {
            let scheme_end = url.find("://").map(|i| i + 3).unwrap_or(0);
            let rest = &url[scheme_end..];
            let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            let host = &rest[..host_end];
            let host = host.rsplit('@').next().unwrap_or(host);
            let tail = if host_end < rest.len() { format!("/{REDACTED}") } else { String::new() };
            format!("{}{host}{tail}", &url[..scheme_end])
        }
    }
}

/// Removes credentials from text before it is logged or printed: every URL in it is
/// redacted (`redact_url`), and every known secret (the pieces of the configured
/// URLs, header values) is replaced wherever it appears, e.g. inside client errors.
#[derive(Debug, Clone, Default)]
pub struct Redactor {
    secrets: Vec<String>,
}

impl Redactor {
    pub fn new<'a>(urls: impl IntoIterator<Item = &'a str>, secrets: impl IntoIterator<Item = String>) -> Self {
        let mut all: Vec<String> = secrets.into_iter().collect();
        for url in urls {
            if let Ok(u) = url::Url::parse(url) {
                all.push(u.username().to_string());
                all.extend(u.password().map(str::to_string));
                all.extend(u.query_pairs().map(|(_, v)| v.into_owned()));
                if let Some(segments) = u.path_segments() {
                    all.extend(segments.filter(|s| is_path_token(s)).map(str::to_string));
                }
            }
        }
        // Too short to be a credential, and would mangle unrelated text.
        all.retain(|s| s.len() >= 4);
        all.sort_by_key(|s| std::cmp::Reverse(s.len()));
        all.dedup();
        Redactor { secrets: all }
    }

    pub fn redact(&self, text: &str) -> String {
        let mut out = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(start) = ["https://", "http://", "wss://", "ws://"].iter().filter_map(|p| rest.find(p)).min() {
            out.push_str(&rest[..start]);
            let len = rest[start..]
                .find(|c: char| c.is_whitespace() || matches!(c, ')' | '(' | '"' | '\'' | '<' | '>' | '[' | ']' | '{' | '}' | ','))
                .unwrap_or(rest.len() - start);
            out.push_str(&redact_url(&rest[start..start + len]));
            rest = &rest[start + len..];
        }
        out.push_str(rest);
        for secret in &self.secrets {
            if out.contains(secret.as_str()) {
                out = out.replace(secret.as_str(), REDACTED);
            }
        }
        out
    }
}

/// Compare secrets without an early exit on the first differing byte.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_provider_urls() {
        // Query-string keys (Helius), path keys (Alchemy, QuickNode), userinfo.
        assert_eq!(
            redact_url("https://mainnet.helius-rpc.com/?api-key=0f2c9e4a-1b2c-4d5e-8f90-123456789abc"),
            "https://mainnet.helius-rpc.com/?api-key=***"
        );
        assert_eq!(
            redact_url("https://solana-mainnet.g.alchemy.com/v2/AbCdEf0123456789AbCdEf0123456789"),
            "https://solana-mainnet.g.alchemy.com/v2/***"
        );
        assert_eq!(
            redact_url("https://late-wild-sun.solana-mainnet.quiknode.pro/0123456789abcdef0123456789abcdef/"),
            "https://late-wild-sun.solana-mainnet.quiknode.pro/***/"
        );
        assert_eq!(redact_url("https://user:hunter2hunter2@rpc.example.com:8899/x?a=1&b=2#frag"), "https://***@rpc.example.com:8899/x?a=***&b=***");
        // Nothing secret: unchanged.
        assert_eq!(redact_url("http://127.0.0.1:8899"), "http://127.0.0.1:8899/");
        assert_eq!(redact_url("https://api.devnet.solana.com/"), "https://api.devnet.solana.com/");
    }

    #[test]
    fn redacts_urls_and_known_secrets_inside_text() {
        let url = "https://mainnet.helius-rpc.com/?api-key=SECRET-KEY-1234";
        let r = Redactor::new([url], ["header-token-5678".to_string()]);
        let error = format!("error sending request for url ({url}): connection refused");
        let redacted = r.redact(&error);
        assert_eq!(redacted, "error sending request for url (https://mainnet.helius-rpc.com/?api-key=***): connection refused");
        // The key on its own (e.g. echoed in a provider's error body), and header values.
        assert_eq!(r.redact("bad key SECRET-KEY-1234; header-token-5678"), "bad key ***; ***");
        assert_eq!(r.redact("RPC response error -32002: custom program error: 0x1776"), "RPC response error -32002: custom program error: 0x1776");
        for s in [&error, url] {
            assert!(!r.redact(s).contains("SECRET-KEY-1234"));
        }
    }

    #[test]
    fn expands_environment_variables() {
        std::env::set_var("NEURON_TEST_EXPAND_KEY", "k3y");
        assert_eq!(expand_env("https://x/?api-key=${NEURON_TEST_EXPAND_KEY}&n=1").unwrap(), "https://x/?api-key=k3y&n=1");
        assert_eq!(expand_env("no variables").unwrap(), "no variables");
        let err = expand_env("${NEURON_TEST_UNSET_VARIABLE_XYZ}").unwrap_err().to_string();
        assert!(err.contains("NEURON_TEST_UNSET_VARIABLE_XYZ is not set"), "{err}");
        assert!(expand_env("https://x/?k=${OPEN").is_err());
        assert!(expand_env("${bad name}").is_err());
    }

    #[test]
    fn constant_time_comparison() {
        assert!(constant_time_eq(b"token", b"token"));
        assert!(!constant_time_eq(b"token", b"tokeN"));
        assert!(!constant_time_eq(b"token", b"token2"));
    }
}
