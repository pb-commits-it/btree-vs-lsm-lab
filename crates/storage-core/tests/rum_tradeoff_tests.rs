use storage_core::{preset_by_slug, run_three_engines};

#[test]
fn claim_c2a_random_write_storm_waf_ordering() {
    let cfg = preset_by_slug("random-write-heavy").unwrap();
    let res = run_three_engines(&cfg).unwrap();
    assert_eq!(res.oracle_mismatches, 0);

    let w_tiered = res.tiered.waf;
    let w_leveled = res.leveled.waf;
    let w_btree = res.btree.waf;

    assert!(
        w_tiered < w_leveled && w_leveled < w_btree,
        "Expected WAF(Tiered) < WAF(Leveled) < WAF(B+Tree), got tiered={w_tiered:.2}, leveled={w_leveled:.2}, btree={w_btree:.2}"
    );
    assert!(
        w_btree >= 2.0 * w_tiered,
        "Expected WAF(B+Tree) >= 2.0 * WAF(Tiered), got btree={w_btree:.2}, tiered={w_tiered:.2}"
    );
}

#[test]
fn claim_c2b_range_scan_analytics_scan_raf_ordering() {
    let cfg = preset_by_slug("range-scan-analytics").unwrap();
    let res = run_three_engines(&cfg).unwrap();
    assert_eq!(res.oracle_mismatches, 0);

    let s_btree = res.btree.scan_raf.expect("scan_raf present");
    let s_leveled = res.leveled.scan_raf.expect("scan_raf present");
    let s_tiered = res.tiered.scan_raf.expect("scan_raf present");

    assert!(
        s_btree < s_leveled && s_leveled < s_tiered,
        "Expected ScanRAF(B+Tree) < ScanRAF(Leveled) < ScanRAF(Tiered), got btree={s_btree:.2}, leveled={s_leveled:.2}, tiered={s_tiered:.2}"
    );
}

#[test]
fn claim_c2c_tombstone_delete_churn_scans_and_reclaims_tombstones() {
    let cfg = preset_by_slug("tombstone-delete-churn").unwrap();
    let res = run_three_engines(&cfg).unwrap();
    assert_eq!(res.oracle_mismatches, 0);

    assert!(
        res.leveled.stats.tombstones_scanned > 0,
        "Leveled LSM must encounter tombstones during prefix scans"
    );
    assert!(
        res.tiered.stats.tombstones_scanned > 0,
        "Size-Tiered LSM must encounter tombstones during prefix scans"
    );
    assert!(
        res.leveled.stats.tombstones_reclaimed > 0,
        "Leveled bottommost compaction must reclaim tombstones"
    );
    assert!(
        res.tiered.stats.tombstones_reclaimed > 0,
        "Size-Tiered compaction must reclaim tombstones"
    );
}

#[test]
fn claim_c2d_sequential_bulk_ingest_btree_undercuts_leveled_waf() {
    let cfg = preset_by_slug("sequential-bulk-ingest").unwrap();
    let res = run_three_engines(&cfg).unwrap();
    assert_eq!(res.oracle_mismatches, 0);

    assert!(
        res.btree.waf < res.leveled.waf,
        "Expected sequential B+Tree WAF ({:.2}) < Leveled LSM WAF ({:.2})",
        res.btree.waf,
        res.leveled.waf
    );
}
