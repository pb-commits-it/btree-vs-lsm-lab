use storage_core::model::{FilterKind, LabConfig, UnderflowPolicy};
use storage_core::{list_presets, preset_by_slug, run_three_engines};

#[test]
fn all_six_presets_have_zero_oracle_mismatches_and_valid_accounting() {
    let presets = list_presets();
    assert_eq!(presets.len(), 6);

    for p in presets {
        let res = run_three_engines(&p.config).expect("preset must run cleanly");
        assert_eq!(
            res.oracle_mismatches, 0,
            "preset {} had {} oracle mismatches: {:?}",
            p.slug, res.oracle_mismatches, res.oracle_first_mismatch
        );
        assert!(
            res.oracle_checks >= 1,
            "preset {} performed no oracle checks",
            p.slug
        );
        assert_eq!(res.btree.stats.ribbon_fallbacks, 0);
        assert_eq!(res.leveled.stats.ribbon_fallbacks, 0);
        assert_eq!(res.tiered.stats.ribbon_fallbacks, 0);

        // Mandatory durability flush leaves zero unflushed memtable bytes at end of trace.
        assert_eq!(res.leveled.stats.memtable_bytes, 0);
        assert_eq!(res.tiered.stats.memtable_bytes, 0);

        // All non-empty live datasets have SAF >= 1.0 after mandatory flush.
        assert!(
            res.btree.saf.is_some_and(|v| v >= 1.0),
            "btree saf < 1.0 on {}",
            p.slug
        );
        assert!(
            res.leveled.saf.is_some_and(|v| v >= 1.0),
            "leveled saf < 1.0 on {}",
            p.slug
        );
        assert!(
            res.tiered.saf.is_some_and(|v| v >= 1.0),
            "tiered saf < 1.0 on {}",
            p.slug
        );
    }
}

#[test]
fn btree_eager_merge_policy_preserves_oracle_equivalence() {
    let mut cfg = preset_by_slug("tombstone-delete-churn").expect("preset exists");
    cfg.underflow_policy = UnderflowPolicy::EagerMerge;
    let res = run_three_engines(&cfg).expect("eager merge must succeed");
    assert_eq!(res.oracle_mismatches, 0);
    assert!(
        res.btree.stats.merges > 0,
        "expected eager leaf merges under delete churn"
    );
}

#[test]
fn config_validation_rejects_out_of_bounds_inputs() {
    let base = LabConfig::default();
    assert!(base.validate().is_ok());

    let mut bad = base.clone();
    bad.ops = 50_000;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.fill_factor = 40;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.zipf_theta = f64::NAN;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.put_weight = 0.0;
    bad.get_weight = 0.0;
    bad.scan_weight = 0.0;
    bad.delete_weight = 0.0;
    assert!(bad.validate().is_err());

    let mut bad = base.clone();
    bad.bits_per_key = 32;
    assert!(bad.validate().is_err());
}

#[test]
fn negative_lookup_storm_shows_filter_pruning_gain() {
    let mut cfg_none = preset_by_slug("negative-lookup-storm").unwrap();
    cfg_none.filter_kind = FilterKind::None;
    cfg_none.bits_per_key = 0;

    let mut cfg_bloom = preset_by_slug("negative-lookup-storm").unwrap();
    cfg_bloom.filter_kind = FilterKind::Bloom;
    cfg_bloom.bits_per_key = 10;

    let mut cfg_ribbon = preset_by_slug("negative-lookup-storm").unwrap();
    cfg_ribbon.filter_kind = FilterKind::Ribbon;
    cfg_ribbon.bits_per_key = 10;

    let r_none = run_three_engines(&cfg_none).unwrap();
    let r_bloom = run_three_engines(&cfg_bloom).unwrap();
    let r_ribbon = run_three_engines(&cfg_ribbon).unwrap();

    assert_eq!(r_none.oracle_mismatches, 0);
    assert_eq!(r_bloom.oracle_mismatches, 0);
    assert_eq!(r_ribbon.oracle_mismatches, 0);

    let raf_none = r_none.tiered.point_raf.unwrap();
    let raf_bloom = r_bloom.tiered.point_raf.unwrap();
    let raf_ribbon = r_ribbon.tiered.point_raf.unwrap();

    assert!(
        raf_bloom < raf_none * 0.5,
        "Bloom should cut Tiered negative-lookup RAF sharply: none={raf_none:.3}, bloom={raf_bloom:.3}"
    );
    assert!(
        r_ribbon.tiered.stats.filter_false_positives < r_bloom.tiered.stats.filter_false_positives,
        "Ribbon FP ({}) should be strictly below Bloom FP ({}) on negative-lookup-storm",
        r_ribbon.tiered.stats.filter_false_positives,
        r_bloom.tiered.stats.filter_false_positives
    );
    assert!(
        raf_ribbon <= raf_bloom + 0.05,
        "Ribbon RAF ({raf_ribbon:.3}) should match or beat Bloom ({raf_bloom:.3})"
    );
}
