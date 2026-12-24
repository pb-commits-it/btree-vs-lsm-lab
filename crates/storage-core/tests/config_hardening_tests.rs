use storage_core::model::{LabConfig, MAX_TRACE_PAYLOAD_BYTES};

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
