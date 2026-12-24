//! Ledger entries report the physical page I/O issued while each event ran; B+Tree splits and
//! merges report the pages they dirtied separately (they reach disk later).

use storage_core::btree::SlottedBTreeEngine;
use storage_core::model::{EngineKind, LabConfig, StorageEvent};
use storage_core::run_three_engines;

fn btree_events(buffer_pool_pages: u16) -> (Vec<StorageEvent>, u64) {
    let cfg = LabConfig {
        buffer_pool_pages,
        checkpoint_interval: 4096,
        ..LabConfig::default()
    };
    let mut eng = SlottedBTreeEngine::new(&cfg, true);
    let value = vec![b'v'; 256];
    for i in 0..600u32 {
        // Scattered inserts: splits all over the leaf level.
        let id = i.wrapping_mul(2_654_435_761) % 100_000;
        eng.put(i, format!("k{id:015}").as_bytes(), &value);
    }
    let written_before_flush = eng.stats().physical_pages_written;
    (eng.take_events(), written_before_flush)
}

#[test]
fn unbuffered_splits_write_their_two_pages_at_once() {
    let (events, _) = btree_events(0);
    let splits: Vec<&StorageEvent> = events
        .iter()
        .filter(|e| e.kind.ends_with("_split"))
        .collect();
    assert!(splits.len() > 10);
    for e in splits {
        assert_eq!((e.pages_dirtied, e.pages_written), (2, 2), "{e:?}");
    }
}

#[test]
fn buffered_splits_dirty_pages_without_claiming_their_writes() {
    // A buffer pool larger than the tree and no checkpoint before the end: nothing is written
    // back while the splits run, so no split may claim a physical write.
    let (events, written) = btree_events(512);
    assert_eq!(written, 0, "no writeback before the final flush");
    let splits: Vec<&StorageEvent> = events
        .iter()
        .filter(|e| e.kind.ends_with("_split"))
        .collect();
    assert!(splits.len() > 10);
    for e in &splits {
        assert_eq!((e.pages_dirtied, e.pages_written), (2, 0), "{e:?}");
    }
}

#[test]
fn ledger_writes_never_exceed_the_waf_numerator() {
    for slug in [
        "random-write-heavy",
        "tombstone-delete-churn",
        "sequential-bulk-ingest",
    ] {
        for pool in [0u16, 32, 512] {
            let mut cfg = storage_core::preset_by_slug(slug).expect("preset");
            cfg.buffer_pool_pages = pool;
            cfg.ops = 1_000;
            cfg.warmup_puts = cfg.warmup_puts.min(500);
            let run = run_three_engines(&cfg).expect("run");
            for (kind, res) in [
                (EngineKind::SlottedBtree, &run.btree),
                (EngineKind::LeveledLsm, &run.leveled),
                (EngineKind::SizeTieredLsm, &run.tiered),
            ] {
                let evs: Vec<&StorageEvent> =
                    run.events.iter().filter(|e| e.engine == kind).collect();
                let written: u64 = evs.iter().map(|e| u64::from(e.pages_written)).sum();
                assert!(
                    written <= res.stats.physical_pages_written,
                    "{slug} pool {pool} {kind:?}: ledger {written} > WAF numerator {}",
                    res.stats.physical_pages_written
                );
                if kind != EngineKind::SlottedBtree {
                    assert!(evs.iter().all(|e| e.pages_dirtied == 0));
                }
            }
        }
    }
}

#[test]
fn lsm_ledger_writes_equal_the_waf_numerator_when_complete() {
    // Few enough events to keep the whole ledger: every LSM page write is a flush or a
    // compaction output, so the ledger sum is exactly the WAF data-only numerator.
    let cfg = LabConfig {
        ops: 800,
        put_weight: 1.0,
        get_weight: 0.0,
        ..LabConfig::default()
    };
    let run = run_three_engines(&cfg).expect("run");
    assert!(
        run.events.len() < 240,
        "ledger not truncated ({})",
        run.events.len()
    );
    for (kind, res) in [
        (EngineKind::LeveledLsm, &run.leveled),
        (EngineKind::SizeTieredLsm, &run.tiered),
    ] {
        let written: u64 = run
            .events
            .iter()
            .filter(|e| e.engine == kind)
            .map(|e| u64::from(e.pages_written))
            .sum();
        assert_eq!(written, res.stats.physical_pages_written, "{kind:?}");
    }
}
