use storage_core::model::FilterKind;
use storage_core::probe::{probe_filters, probe_key, MAX_PROBE_KEYS, MAX_PROBE_QUERIES};
use storage_core::workload::format_key;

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
    // A failed Ribbon solve reports zero false negatives trivially: require a real solve first.
    assert!(!ribbon.ribbon_solve_failed);
    assert!(ribbon.ribbon_r_bits > 0 && ribbon.serialized_bytes > 0);
    assert_eq!(bloom.false_negatives + ribbon.false_negatives, 0);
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
        let ribbon = &r.filters[2];
        assert_eq!(ribbon.kind, FilterKind::Ribbon);
        assert!(
            !ribbon.ribbon_solve_failed && ribbon.ribbon_r_bits > 0,
            "n={n}: the Ribbon filter must be solved before its false negatives mean anything"
        );
        assert!(r.filters.iter().all(|f| f.false_negatives == 0), "n={n}");
    }
}

fn key(id: u32) -> Vec<u8> {
    format_key(b'k', id, 16)
}

#[test]
fn single_key_probe_matches_the_batch_probe() {
    let (n, q, bpk, seed) = (1000u32, 4000u32, 8u8, 11u64);
    let batch = probe_filters(n, q, bpk, seed).expect("batch");
    // Inserted keys: always "maybe", never a false positive.
    for id in [0u32, 2, 998, 1998] {
        let r = probe_key(n, q, bpk, seed, &key(id)).expect("present");
        assert!(r.in_set, "{id}");
        assert!(
            r.verdicts.iter().all(|v| v.maybe && !v.false_positive),
            "{id}"
        );
    }
    // Absent keys: counting single-key "maybe" answers reproduces the batch FP counts.
    let (mut bloom_fp, mut ribbon_fp) = (0u64, 0u64);
    let mut first_bloom = Vec::new();
    for p in 0..q {
        let r = probe_key(n, 1, bpk, seed, &key(p * 2 + 1)).expect("absent");
        assert!(!r.in_set);
        assert!(r.verdicts[0].maybe && r.verdicts[0].false_positive);
        if r.verdicts[1].false_positive {
            bloom_fp += 1;
            if first_bloom.len() < 3 {
                first_bloom.push(r.key.clone());
            }
        }
        if r.verdicts[2].false_positive {
            ribbon_fp += 1;
        }
    }
    assert_eq!(bloom_fp, batch.filters[1].false_positives);
    assert_eq!(ribbon_fp, batch.filters[2].false_positives);
    let ex = probe_key(n, q, bpk, seed, b"anything").expect("examples");
    assert_eq!(ex.bloom_fp_examples, first_bloom);
    assert!(!ex.in_set);
    assert_eq!(ex.verdicts[1].false_positive, ex.verdicts[1].maybe);
}

#[test]
fn single_key_probe_validates_input() {
    assert_eq!(
        probe_key(10, 10, 10, 1, b"").expect_err("empty").code,
        "INVALID_PROBE_KEY"
    );
    assert_eq!(
        probe_key(10, 10, 10, 1, &[b'a'; 65])
            .expect_err("long")
            .code,
        "INVALID_PROBE_KEY"
    );
    assert_eq!(
        probe_key(10, 10, 10, 1, &[0xff, 0xfe])
            .expect_err("utf8")
            .code,
        "INVALID_PROBE_KEY"
    );
    assert_eq!(
        probe_key(0, 10, 10, 1, b"k").expect_err("n").code,
        "INVALID_PROBE_KEYS"
    );
    assert_eq!(
        probe_key(10, 0, 10, 1, b"k").expect_err("q").code,
        "INVALID_PROBE_QUERIES"
    );
    assert_eq!(
        probe_key(10, 10, 17, 1, b"k").expect_err("bpk").code,
        "INVALID_BPK"
    );
}
