//! Deterministic, compact URL query-string codec for `LabConfig`.
//!
//! Format (version 1): `v=1` followed by every field as `key=value`, joined by `&`, in the
//! fixed order of [`FIELD_KEYS`]. Integers are decimal, booleans `0|1`, enums short codes,
//! floats the shortest round-trip decimal form, and the preset slug is percent-encoded
//! (RFC 3986 unreserved characters pass through).
//!
//! Decoding is strict: input longer than [`MAX_URL_BYTES`] is rejected before parsing; a
//! single leading `?` is allowed; `v=1` is required; unknown keys, duplicate keys, empty
//! segments, malformed percent escapes, invalid UTF-8, unparsable or non-finite numbers are
//! rejected; missing fields take `LabConfig::default()` values; and the final configuration is
//! always routed through `LabConfig::validate()`.

use crate::model::{FilterKind, KeyDistribution, LabConfig, LabError, UnderflowPolicy};
use std::collections::BTreeSet;
use std::fmt::Write as _;

/// Hard cap on encoded and accepted query-string length in bytes.
pub const MAX_URL_BYTES: usize = 2048;

/// Codec format version.
pub const URL_VERSION: &str = "1";

/// Field keys in canonical encoding order (after `v`).
pub const FIELD_KEYS: [&str; 28] = [
    "p", "s", "n", "ks", "kb", "vb", "d", "zt", "pw", "gw", "sw", "dw", "mr", "sl", "wu", "ff",
    "re", "up", "bp", "ci", "mt", "l0", "l1", "ts", "t", "f", "bk", "wal",
];

fn err(code: &str, msg: impl Into<String>) -> LabError {
    LabError::invalid(code, msg)
}

fn pct_encode(s: &str, out: &mut String) {
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn pct_decode(s: &str) -> Result<String, LabError> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let hi = bytes.get(i + 1).copied().and_then(hex_val);
                let lo = bytes.get(i + 2).copied().and_then(hex_val);
                match (hi, lo) {
                    (Some(h), Some(l)) => out.push((h << 4) | l),
                    _ => return Err(err("URL_BAD_ESCAPE", "malformed percent escape")),
                }
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| err("URL_BAD_UTF8", "decoded value is not valid UTF-8"))
}

fn dist_code(d: KeyDistribution) -> &'static str {
    match d {
        KeyDistribution::Uniform => "u",
        KeyDistribution::Zipfian => "z",
        KeyDistribution::Sequential => "s",
        KeyDistribution::RollingQueue => "q",
    }
}

fn filter_code(f: FilterKind) -> &'static str {
    match f {
        FilterKind::None => "n",
        FilterKind::Bloom => "b",
        FilterKind::Ribbon => "r",
    }
}

fn underflow_code(u: UnderflowPolicy) -> &'static str {
    match u {
        UnderflowPolicy::LazyRetention => "l",
        UnderflowPolicy::EagerMerge => "e",
    }
}

fn bool_code(b: bool) -> &'static str {
    if b {
        "1"
    } else {
        "0"
    }
}

/// Encode a validated configuration. Fails if the config is invalid or the result would
/// exceed [`MAX_URL_BYTES`].
pub fn encode(cfg: &LabConfig) -> Result<String, LabError> {
    cfg.validate()?;
    let mut out = String::with_capacity(256);
    out.push_str("v=");
    out.push_str(URL_VERSION);
    let mut push = |k: &str, v: &str| {
        out.push('&');
        out.push_str(k);
        out.push('=');
        out.push_str(v);
    };
    let mut slug = String::new();
    pct_encode(&cfg.preset_slug, &mut slug);
    push("p", &slug);
    push("s", &cfg.seed.to_string());
    push("n", &cfg.ops.to_string());
    push("ks", &cfg.key_space.to_string());
    push("kb", &cfg.key_bytes.to_string());
    push("vb", &cfg.value_bytes.to_string());
    push("d", dist_code(cfg.distribution));
    push("zt", &cfg.zipf_theta.to_string());
    push("pw", &cfg.put_weight.to_string());
    push("gw", &cfg.get_weight.to_string());
    push("sw", &cfg.scan_weight.to_string());
    push("dw", &cfg.delete_weight.to_string());
    push("mr", &cfg.missing_get_ratio.to_string());
    push("sl", &cfg.scan_limit.to_string());
    push("wu", &cfg.warmup_puts.to_string());
    push("ff", &cfg.fill_factor.to_string());
    push("re", bool_code(cfg.right_edge_split_opt));
    push("up", underflow_code(cfg.underflow_policy));
    push("bp", &cfg.buffer_pool_pages.to_string());
    push("ci", &cfg.checkpoint_interval.to_string());
    push("mt", &cfg.memtable_pages.to_string());
    push("l0", &cfg.l0_trigger.to_string());
    push("l1", &cfg.l1_budget_pages.to_string());
    push("ts", &cfg.target_sstable_pages.to_string());
    push("t", &cfg.size_ratio.to_string());
    push("f", filter_code(cfg.filter_kind));
    push("bk", &cfg.bits_per_key.to_string());
    push("wal", bool_code(cfg.wal_enabled));
    if out.len() > MAX_URL_BYTES {
        return Err(err(
            "URL_TOO_LONG",
            format!("encoded URL is {} bytes (max {MAX_URL_BYTES})", out.len()),
        ));
    }
    Ok(out)
}

fn parse_int<T: std::str::FromStr>(key: &str, v: &str) -> Result<T, LabError> {
    if v.is_empty() || !v.bytes().all(|b| b.is_ascii_digit()) {
        return Err(err(
            "URL_BAD_VALUE",
            format!("{key} must be an unsigned decimal integer"),
        ));
    }
    v.parse::<T>().map_err(|_| {
        err(
            "URL_BAD_VALUE",
            format!("{key} is out of range for its type"),
        )
    })
}

fn parse_f64(key: &str, v: &str) -> Result<f64, LabError> {
    // Only plain decimal / exponent syntax; rejects "inf", "NaN", "infinity" etc.
    let ok = !v.is_empty()
        && v.len() <= 400
        && v.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'+' | b'e' | b'E'));
    let x = if ok { v.parse::<f64>().ok() } else { None };
    match x {
        Some(x) if x.is_finite() => Ok(x),
        _ => Err(err(
            "URL_BAD_FLOAT",
            format!("{key} must be a finite decimal number"),
        )),
    }
}

fn parse_bool(key: &str, v: &str) -> Result<bool, LabError> {
    match v {
        "0" => Ok(false),
        "1" => Ok(true),
        _ => Err(err("URL_BAD_VALUE", format!("{key} must be 0 or 1"))),
    }
}

fn parse_code<T: Copy>(key: &str, v: &str, table: &[(&str, T)]) -> Result<T, LabError> {
    table
        .iter()
        .find(|(c, _)| *c == v)
        .map(|(_, t)| *t)
        .ok_or_else(|| err("URL_BAD_VALUE", format!("{key} has an unknown code")))
}

/// Decode a query string (optionally prefixed by `?`) into a validated configuration.
pub fn decode(query: &str) -> Result<LabConfig, LabError> {
    if query.len() > MAX_URL_BYTES {
        return Err(err(
            "URL_TOO_LONG",
            format!("URL is {} bytes (max {MAX_URL_BYTES})", query.len()),
        ));
    }
    let q = query.strip_prefix('?').unwrap_or(query);
    if q.is_empty() {
        return Err(err("URL_VERSION", "missing v=1"));
    }
    let mut cfg = LabConfig::default();
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    let mut version_ok = false;
    for seg in q.split('&') {
        if seg.is_empty() {
            return Err(err("URL_EMPTY_SEGMENT", "empty query segment"));
        }
        let (k, raw) = seg
            .split_once('=')
            .ok_or_else(|| err("URL_MISSING_VALUE", "query segment without '='"))?;
        if k != "v" && !FIELD_KEYS.contains(&k) {
            let shown: String = k.chars().take(16).collect();
            return Err(err("URL_UNKNOWN_KEY", format!("unknown key '{shown}'")));
        }
        if !seen.insert(k) {
            return Err(err("URL_DUPLICATE_KEY", format!("duplicate key '{k}'")));
        }
        let v = pct_decode(raw)?;
        let v = v.as_str();
        match k {
            "v" => {
                if v != URL_VERSION {
                    return Err(err("URL_VERSION", "unsupported URL version"));
                }
                version_ok = true;
            }
            "p" => cfg.preset_slug = v.to_string(),
            "s" => cfg.seed = parse_int(k, v)?,
            "n" => cfg.ops = parse_int(k, v)?,
            "ks" => cfg.key_space = parse_int(k, v)?,
            "kb" => cfg.key_bytes = parse_int(k, v)?,
            "vb" => cfg.value_bytes = parse_int(k, v)?,
            "d" => {
                cfg.distribution = parse_code(
                    k,
                    v,
                    &[
                        ("u", KeyDistribution::Uniform),
                        ("z", KeyDistribution::Zipfian),
                        ("s", KeyDistribution::Sequential),
                        ("q", KeyDistribution::RollingQueue),
                    ],
                )?
            }
            "zt" => cfg.zipf_theta = parse_f64(k, v)?,
            "pw" => cfg.put_weight = parse_f64(k, v)?,
            "gw" => cfg.get_weight = parse_f64(k, v)?,
            "sw" => cfg.scan_weight = parse_f64(k, v)?,
            "dw" => cfg.delete_weight = parse_f64(k, v)?,
            "mr" => cfg.missing_get_ratio = parse_f64(k, v)?,
            "sl" => cfg.scan_limit = parse_int(k, v)?,
            "wu" => cfg.warmup_puts = parse_int(k, v)?,
            "ff" => cfg.fill_factor = parse_int(k, v)?,
            "re" => cfg.right_edge_split_opt = parse_bool(k, v)?,
            "up" => {
                cfg.underflow_policy = parse_code(
                    k,
                    v,
                    &[
                        ("l", UnderflowPolicy::LazyRetention),
                        ("e", UnderflowPolicy::EagerMerge),
                    ],
                )?
            }
            "bp" => cfg.buffer_pool_pages = parse_int(k, v)?,
            "ci" => cfg.checkpoint_interval = parse_int(k, v)?,
            "mt" => cfg.memtable_pages = parse_int(k, v)?,
            "l0" => cfg.l0_trigger = parse_int(k, v)?,
            "l1" => cfg.l1_budget_pages = parse_int(k, v)?,
            "ts" => cfg.target_sstable_pages = parse_int(k, v)?,
            "t" => cfg.size_ratio = parse_int(k, v)?,
            "f" => {
                cfg.filter_kind = parse_code(
                    k,
                    v,
                    &[
                        ("n", FilterKind::None),
                        ("b", FilterKind::Bloom),
                        ("r", FilterKind::Ribbon),
                    ],
                )?
            }
            "bk" => cfg.bits_per_key = parse_int(k, v)?,
            "wal" => cfg.wal_enabled = parse_bool(k, v)?,
            _ => return Err(err("URL_UNKNOWN_KEY", "unknown key")),
        }
    }
    if !version_ok {
        return Err(err("URL_VERSION", "missing v=1"));
    }
    cfg.validate()?;
    Ok(cfg)
}
