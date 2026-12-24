#![deny(unsafe_code)]

//! Zero-import WebAssembly C-ABI bridge for `storage-core`.
//!
//! # ABI
//!
//! * `alloc(len) -> ptr` reserves `1..=1 MiB` bytes for host input (0 on refusal).
//! * `dealloc(ptr, len) -> code` frees a buffer previously returned by `alloc` or by any
//!   `lab_*` export. Every live buffer is tracked in a `BTreeMap<usize, _>` registry keyed by
//!   address, so unknown pointers, wrong lengths, and double frees are rejected with a non-zero
//!   code and never reach the allocator.
//! * `lab_*` exports return a packed `u64` `(ptr << 32) | len` describing a UTF-8 JSON buffer
//!   owned by the host (free it with `dealloc`). Successes are `{"ok":true,"data":...}` and
//!   failures `{"ok":false,"error":{"code":...,"message":...}}`. A return of `0` means the
//!   module could not represent the response or the host already holds the maximum number
//!   ([`MAX_OUTSTANDING_RESPONSES`]) or bytes ([`MAX_OUTSTANDING_RESPONSE_BYTES`]) of unfreed
//!   response buffers; such a call does no work and allocates nothing.
//! * Input ranges passed to `lab_*` exports must lie inside one live tracked buffer; they stay
//!   owned by the host.

use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Mutex;
use storage_core::{LabConfig, LabError};

/// Maximum size of a single host `alloc` request.
pub const MAX_ALLOC_BYTES: usize = 1 << 20;
/// Maximum total bytes of outstanding host `alloc` buffers.
pub const MAX_OUTSTANDING_HOST_BYTES: usize = 2 << 20;
/// Maximum number of outstanding host `alloc` buffers.
pub const MAX_OUTSTANDING_HOST_ALLOCS: usize = 64;
/// Maximum number of response buffers the host may hold without freeing them.
pub const MAX_OUTSTANDING_RESPONSES: usize = 16;
/// Maximum total bytes of response buffers the host may hold without freeing them. The largest
/// valid response (a three-engine run) is about 0.5 MiB; with the 2 MiB host-input cap and the
/// peak working set of a run this keeps the module well inside its 32 MiB linear memory.
pub const MAX_OUTSTANDING_RESPONSE_BYTES: usize = 4 << 20;

/// `dealloc` result codes.
pub const DEALLOC_OK: u32 = 0;
pub const DEALLOC_UNKNOWN_PTR: u32 = 1;
pub const DEALLOC_LEN_MISMATCH: u32 = 2;

#[derive(Debug, Clone, Copy)]
struct Entry {
    len: usize,
    host: bool,
}

struct Registry {
    live: BTreeMap<usize, Entry>,
    host_bytes: usize,
    host_count: usize,
    response_bytes: usize,
    response_count: usize,
}

static REGISTRY: Mutex<Registry> = Mutex::new(Registry {
    live: BTreeMap::new(),
    host_bytes: 0,
    host_count: 0,
    response_bytes: 0,
    response_count: 0,
});

fn registry() -> std::sync::MutexGuard<'static, Registry> {
    REGISTRY.lock().unwrap_or_else(|p| p.into_inner())
}

/// Leak `bytes` into a tracked raw buffer; returns its address.
fn register(bytes: Box<[u8]>, host: bool) -> usize {
    let len = bytes.len();
    let ptr = Box::into_raw(bytes) as *mut u8 as usize;
    let mut reg = registry();
    reg.live.insert(ptr, Entry { len, host });
    if host {
        reg.host_bytes += len;
        reg.host_count += 1;
    } else {
        reg.response_bytes += len;
        reg.response_count += 1;
    }
    ptr
}

/// `true` when the host already holds [`MAX_OUTSTANDING_RESPONSES`] unfreed responses.
fn responses_full() -> bool {
    registry().response_count >= MAX_OUTSTANDING_RESPONSES
}

fn alloc_impl(len: usize) -> usize {
    if len == 0 || len > MAX_ALLOC_BYTES {
        return 0;
    }
    {
        let reg = registry();
        if reg.host_count >= MAX_OUTSTANDING_HOST_ALLOCS
            || reg.host_bytes + len > MAX_OUTSTANDING_HOST_BYTES
        {
            return 0;
        }
    }
    let mut v: Vec<u8> = Vec::new();
    if v.try_reserve_exact(len).is_err() {
        return 0;
    }
    v.resize(len, 0);
    register(v.into_boxed_slice(), true)
}

fn dealloc_impl(ptr: usize, len: usize) -> u32 {
    let entry = {
        let mut reg = registry();
        match reg.live.get(&ptr).copied() {
            None => return DEALLOC_UNKNOWN_PTR,
            Some(e) if e.len != len => return DEALLOC_LEN_MISMATCH,
            Some(e) => {
                reg.live.remove(&ptr);
                if e.host {
                    reg.host_bytes -= e.len;
                    reg.host_count -= 1;
                } else {
                    reg.response_bytes -= e.len;
                    reg.response_count -= 1;
                }
                e
            }
        }
    };
    let raw = std::ptr::slice_from_raw_parts_mut(ptr as *mut u8, entry.len);
    // SAFETY: `ptr` was produced by `Box::into_raw` on a `Box<[u8]>` of exactly `entry.len`
    // bytes in `register`, and it was just removed from the registry under the lock, so it is
    // live, uniquely owned, and reconstructed at most once (double frees return early above).
    #[allow(unsafe_code)]
    let boxed = unsafe { Box::from_raw(raw) };
    drop(boxed);
    DEALLOC_OK
}

/// Copy `len` bytes at `ptr` if the range lies entirely inside one live tracked buffer.
fn read_input(ptr: usize, len: usize) -> Result<Vec<u8>, LabError> {
    if len == 0 {
        return Ok(Vec::new());
    }
    if len > MAX_ALLOC_BYTES {
        return Err(LabError::invalid("INPUT_TOO_LARGE", "input exceeds 1 MiB"));
    }
    let reg = registry();
    let inside = reg
        .live
        .range(..=ptr)
        .next_back()
        .is_some_and(|(&base, e)| {
            ptr.checked_sub(base)
                .and_then(|off| off.checked_add(len))
                .is_some_and(|end| end <= e.len)
        });
    if !inside {
        return Err(LabError::invalid(
            "BAD_POINTER",
            "input range is not inside a live allocation",
        ));
    }
    // SAFETY: `[ptr, ptr + len)` lies inside a live tracked buffer (checked above while the
    // registry lock is held, and the lock is held until the copy finishes), every tracked
    // buffer is fully initialised, and no `&mut` alias to it exists inside the module.
    #[allow(unsafe_code)]
    let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, len) };
    let out = bytes.to_vec();
    drop(reg);
    Ok(out)
}

#[derive(Serialize)]
struct OkEnvelope<'a, T: Serialize> {
    ok: bool,
    data: &'a T,
}

#[derive(Serialize)]
struct ErrBody<'a> {
    code: &'a str,
    message: &'a str,
}

#[derive(Serialize)]
struct ErrEnvelope<'a> {
    ok: bool,
    error: ErrBody<'a>,
}

fn error_json(e: &LabError) -> String {
    let env = ErrEnvelope {
        ok: false,
        error: ErrBody {
            code: &e.code,
            message: &e.message,
        },
    };
    serde_json::to_string(&env).unwrap_or_else(|_| {
        String::from(
            r#"{"ok":false,"error":{"code":"SERIALIZE","message":"error encoding failed"}}"#,
        )
    })
}

fn ok_json<T: Serialize>(data: &T) -> String {
    match serde_json::to_string(&OkEnvelope { ok: true, data }) {
        Ok(s) => s,
        Err(e) => error_json(&LabError::invalid("SERIALIZE", e.to_string())),
    }
}

fn envelope<T: Serialize>(r: Result<T, LabError>) -> String {
    match r {
        Ok(v) => ok_json(&v),
        Err(e) => error_json(&e),
    }
}

fn utf8(bytes: Vec<u8>) -> Result<String, LabError> {
    String::from_utf8(bytes).map_err(|_| LabError::invalid("BAD_UTF8", "input is not valid UTF-8"))
}

fn parse_config(bytes: Vec<u8>) -> Result<LabConfig, LabError> {
    let text = utf8(bytes)?;
    // serde also accepts positional arrays for structs; only JSON objects are a valid config.
    if !text.trim_start().starts_with('{') {
        return Err(LabError::invalid(
            "BAD_JSON",
            "config must be a JSON object",
        ));
    }
    let cfg: LabConfig = serde_json::from_str(&text)
        .map_err(|e| LabError::invalid("BAD_JSON", format!("config JSON: {e}")))?;
    cfg.validate()?;
    Ok(cfg)
}

/// JSON for `lab_list_presets`.
pub fn list_presets_json() -> String {
    ok_json(&storage_core::list_presets())
}

/// JSON for `lab_run_three` given raw input bytes.
pub fn run_three_json(input: Vec<u8>) -> String {
    // The core returns the result's canonical compact JSON alongside it (one serialization
    // pass for both the digest and the response); wrap it exactly like `ok_json` would.
    let run = parse_config(input).and_then(|c| storage_core::run_three_engines_canonical(&c));
    match run {
        Ok((_, data)) => {
            const HEAD: &[u8] = b"{\"ok\":true,\"data\":";
            let mut out = Vec::with_capacity(HEAD.len() + data.len() + 1);
            out.extend_from_slice(HEAD);
            out.extend_from_slice(&data);
            out.push(b'}');
            String::from_utf8(out).unwrap_or_else(|_| {
                error_json(&LabError::invalid("SERIALIZE", "response is not UTF-8"))
            })
        }
        Err(e) => error_json(&e),
    }
}

/// JSON for `lab_run_pareto` given raw input bytes.
pub fn run_pareto_json(input: Vec<u8>) -> String {
    envelope(parse_config(input).and_then(|c| storage_core::run_pareto(&c)))
}

/// JSON for `lab_probe_filter`.
pub fn probe_filter_json(n_keys: u32, n_probes: u32, bits_per_key: u32, seed: u32) -> String {
    let bpk = u8::try_from(bits_per_key).unwrap_or(u8::MAX);
    envelope(storage_core::probe::probe_filters(
        n_keys,
        n_probes,
        bpk,
        seed as u64,
    ))
}

/// JSON for `lab_probe_key`: one key (raw UTF-8 bytes) against the probe filters.
pub fn probe_key_json(
    n_keys: u32,
    n_probes: u32,
    bits_per_key: u32,
    seed: u32,
    key: &[u8],
) -> String {
    let bpk = u8::try_from(bits_per_key).unwrap_or(u8::MAX);
    envelope(storage_core::probe::probe_key(
        n_keys,
        n_probes,
        bpk,
        seed as u64,
        key,
    ))
}

/// JSON for `lab_decode_url` given raw input bytes.
pub fn decode_url_json(input: Vec<u8>) -> String {
    envelope(utf8(input).and_then(|s| storage_core::url_codec::decode(&s)))
}

/// JSON for `lab_encode_url` given raw config JSON bytes.
pub fn encode_url_json(input: Vec<u8>) -> String {
    envelope(parse_config(input).and_then(|c| storage_core::url_codec::encode(&c)))
}

/// Register a response buffer and pack it as `(ptr << 32) | len`. Returns 0 (and keeps
/// nothing) if the outstanding-response caps would be exceeded or the pair is not representable.
fn respond(json: String) -> u64 {
    {
        let reg = registry();
        if reg.response_count >= MAX_OUTSTANDING_RESPONSES
            || reg.response_bytes + json.len() > MAX_OUTSTANDING_RESPONSE_BYTES
        {
            return 0;
        }
    }
    let bytes = json.into_bytes().into_boxed_slice();
    let len = bytes.len();
    let ptr = register(bytes, false);
    match (u32::try_from(ptr), u32::try_from(len)) {
        (Ok(p), Ok(l)) => (u64::from(p) << 32) | u64::from(l),
        _ => {
            dealloc_impl(ptr, len);
            0
        }
    }
}

fn with_input(ptr: u32, len: u32, f: fn(Vec<u8>) -> String) -> u64 {
    if responses_full() {
        return 0;
    }
    respond(match read_input(ptr as usize, len as usize) {
        Ok(bytes) => f(bytes),
        Err(e) => error_json(&e),
    })
}

// SAFETY: `#[no_mangle]` only pins the exported symbol name; `lab_page_size` is unique in this
// cdylib and its body contains no unsafe operations.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_page_size() -> u32 {
    storage_core::PAGE_SIZE as u32
}

/// Reserve `len` bytes (`1..=1 MiB`) for host input; returns 0 on refusal.
// SAFETY: `#[no_mangle]` only pins the symbol name `alloc`, which is unique in this cdylib and
// does not collide with any allocator symbol (`__rust_alloc`, `malloc`); the body is safe code.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn alloc(len: u32) -> u32 {
    u32::try_from(alloc_impl(len as usize)).unwrap_or(0)
}

/// Free a tracked buffer; 0 = freed, 1 = unknown pointer / double free, 2 = length mismatch.
// SAFETY: `#[no_mangle]` only pins the unique symbol name `dealloc`; the body validates the
// pointer against the registry before the single audited `Box::from_raw` in `dealloc_impl`.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn dealloc(ptr: u32, len: u32) -> u32 {
    dealloc_impl(ptr as usize, len as usize)
}

/// Number of live tracked buffers (leak detection).
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; safe body.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_live_allocations() -> u32 {
    u32::try_from(registry().live.len()).unwrap_or(u32::MAX)
}

/// Total bytes of live tracked buffers (leak detection).
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; safe body.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_live_bytes() -> u32 {
    let total: usize = registry().live.values().map(|e| e.len).sum();
    u32::try_from(total).unwrap_or(u32::MAX)
}

/// All 6 presets as `{"ok":true,"data":[PresetMeta...]}`.
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; safe body.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_list_presets() -> u64 {
    if responses_full() {
        return 0;
    }
    respond(list_presets_json())
}

/// Three-engine lockstep run of a `LabConfig` JSON document.
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; the input range is
// validated against the registry in `read_input` before it is read.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_run_three(cfg_json_ptr: u32, len: u32) -> u64 {
    with_input(cfg_json_ptr, len, run_three_json)
}

/// Pinned 13-point sweep + 3 active points for a `LabConfig` JSON document.
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; the input range is
// validated against the registry in `read_input` before it is read.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_run_pareto(cfg_json_ptr: u32, len: u32) -> u64 {
    with_input(cfg_json_ptr, len, run_pareto_json)
}

/// Empirical None / Bloom / Ribbon FPR (`n_keys <= 10,000`, `n_probes <= 100,000`).
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; scalar-only safe body.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_probe_filter(
    n_keys: u32,
    n_probes: u32,
    bits_per_key: u32,
    seed: u32,
) -> u64 {
    if responses_full() {
        return 0;
    }
    respond(probe_filter_json(n_keys, n_probes, bits_per_key, seed))
}

/// Single-key Filter Lab probe: does None / Bloom / Ribbon say "maybe" for this key?
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; the key range is
// validated against the registry in `read_input` before it is read.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_probe_key(
    n_keys: u32,
    n_probes: u32,
    bits_per_key: u32,
    seed: u32,
    key_ptr: u32,
    key_len: u32,
) -> u64 {
    if responses_full() {
        return 0;
    }
    respond(match read_input(key_ptr as usize, key_len as usize) {
        Ok(bytes) => probe_key_json(n_keys, n_probes, bits_per_key, seed, &bytes),
        Err(e) => error_json(&e),
    })
}

/// Decode a URL query string into a validated `LabConfig`.
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; the input range is
// validated against the registry in `read_input` before it is read.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_decode_url(ptr: u32, len: u32) -> u64 {
    with_input(ptr, len, decode_url_json)
}

/// Encode a `LabConfig` JSON document as a URL query string.
// SAFETY: `#[no_mangle]` only pins a unique `lab_`-prefixed symbol name; the input range is
// validated against the registry in `read_input` before it is read.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_encode_url(cfg_json_ptr: u32, len: u32) -> u64 {
    with_input(cfg_json_ptr, len, encode_url_json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is_err_code(json: &str, code: &str) -> bool {
        let v: serde_json::Value = serde_json::from_str(json).expect("valid JSON");
        v["ok"] == serde_json::Value::Bool(false) && v["error"]["code"] == code
    }

    #[test]
    fn alloc_bounds_and_registry() {
        assert_eq!(alloc_impl(0), 0);
        assert_eq!(alloc_impl(MAX_ALLOC_BYTES + 1), 0);
        let p = alloc_impl(64);
        assert_ne!(p, 0);
        assert_eq!(dealloc_impl(p, 63), DEALLOC_LEN_MISMATCH);
        assert_eq!(dealloc_impl(p, 64), DEALLOC_OK);
        assert_eq!(dealloc_impl(p, 64), DEALLOC_UNKNOWN_PTR);
        assert_eq!(dealloc_impl(12345, 1), DEALLOC_UNKNOWN_PTR);
    }

    #[test]
    fn read_input_rejects_untracked_ranges() {
        let p = alloc_impl(16);
        assert!(read_input(p, 16).is_ok());
        assert!(read_input(p + 8, 8).is_ok());
        assert!(read_input(p + 8, 9).is_err());
        assert!(read_input(p.wrapping_sub(1), 2).is_err());
        assert_eq!(dealloc_impl(p, 16), DEALLOC_OK);
        assert!(read_input(p, 16).is_err());
    }

    #[test]
    fn malformed_inputs_yield_structured_errors() {
        assert!(is_err_code(&run_three_json(vec![0xff, 0xfe]), "BAD_UTF8"));
        assert!(is_err_code(
            &run_three_json(b"{not json".to_vec()),
            "BAD_JSON"
        ));
        assert!(is_err_code(
            &run_three_json(b"{\"ops\":12001}".to_vec()),
            "INVALID_OPS"
        ));
        assert!(is_err_code(&run_pareto_json(b"[]".to_vec()), "BAD_JSON"));
        assert!(is_err_code(
            &run_pareto_json(b"{\"opz\":100}".to_vec()),
            "BAD_JSON"
        ));
        assert!(is_err_code(
            &run_three_json(b"{\"ops\":4000,\"value_bytes\":1024}".to_vec()),
            "INVALID_TRACE_BUDGET"
        ));
        assert!(is_err_code(
            &decode_url_json(b"v=1&zz=1".to_vec()),
            "URL_UNKNOWN_KEY"
        ));
        assert!(is_err_code(
            &run_three_json(b"{\"seed\":9007199254740992}".to_vec()),
            "INVALID_SEED"
        ));
        assert!(is_err_code(
            &decode_url_json(b"v=1&s=18446744073709551615".to_vec()),
            "INVALID_SEED"
        ));
        assert!(is_err_code(
            &probe_filter_json(0, 10, 10, 1),
            "INVALID_PROBE_KEYS"
        ));
        assert!(is_err_code(
            &probe_filter_json(10, 100_001, 10, 1),
            "INVALID_PROBE_QUERIES"
        ));
        assert!(is_err_code(
            &probe_filter_json(10, 10, 300, 1),
            "INVALID_BPK"
        ));
        assert!(is_err_code(
            &probe_key_json(10, 10, 10, 1, b""),
            "INVALID_PROBE_KEY"
        ));
        assert!(is_err_code(
            &probe_key_json(10, 10, 300, 1, b"k1"),
            "INVALID_BPK"
        ));
    }

    #[test]
    fn run_three_response_equals_envelope_of_core_result() {
        for preset in storage_core::list_presets() {
            let input = serde_json::to_vec(&preset.config).expect("config json");
            let expected = ok_json(&storage_core::run_three_engines(&preset.config).expect("run"));
            assert_eq!(run_three_json(input), expected, "{}", preset.slug);
        }
    }

    #[test]
    fn presets_list_is_ok_envelope() {
        let v: serde_json::Value = serde_json::from_str(&list_presets_json()).expect("json");
        assert_eq!(v["ok"], serde_json::Value::Bool(true));
        assert_eq!(v["data"].as_array().map(Vec::len), Some(6));
    }
}
