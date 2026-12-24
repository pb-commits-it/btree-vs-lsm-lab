use storage_core::model::{LabConfig, MAX_SEED, MAX_TRACE_PAYLOAD_BYTES};
use storage_core::url_codec::{decode, encode};

#[test]
fn trace_payload_budget_bounds_memory_but_admits_max_ops_at_defaults() {
    let cfg = LabConfig {
        ops: 12_000,
        ..LabConfig::default()
    };
    cfg.validate().expect("12k ops at 16+256 B fits the budget");
    let payload = u64::from(cfg.ops) * u64::from(cfg.key_bytes + cfg.value_bytes);
    assert!(payload <= MAX_TRACE_PAYLOAD_BYTES);
    let big = LabConfig {
        ops: 12_000,
        key_bytes: 64,
        value_bytes: 1024,
        ..LabConfig::default()
    };
    assert_eq!(
        big.validate().expect_err("budget").code,
        "INVALID_TRACE_BUDGET"
    );
}

#[test]
fn config_json_rejects_unknown_fields_and_keeps_defaults_for_missing() {
    assert!(serde_json::from_str::<LabConfig>(r#"{"opz":100}"#).is_err());
    let cfg: LabConfig = serde_json::from_str(r#"{"ops":500}"#).expect("partial");
    assert_eq!(cfg.ops, 500);
    assert_eq!(cfg.value_bytes, LabConfig::default().value_bytes);
}

#[test]
fn seeds_above_two_pow_53_minus_one_are_rejected_not_rounded() {
    assert_eq!(MAX_SEED, 9_007_199_254_740_991);
    let ok = LabConfig {
        seed: MAX_SEED,
        ..LabConfig::default()
    };
    ok.validate().expect("2^53 - 1 is accepted");
    // The largest seed round-trips exactly through the URL codec and through JSON as an f64
    // (which is how a browser parses it).
    let q = encode(&ok).expect("encode");
    assert!(q.contains("&s=9007199254740991&"), "{q}");
    assert_eq!(decode(&q).expect("decode").seed, MAX_SEED);
    let as_double = MAX_SEED as f64;
    assert_eq!(as_double as u64, MAX_SEED);

    for seed in [MAX_SEED + 1, MAX_SEED + 2, u64::MAX] {
        let bad = LabConfig {
            seed,
            ..LabConfig::default()
        };
        assert_eq!(bad.validate().expect_err("seed").code, "INVALID_SEED");
        assert_eq!(encode(&bad).expect_err("encode").code, "INVALID_SEED");
        let q = format!("v=1&s={seed}");
        assert_eq!(decode(&q).expect_err("decode").code, "INVALID_SEED");
        let json = format!("{{\"seed\":{seed}}}");
        let parsed: LabConfig = serde_json::from_str(&json).expect("u64 parses");
        assert_eq!(
            parsed.validate().expect_err("json seed").code,
            "INVALID_SEED"
        );
    }
}
