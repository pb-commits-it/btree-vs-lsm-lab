use storage_core::filter::{BloomFilter, RibbonFilter, SstFilter};
use storage_core::model::FilterKind;
use storage_core::workload::format_key;

#[test]
fn bloom_and_ribbon_zero_false_negatives_across_size_tiers() {
    for &n in &[1usize, 17, 100, 300, 1000] {
        let keys_owned: Vec<Vec<u8>> = (0..n)
            .map(|i| format_key(b'k', (i as u32) * 2, 16))
            .collect();
        let key_refs: Vec<&[u8]> = keys_owned.iter().map(Vec::as_slice).collect();

        let bloom = BloomFilter::build(&key_refs, 10, 0x1234_5678);
        let (ribbon_wrap, fallback) =
            SstFilter::build(FilterKind::Ribbon, &key_refs, 10, 0x1234_5678);
        assert!(!fallback, "Ribbon fell back to Bloom for n={n}");
        assert!(
            ribbon_wrap.serialized_bytes() <= bloom.serialized_bytes(),
            "Ribbon bytes ({}) exceeded Bloom bytes ({}) for n={n}",
            ribbon_wrap.serialized_bytes(),
            bloom.serialized_bytes()
        );

        for &k in &key_refs {
            assert!(bloom.contains(k), "Bloom false negative for n={n}");
            assert!(ribbon_wrap.contains(k), "Ribbon false negative for n={n}");
        }
    }
}

#[test]
fn claim_c3_ribbon_beats_bloom_by_over_2x_at_10_bpk_same_byte_budget() {
    let n = 1000usize;
    let probes = 100_000usize;
    let bpk = 10u8;

    let keys_owned: Vec<Vec<u8>> = (0..n)
        .map(|i| format_key(b'k', (i as u32) * 2, 16))
        .collect();
    let key_refs: Vec<&[u8]> = keys_owned.iter().map(Vec::as_slice).collect();

    let bloom = BloomFilter::build(&key_refs, bpk, 42);
    let ribbon =
        RibbonFilter::try_build(&key_refs, bpk, 42).expect("Ribbon w=64 solve must succeed");

    assert_eq!(ribbon.width(), 64);
    assert_eq!(ribbon.r_bits(), 9);
    assert!(
        ribbon.serialized_bytes() <= bloom.serialized_bytes(),
        "Ribbon {} B > Bloom {} B",
        ribbon.serialized_bytes(),
        bloom.serialized_bytes()
    );

    // Zero false negatives.
    for &k in &key_refs {
        assert!(bloom.contains(k));
        assert!(ribbon.contains(k));
    }

    // 100,000 guaranteed-absent odd keys.
    let mut bloom_fp = 0usize;
    let mut ribbon_fp = 0usize;
    for p in 0..probes {
        let probe_key = format_key(b'k', (p as u32) * 2 + 1, 16);
        if bloom.contains(&probe_key) {
            bloom_fp += 1;
        }
        if ribbon.contains(&probe_key) {
            ribbon_fp += 1;
        }
    }

    let bloom_fpr = (bloom_fp as f64) / (probes as f64);
    let ribbon_fpr = (ribbon_fp as f64) / (probes as f64);
    let ratio = bloom_fpr / ribbon_fpr.max(1e-9);
    println!(
        "C3: n={n} probes={probes} bpk={bpk}: bloom {bloom_fp} fp ({:.3}%, {} B), ribbon w=64 r=9 {ribbon_fp} fp ({:.3}%, {} B), ratio {ratio:.2}x",
        bloom_fpr * 100.0,
        bloom.serialized_bytes(),
        ribbon_fpr * 100.0,
        ribbon.serialized_bytes()
    );

    assert!(
        (bloom_fpr - 0.00819).abs() < 0.0015,
        "Bloom empirical FPR {bloom_fpr:.5} outside 0.00819 +/- 0.0015"
    );
    assert!(
        (ribbon_fpr - 0.00195).abs() < 0.0008,
        "Ribbon empirical FPR {ribbon_fpr:.5} outside 0.00195 +/- 0.0008"
    );
    assert!(
        ratio >= 2.0,
        "Expected Ribbon >= 2.0x lower FPR than Bloom, got ratio={ratio:.2} (bloom={bloom_fpr:.5}, ribbon={ribbon_fpr:.5})"
    );
}

#[test]
fn empty_and_zero_bpk_filters_are_safe() {
    let empty: Vec<&[u8]> = Vec::new();
    let (f0, fb0) = SstFilter::build(FilterKind::Ribbon, &empty, 10, 1);
    assert!(!fb0);
    assert_eq!(f0.serialized_bytes(), 0);
    assert!(!f0.is_active());

    let k = b"k000000000000002";
    let (f1, fb1) = SstFilter::build(FilterKind::Ribbon, &[k.as_slice()], 0, 1);
    assert!(!fb1);
    assert_eq!(f1.serialized_bytes(), 0);
    assert!(!f1.is_active());
}
