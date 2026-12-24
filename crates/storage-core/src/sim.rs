//! Lockstep three-engine simulation runner with live `BTreeMap` ground-truth oracle
//! and lean 48-frame scrub timeline recorder.

use crate::btree::SlottedBTreeEngine;
use crate::lsm::{CompactionStrategy, LsmEngine};
use crate::model::{
    EngineFrameMetrics, EngineKind, EngineResult, IoStats, LabConfig, LabError, LabRunResult,
    ScrubFrame, WorkloadOp,
};
use crate::sha256::{to_hex, Sha256};
use crate::workload::generate_workload;
use std::collections::BTreeMap;

/// Target number of scrub checkpoints recorded per three-engine run.
pub const MAX_SCRUB_FRAMES: usize = 48;

fn frame_metrics(
    stats: &IoStats,
    wal_enabled: bool,
    level_pages: Vec<u32>,
    engine: EngineKind,
) -> EngineFrameMetrics {
    let structural = match engine {
        EngineKind::SlottedBtree => stats.splits + stats.merges,
        EngineKind::LeveledLsm | EngineKind::SizeTieredLsm => stats.compactions,
    };
    EngineFrameMetrics {
        waf: stats.waf(wal_enabled),
        waf_data: stats.waf_data(),
        waf_with_wal: stats.waf_with_wal(),
        raf: stats.raf(),
        point_raf: stats.point_raf(),
        scan_raf: stats.scan_raf(),
        saf: stats.saf(),
        pages_written: stats.physical_pages_written,
        point_pages_read: stats.point_pages_read,
        scan_pages_read: stats.scan_pages_read,
        write_path_pages_read: stats.write_path_pages_read,
        compaction_pages_read: stats.compaction_pages_read,
        splits_or_compactions: structural,
        fp_reads: stats.wasted_fp_page_reads,
        tombstones_scanned: stats.tombstones_scanned,
        disk_bytes: stats.disk_bytes_total,
        memtable_bytes: stats.memtable_bytes,
        level_pages,
    }
}

/// Run all three engines (`Slotted B+Tree`, `Leveled LSM`, `Size-Tiered LSM`) on the exact same
/// deterministic workload trace with lockstep `BTreeMap` oracle verification and 48 scrub frames.
pub fn run_three_engines(cfg: &LabConfig) -> Result<LabRunResult, LabError> {
    let ops = generate_workload(cfg)?;
    run_three_engines_on_ops(cfg, &ops, true)
}

/// Execute a pre-generated operation trace on all three engines.
pub fn run_three_engines_on_ops(
    cfg: &LabConfig,
    ops: &[WorkloadOp],
    verify_oracle: bool,
) -> Result<LabRunResult, LabError> {
    cfg.validate()?;

    let mut btree = SlottedBTreeEngine::new(cfg, true);
    let mut leveled = LsmEngine::new(CompactionStrategy::Leveled, cfg, true);
    let mut tiered = LsmEngine::new(CompactionStrategy::SizeTiered, cfg, true);
    let mut oracle: BTreeMap<Vec<u8>, Vec<u8>> = BTreeMap::new();
    let mut live_logical_bytes: u64 = 0;

    let mut oracle_checks = 0u32;
    let mut oracle_mismatches = 0u32;
    let mut oracle_first_mismatch: Option<String> = None;

    let total = ops.len();
    let stride = (total / MAX_SCRUB_FRAMES).max(1);
    let mut frames = Vec::with_capacity(MAX_SCRUB_FRAMES + 1);

    for (idx, op) in ops.iter().enumerate() {
        let op_idx = idx as u32;
        match op {
            WorkloadOp::Put { key, value } => {
                if let Some(old) = oracle.insert(key.clone(), value.clone()) {
                    live_logical_bytes = live_logical_bytes
                        .saturating_sub((key.len() + old.len()) as u64)
                        + ((key.len() + value.len()) as u64);
                } else {
                    live_logical_bytes += (key.len() + value.len()) as u64;
                }
                btree.put(op_idx, key, value);
                leveled.put(op_idx, key, value);
                tiered.put(op_idx, key, value);
            }
            WorkloadOp::Delete { key } => {
                if let Some(old) = oracle.remove(key) {
                    live_logical_bytes =
                        live_logical_bytes.saturating_sub((key.len() + old.len()) as u64);
                }
                btree.delete(op_idx, key);
                leveled.delete(op_idx, key);
                tiered.delete(op_idx, key);
            }
            WorkloadOp::Get { key } => {
                let r_b = btree.get(key);
                let r_l = leveled.get(key);
                let r_t = tiered.get(key);
                if verify_oracle {
                    oracle_checks += 1;
                    let expected = oracle.get(key).cloned();
                    if r_b != expected || r_l != expected || r_t != expected {
                        oracle_mismatches += 1;
                        if oracle_first_mismatch.is_none() {
                            oracle_first_mismatch = Some(format!(
                                "op#{op_idx} GET {}: btree_ok={} leveled_ok={} tiered_ok={} exp_some={}",
                                String::from_utf8_lossy(key),
                                r_b == expected,
                                r_l == expected,
                                r_t == expected,
                                expected.is_some()
                            ));
                        }
                    }
                }
            }
            WorkloadOp::Scan { start_key, limit } => {
                let r_b = btree.scan(start_key, *limit);
                let r_l = leveled.scan(start_key, *limit);
                let r_t = tiered.scan(start_key, *limit);
                if verify_oracle {
                    oracle_checks += 1;
                    let expected: Vec<(Vec<u8>, Vec<u8>)> = oracle
                        .range(start_key.clone()..)
                        .take(*limit)
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect();
                    if r_b != expected || r_l != expected || r_t != expected {
                        oracle_mismatches += 1;
                        if oracle_first_mismatch.is_none() {
                            oracle_first_mismatch = Some(format!(
                                "op#{op_idx} SCAN {} lim={limit}: btree_ok={}({}/{}) leveled_ok={}({}/{}) tiered_ok={}({}/{})",
                                String::from_utf8_lossy(start_key),
                                r_b == expected, r_b.len(), expected.len(),
                                r_l == expected, r_l.len(), expected.len(),
                                r_t == expected, r_t.len(), expected.len()
                            ));
                        }
                    }
                }
            }
        }

        let is_checkpoint = ((idx + 1) % stride == 0) && (idx + 1 < total);
        if is_checkpoint && frames.len() + 1 < MAX_SCRUB_FRAMES {
            let live_keys = oracle.len() as u64;
            leveled.set_live_logical(live_keys, live_logical_bytes);
            tiered.set_live_logical(live_keys, live_logical_bytes);
            frames.push(ScrubFrame {
                frame_idx: frames.len() as u16,
                op_idx: (idx + 1) as u32,
                live_keys: live_keys as u32,
                btree: frame_metrics(
                    &btree.stats(),
                    cfg.wal_enabled,
                    btree.level_pages(),
                    EngineKind::SlottedBtree,
                ),
                leveled: frame_metrics(
                    leveled.stats(),
                    cfg.wal_enabled,
                    leveled.level_pages(),
                    EngineKind::LeveledLsm,
                ),
                tiered: frame_metrics(
                    tiered.stats(),
                    cfg.wal_enabled,
                    tiered.level_pages(),
                    EngineKind::SizeTieredLsm,
                ),
            });
        }
    }

    // Mandatory end-of-trace durability flush for ALL three engines.
    let final_op = total as u32;
    btree.flush_all_dirty();
    leveled.flush_final(final_op);
    tiered.flush_final(final_op);

    let live_keys = oracle.len() as u64;
    leveled.set_live_logical(live_keys, live_logical_bytes);
    tiered.set_live_logical(live_keys, live_logical_bytes);

    // End-of-trace full-keyspace equivalence check against ground-truth oracle.
    if verify_oracle {
        oracle_checks += 1;
        // Borrowed dumps compared entry-by-entry against the oracle: no copies of the live
        // dataset are made (keeps peak wasm32 linear memory well inside the 32 MiB cap).
        let check = |dump: Vec<(&[u8], &[u8])>| {
            let ok = dump.len() == oracle.len()
                && dump
                    .iter()
                    .zip(oracle.iter())
                    .all(|((k, v), (ok_k, ok_v))| *k == ok_k.as_slice() && *v == ok_v.as_slice());
            (ok, dump.len())
        };
        let (ok_b, len_b) = check(btree.dump_all_live_refs());
        let (ok_l, len_l) = check(leveled.dump_all_live_refs());
        let (ok_t, len_t) = check(tiered.dump_all_live_refs());
        if !(ok_b && ok_l && ok_t) {
            oracle_mismatches += 1;
            if oracle_first_mismatch.is_none() {
                oracle_first_mismatch = Some(format!(
                    "final DUMP: exp={} btree={}({}) leveled={}({}) tiered={}({})",
                    oracle.len(),
                    ok_b,
                    len_b,
                    ok_l,
                    len_l,
                    ok_t,
                    len_t
                ));
            }
        }
    }
    drop(oracle);

    frames.push(ScrubFrame {
        frame_idx: frames.len() as u16,
        op_idx: final_op,
        live_keys: live_keys as u32,
        btree: frame_metrics(
            &btree.stats(),
            cfg.wal_enabled,
            btree.level_pages(),
            EngineKind::SlottedBtree,
        ),
        leveled: frame_metrics(
            leveled.stats(),
            cfg.wal_enabled,
            leveled.level_pages(),
            EngineKind::LeveledLsm,
        ),
        tiered: frame_metrics(
            tiered.stats(),
            cfg.wal_enabled,
            tiered.level_pages(),
            EngineKind::SizeTieredLsm,
        ),
    });

    let mut events = btree.take_events();
    events.extend(leveled.take_events());
    events.extend(tiered.take_events());
    events.sort_by_key(|e| (e.op_idx, e.engine.code()));
    events.truncate(240);

    let btree_res = btree.snapshot();
    let leveled_res = leveled.snapshot();
    let tiered_res = tiered.snapshot();

    let mut result = LabRunResult {
        config: cfg.clone(),
        ops_executed: final_op,
        oracle_checks,
        oracle_mismatches,
        oracle_first_mismatch,
        btree: btree_res,
        leveled: leveled_res,
        tiered: tiered_res,
        frames,
        events,
        digest_sha256: String::new(),
    };
    result.digest_sha256 = canonical_run_digest(&result)?;
    Ok(result)
}

/// Domain-separation prefix hashed ahead of the canonical JSON body.
pub const RUN_DIGEST_DOMAIN: &[u8] = b"btree-vs-lsm-lab/run-digest/v1\n";

struct HashWriter(Sha256);

impl std::io::Write for HashWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Canonical, target-independent SHA-256 digest of a three-engine run.
///
/// The digest covers `RUN_DIGEST_DOMAIN` followed by the compact `serde_json` encoding of the
/// result with `digest_sha256` set to the empty string. The encoding is canonical because:
/// every field is a fixed-width integer (`u8`..`u64`, never `usize`), `bool`, `String`,
/// `f64`, `Option`, or `Vec` of those; struct fields serialize in declaration order; no maps
/// are present; and `f64` values use the shortest round-trip decimal form (non-finite values
/// would encode as `null`), which is identical on `x86_64` and `wasm32`.
pub fn canonical_run_digest(result: &LabRunResult) -> Result<String, LabError> {
    let mut w = HashWriter(Sha256::new());
    w.0.update(RUN_DIGEST_DOMAIN);
    let ser = if result.digest_sha256.is_empty() {
        serde_json::to_writer(&mut w, result)
    } else {
        let mut copy = result.clone();
        copy.digest_sha256.clear();
        serde_json::to_writer(&mut w, &copy)
    };
    ser.map_err(|e| LabError::invalid("DIGEST_SERIALIZE", e.to_string()))?;
    Ok(to_hex(&w.0.finalize()))
}

/// Fast single-engine execution without oracle or scrub frames (used by Pareto sweep).
pub fn run_single_engine_fast(
    engine_kind: EngineKind,
    cfg: &LabConfig,
    ops: &[WorkloadOp],
    live_keys: u64,
    live_logical_bytes: u64,
) -> Result<EngineResult, LabError> {
    cfg.validate()?;
    let final_op = ops.len() as u32;
    match engine_kind {
        EngineKind::SlottedBtree => {
            let mut btree = SlottedBTreeEngine::new(cfg, false);
            for (idx, op) in ops.iter().enumerate() {
                let op_idx = idx as u32;
                match op {
                    WorkloadOp::Put { key, value } => btree.put(op_idx, key, value),
                    WorkloadOp::Delete { key } => btree.delete(op_idx, key),
                    WorkloadOp::Get { key } => {
                        let _ = btree.get(key);
                    }
                    WorkloadOp::Scan { start_key, limit } => {
                        let _ = btree.scan(start_key, *limit);
                    }
                }
            }
            btree.flush_all_dirty();
            Ok(btree.snapshot())
        }
        EngineKind::LeveledLsm => {
            let mut lsm = LsmEngine::new(CompactionStrategy::Leveled, cfg, false);
            for (idx, op) in ops.iter().enumerate() {
                let op_idx = idx as u32;
                match op {
                    WorkloadOp::Put { key, value } => lsm.put(op_idx, key, value),
                    WorkloadOp::Delete { key } => lsm.delete(op_idx, key),
                    WorkloadOp::Get { key } => {
                        let _ = lsm.get(key);
                    }
                    WorkloadOp::Scan { start_key, limit } => {
                        let _ = lsm.scan(start_key, *limit);
                    }
                }
            }
            lsm.flush_final(final_op);
            lsm.set_live_logical(live_keys, live_logical_bytes);
            Ok(lsm.snapshot())
        }
        EngineKind::SizeTieredLsm => {
            let mut lsm = LsmEngine::new(CompactionStrategy::SizeTiered, cfg, false);
            for (idx, op) in ops.iter().enumerate() {
                let op_idx = idx as u32;
                match op {
                    WorkloadOp::Put { key, value } => lsm.put(op_idx, key, value),
                    WorkloadOp::Delete { key } => lsm.delete(op_idx, key),
                    WorkloadOp::Get { key } => {
                        let _ = lsm.get(key);
                    }
                    WorkloadOp::Scan { start_key, limit } => {
                        let _ = lsm.scan(start_key, *limit);
                    }
                }
            }
            lsm.flush_final(final_op);
            lsm.set_live_logical(live_keys, live_logical_bytes);
            Ok(lsm.snapshot())
        }
    }
}
