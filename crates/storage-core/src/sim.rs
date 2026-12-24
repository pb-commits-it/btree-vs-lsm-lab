//! Lockstep three-engine simulation runner with live `BTreeMap` ground-truth oracle
//! and lean 48-frame scrub timeline recorder.

use crate::btree::SlottedBTreeEngine;
use crate::bytes;
use crate::lsm::{CompactionStrategy, LsmEngine};
use crate::model::{
    EngineFrameMetrics, EngineKind, EngineResult, IoStats, LabConfig, LabError, LabRunResult,
    ScrubFrame, WorkloadOp,
};
use crate::sha256::{to_hex, Sha256};
use crate::workload::generate_workload;
use std::collections::BTreeMap;
use std::ops::Bound;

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

/// Stream one engine's scan results against the oracle's expected pairs without copying them.
/// Returns `(matches_exactly, emitted_count)`.
fn check_scan<'e>(
    expected: &[(&'e [u8], &'e [u8])],
    run: impl FnOnce(&mut dyn FnMut(&[u8], &[u8])) -> usize,
) -> (bool, usize) {
    let mut idx = 0usize;
    let mut ok = true;
    let emitted = run(&mut |k: &[u8], v: &[u8]| {
        if ok {
            ok = matches!(expected.get(idx), Some(&(ek, ev)) if bytes::eq(ek, k) && bytes::eq(ev, v));
        }
        idx += 1;
    });
    (ok && emitted == expected.len(), emitted)
}

/// Run all three engines (`Slotted B+Tree`, `Leveled LSM`, `Size-Tiered LSM`) on the exact same
/// deterministic workload trace with lockstep `BTreeMap` oracle verification and 48 scrub frames.
pub fn run_three_engines(cfg: &LabConfig) -> Result<LabRunResult, LabError> {
    let ops = generate_workload(cfg)?;
    run_three_engines_on_ops(cfg, &ops, true)
}

/// Run all three engines like [`run_three_engines`] and also return the result's compact
/// `serde_json` encoding (byte-identical to `serde_json::to_vec(&result)`), producing the
/// encoding and the digest from a single serialization pass.
pub fn run_three_engines_canonical(cfg: &LabConfig) -> Result<(LabRunResult, Vec<u8>), LabError> {
    let ops = generate_workload(cfg)?;
    let mut result = run_three_engines_undigested(cfg, &ops, true)?;
    // Preset runs encode to roughly 150-210 KB; reserve up front to avoid regrowth copies.
    let mut json = Vec::with_capacity(256 * 1024);
    serde_json::to_writer(&mut json, &result)
        .map_err(|e| LabError::invalid("DIGEST_SERIALIZE", e.to_string()))?;
    // `digest_sha256` is the last field, so the canonical body ends with this suffix.
    const EMPTY_DIGEST_TAIL: &[u8] = b"\"digest_sha256\":\"\"}";
    if !json.ends_with(EMPTY_DIGEST_TAIL) {
        return Err(LabError::invalid(
            "DIGEST_SERIALIZE",
            "unexpected canonical JSON layout",
        ));
    }
    let mut hasher = Sha256::new();
    hasher.update(RUN_DIGEST_DOMAIN);
    hasher.update(&json);
    let digest = to_hex(&hasher.finalize());
    // Splice the hex digest into the empty string value: `..."digest_sha256":"<hex>"}`.
    json.truncate(json.len() - 2);
    json.extend_from_slice(digest.as_bytes());
    json.extend_from_slice(b"\"}");
    result.digest_sha256 = digest;
    Ok((result, json))
}

/// Execute a pre-generated operation trace on all three engines.
pub fn run_three_engines_on_ops(
    cfg: &LabConfig,
    ops: &[WorkloadOp],
    verify_oracle: bool,
) -> Result<LabRunResult, LabError> {
    let mut result = run_three_engines_undigested(cfg, ops, verify_oracle)?;
    result.digest_sha256 = canonical_run_digest(&result)?;
    Ok(result)
}

/// [`run_three_engines_on_ops`] with `digest_sha256` left empty.
fn run_three_engines_undigested(
    cfg: &LabConfig,
    ops: &[WorkloadOp],
    verify_oracle: bool,
) -> Result<LabRunResult, LabError> {
    cfg.validate()?;

    let mut btree = SlottedBTreeEngine::new(cfg, true);
    let mut leveled = LsmEngine::new(CompactionStrategy::Leveled, cfg, true);
    let mut tiered = LsmEngine::new(CompactionStrategy::SizeTiered, cfg, true);
    // Ground truth borrows key/value bytes straight from the trace (no copies).
    // Keys are `(prefix16(key), key)`: integer comparisons first, same order as the raw keys.
    let mut oracle: BTreeMap<(u128, &[u8]), &[u8]> = BTreeMap::new();
    let mut expected_scan: Vec<(&[u8], &[u8])> = Vec::new();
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
                if let Some(old) =
                    oracle.insert((bytes::prefix16(key), key.as_slice()), value.as_slice())
                {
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
                if let Some(old) = oracle.remove(&(bytes::prefix16(key), key.as_slice())) {
                    live_logical_bytes =
                        live_logical_bytes.saturating_sub((key.len() + old.len()) as u64);
                }
                btree.delete(op_idx, key);
                leveled.delete(op_idx, key);
                tiered.delete(op_idx, key);
            }
            WorkloadOp::Get { key } => {
                let r_b = btree.get_ref(key);
                let r_l = leveled.get_ref(key);
                let r_t = tiered.get_ref(key);
                if verify_oracle {
                    oracle_checks += 1;
                    let expected = oracle.get(&(bytes::prefix16(key), key.as_slice())).copied();
                    let (ok_b, ok_l, ok_t) = (
                        bytes::eq_opt(r_b, expected),
                        bytes::eq_opt(r_l, expected),
                        bytes::eq_opt(r_t, expected),
                    );
                    if !(ok_b && ok_l && ok_t) {
                        oracle_mismatches += 1;
                        if oracle_first_mismatch.is_none() {
                            oracle_first_mismatch = Some(format!(
                                "op#{op_idx} GET {}: btree_ok={} leveled_ok={} tiered_ok={} exp_some={}",
                                String::from_utf8_lossy(key),
                                ok_b,
                                ok_l,
                                ok_t,
                                expected.is_some()
                            ));
                        }
                    }
                }
            }
            WorkloadOp::Scan { start_key, limit } => {
                if verify_oracle {
                    oracle_checks += 1;
                    expected_scan.clear();
                    expected_scan.extend(
                        oracle
                            .range((
                                Bound::Included((bytes::prefix16(start_key), start_key.as_slice())),
                                Bound::Unbounded,
                            ))
                            .take(*limit)
                            .map(|(&(_, k), &v)| (k, v)),
                    );
                    let expected = expected_scan.as_slice();
                    let (ok_b, len_b) =
                        check_scan(expected, |f| btree.scan_visit(start_key, *limit, f));
                    let (ok_l, len_l) =
                        check_scan(expected, |f| leveled.scan_visit(start_key, *limit, f));
                    let (ok_t, len_t) =
                        check_scan(expected, |f| tiered.scan_visit(start_key, *limit, f));
                    if !(ok_b && ok_l && ok_t) {
                        oracle_mismatches += 1;
                        if oracle_first_mismatch.is_none() {
                            oracle_first_mismatch = Some(format!(
                                "op#{op_idx} SCAN {} lim={limit}: btree_ok={}({}/{}) leveled_ok={}({}/{}) tiered_ok={}({}/{})",
                                String::from_utf8_lossy(start_key),
                                ok_b, len_b, expected.len(),
                                ok_l, len_l, expected.len(),
                                ok_t, len_t, expected.len()
                            ));
                        }
                    }
                } else {
                    btree.scan_visit(start_key, *limit, |_, _| {});
                    leveled.scan_visit(start_key, *limit, |_, _| {});
                    tiered.scan_visit(start_key, *limit, |_, _| {});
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
                    .all(|((k, v), (&(_, ok_k), &ok_v))| bytes::eq(k, ok_k) && bytes::eq(v, ok_v));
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

    Ok(LabRunResult {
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
    })
}

/// Domain-separation prefix hashed ahead of the canonical JSON body.
pub const RUN_DIGEST_DOMAIN: &[u8] = b"btree-vs-lsm-lab/run-digest/v1\n";

/// `std::io::Write` sink feeding SHA-256 through a small staging buffer, so the many tiny
/// writes emitted by `serde_json` reach the hasher in large chunks (the hashed byte stream is
/// unchanged).
struct HashWriter {
    hasher: Sha256,
    buf: Vec<u8>,
}

impl HashWriter {
    const CHUNK: usize = 4096;

    fn new() -> Self {
        Self {
            hasher: Sha256::new(),
            buf: Vec::with_capacity(Self::CHUNK),
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        self.hasher.update(&self.buf);
        self.hasher.finalize()
    }
}

impl std::io::Write for HashWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.buf.len() + data.len() > Self::CHUNK {
            self.hasher.update(&self.buf);
            self.buf.clear();
        }
        if data.len() >= Self::CHUNK {
            self.hasher.update(data);
        } else {
            self.buf.extend_from_slice(data);
        }
        Ok(data.len())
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
    let mut w = HashWriter::new();
    w.hasher.update(RUN_DIGEST_DOMAIN);
    let ser = if result.digest_sha256.is_empty() {
        serde_json::to_writer(&mut w, result)
    } else {
        let mut copy = result.clone();
        copy.digest_sha256.clear();
        serde_json::to_writer(&mut w, &copy)
    };
    ser.map_err(|e| LabError::invalid("DIGEST_SERIALIZE", e.to_string()))?;
    Ok(to_hex(&w.finalize()))
}

/// Fast single-engine execution without oracle or scrub frames.
pub fn run_single_engine_fast(
    engine_kind: EngineKind,
    cfg: &LabConfig,
    ops: &[WorkloadOp],
    live_keys: u64,
    live_logical_bytes: u64,
) -> Result<EngineResult, LabError> {
    run_single_engine(engine_kind, cfg, ops, live_keys, live_logical_bytes, true)
}

/// Like [`run_single_engine_fast`] but skips the per-page / per-SSTable inspector lists
/// (`btree_pages` and `sstables` are left empty); every counter and amplification metric is
/// identical. Used by the Pareto sweep, which only consumes the metrics.
pub fn run_single_engine_metrics(
    engine_kind: EngineKind,
    cfg: &LabConfig,
    ops: &[WorkloadOp],
    live_keys: u64,
    live_logical_bytes: u64,
) -> Result<EngineResult, LabError> {
    run_single_engine(engine_kind, cfg, ops, live_keys, live_logical_bytes, false)
}

fn run_single_engine(
    engine_kind: EngineKind,
    cfg: &LabConfig,
    ops: &[WorkloadOp],
    live_keys: u64,
    live_logical_bytes: u64,
    detailed: bool,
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
                        let _ = btree.get_ref(key);
                    }
                    WorkloadOp::Scan { start_key, limit } => {
                        btree.scan_visit(start_key, *limit, |_, _| {});
                    }
                }
            }
            btree.flush_all_dirty();
            Ok(if detailed {
                btree.snapshot()
            } else {
                btree.snapshot_metrics()
            })
        }
        EngineKind::LeveledLsm | EngineKind::SizeTieredLsm => {
            let strategy = if engine_kind == EngineKind::LeveledLsm {
                CompactionStrategy::Leveled
            } else {
                CompactionStrategy::SizeTiered
            };
            let mut lsm = LsmEngine::new(strategy, cfg, false);
            for (idx, op) in ops.iter().enumerate() {
                let op_idx = idx as u32;
                match op {
                    WorkloadOp::Put { key, value } => lsm.put(op_idx, key, value),
                    WorkloadOp::Delete { key } => lsm.delete(op_idx, key),
                    WorkloadOp::Get { key } => {
                        let _ = lsm.get_ref(key);
                    }
                    WorkloadOp::Scan { start_key, limit } => {
                        lsm.scan_visit(start_key, *limit, |_, _| {});
                    }
                }
            }
            lsm.flush_final(final_op);
            lsm.set_live_logical(live_keys, live_logical_bytes);
            Ok(if detailed {
                lsm.snapshot()
            } else {
                lsm.snapshot_metrics()
            })
        }
    }
}
