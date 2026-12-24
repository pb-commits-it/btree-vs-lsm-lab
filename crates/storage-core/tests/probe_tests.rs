use storage_core::model::FilterKind;
use storage_core::probe::{probe_filters, MAX_PROBE_KEYS, MAX_PROBE_QUERIES};

#[test]
fn filter_lab_probe_reproduces_c3_ribbon_vs_bloom() {
    let r = probe_filters(1000, 100_000, 10, 42).expect("probe");
    let kinds: Vec<FilterKind> = r.filters.iter().map(|f| f.kind).collect();
    assert_eq!(
        kinds,
        [FilterKind::None, FilterKind::Bloom, FilterKind::Ribbon]
    );
    let (none, bloom, ribbon) = (&r.filters[0], &r.filters[1], &r.filters[2]);
    assert_eq!(none.empirical_fpr, 1.0);
    assert_eq!(none.false_positives, 100_000);
    assert_eq!(bloom.false_negatives + ribbon.false_negatives, 0);
    assert!(!ribbon.ribbon_solve_failed);
    assert_eq!((ribbon.ribbon_width, ribbon.ribbon_r_bits), (64, 9));
    assert!(ribbon.serialized_bytes <= bloom.serialized_bytes);
    assert!(
        (bloom.empirical_fpr - 0.00819).abs() < 0.0015,
        "{}",
        bloom.empirical_fpr
    );
    assert!(r.bloom_over_ribbon.expect("ratio") >= 2.0);
}

#[test]
fn filter_lab_probe_enforces_caps_and_is_deterministic() {
    assert_eq!(
        probe_filters(0, 10, 10, 1).expect_err("keys").code,
        "INVALID_PROBE_KEYS"
    );
    assert_eq!(
        probe_filters(MAX_PROBE_KEYS + 1, 10, 10, 1)
            .expect_err("keys")
            .code,
        "INVALID_PROBE_KEYS"
    );
    assert_eq!(
        probe_filters(10, 0, 10, 1).expect_err("q").code,
        "INVALID_PROBE_QUERIES"
    );
    assert_eq!(
        probe_filters(10, MAX_PROBE_QUERIES + 1, 10, 1)
            .expect_err("q")
            .code,
        "INVALID_PROBE_QUERIES"
    );
    assert_eq!(
        probe_filters(10, 10, 0, 1).expect_err("bpk").code,
        "INVALID_BPK"
    );
    assert_eq!(
        probe_filters(10, 10, 17, 1).expect_err("bpk").code,
        "INVALID_BPK"
    );
    let a = probe_filters(MAX_PROBE_KEYS, 5_000, 16, 7).expect("max keys");
    let b = probe_filters(MAX_PROBE_KEYS, 5_000, 16, 7).expect("max keys");
    assert_eq!(
        serde_json::to_string(&a).expect("json"),
        serde_json::to_string(&b).expect("json")
    );
    for n in [1u32, 2, 17, 127, 128, 511, 512] {
        let r = probe_filters(n, 1000, 1, 3).expect("small");
        assert!(r.filters.iter().all(|f| f.false_negatives == 0), "n={n}");
    }
}
