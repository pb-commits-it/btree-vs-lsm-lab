//! The workload generator honours the configured operation mix, warmup and miss ratio.

use std::collections::BTreeMap;
use storage_core::model::{KeyDistribution, LabConfig, WorkloadOp};
use storage_core::{generate_workload, run_three_engines};

const DISTS: [KeyDistribution; 4] = [
    KeyDistribution::Uniform,
    KeyDistribution::Zipfian,
    KeyDistribution::Sequential,
    KeyDistribution::RollingQueue,
];

fn cfg(dist: KeyDistribution, w: [f64; 4], warmup: u32, ops: u32) -> LabConfig {
    LabConfig {
        preset_slug: "custom".to_string(),
        seed: 99,
        ops,
        key_space: 4096,
        key_bytes: 16,
        value_bytes: 32,
        distribution: dist,
        put_weight: w[0],
        get_weight: w[1],
        scan_weight: w[2],
        delete_weight: w[3],
        warmup_puts: warmup,
        ..LabConfig::default()
    }
}

/// `[puts, gets, scans, deletes]` in `ops[from..]`.
fn counts(ops: &[WorkloadOp], from: usize) -> [usize; 4] {
    let mut c = [0usize; 4];
    for op in &ops[from..] {
        let i = match op {
            WorkloadOp::Put { .. } => 0,
            WorkloadOp::Get { .. } => 1,
            WorkloadOp::Scan { .. } => 2,
            WorkloadOp::Delete { .. } => 3,
        };
        c[i] += 1;
    }
    c
}

#[test]
fn operation_mix_matches_weights_for_every_distribution() {
    let weights = [
        [0.4, 0.3, 0.1, 0.2],
        [0.0, 0.0, 0.0, 1.0],
        [0.1, 0.0, 0.0, 0.9],
        [0.0, 1.0, 0.0, 0.0],
        [0.25, 0.25, 0.25, 0.25],
    ];
    for dist in DISTS {
        for w in weights {
            for warmup in [0u32, 500] {
                let c = cfg(dist, w, warmup, 10_000);
                let ops = generate_workload(&c).unwrap();
                assert_eq!(ops.len(), 10_000);
                let n = counts(&ops, warmup as usize);
                let total = (10_000 - warmup) as f64;
                for k in 0..4 {
                    let got = n[k] as f64 / total;
                    if w[k] == 0.0 {
                        assert_eq!(
                            n[k], 0,
                            "{dist:?} {w:?} warmup {warmup}: type {k} has weight 0"
                        );
                    } else {
                        assert!(
                            (got - w[k]).abs() < 0.02,
                            "{dist:?} {w:?} warmup {warmup}: type {k} share {got:.4} vs {}",
                            w[k]
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn warmup_is_exactly_the_configured_number_of_puts() {
    for dist in DISTS {
        for warmup in [0u32, 1, 15, 2_000, 3_500, 4_000] {
            // GET-only after warmup: every PUT in the trace is a warmup PUT.
            let c = cfg(dist, [0.0, 1.0, 0.0, 0.0], warmup, 4_000);
            let ops = generate_workload(&c).unwrap();
            let n = counts(&ops, 0);
            assert_eq!(n[0], warmup as usize, "{dist:?} warmup {warmup}");
            assert!(ops[..warmup as usize]
                .iter()
                .all(|o| matches!(o, WorkloadOp::Put { .. })));
        }
    }
    let mut c = cfg(
        KeyDistribution::RollingQueue,
        [0.5, 0.5, 0.0, 0.0],
        4_001,
        4_000,
    );
    assert!(c.validate().is_err(), "warmup above ops is rejected");
    c.warmup_puts = 4_000;
    assert!(c.validate().is_ok());
}

#[test]
fn zero_scan_weight_never_produces_a_scan() {
    // Delete-heavy rolling queues drain the queue: an unavailable DELETE stays a DELETE.
    for w in [
        [0.3, 0.0, 0.0, 0.7],
        [0.0, 0.0, 0.0, 1.0],
        [0.42, 0.16, 0.0, 0.42],
    ] {
        for warmup in [0u32, 16, 1_400] {
            let c = cfg(KeyDistribution::RollingQueue, w, warmup, 4_000);
            let ops = generate_workload(&c).unwrap();
            assert_eq!(counts(&ops, 0)[2], 0, "{w:?} warmup {warmup}");
        }
    }
}

/// Replay `ops` against an ordered map; returns the GET results.
fn oracle_gets(ops: &[WorkloadOp]) -> Vec<Option<Vec<u8>>> {
    let mut map: BTreeMap<Vec<u8>, Vec<u8>> = BTreeMap::new();
    let mut out = Vec::new();
    for op in ops {
        match op {
            WorkloadOp::Put { key, value } => {
                map.insert(key.clone(), value.clone());
            }
            WorkloadOp::Delete { key } => {
                map.remove(key);
            }
            WorkloadOp::Get { key } => out.push(map.get(key).cloned()),
            WorkloadOp::Scan { .. } => {}
        }
    }
    out
}

#[test]
fn missing_gets_are_absent_in_the_oracle() {
    for dist in DISTS {
        let mut c = cfg(dist, [0.5, 0.4, 0.0, 0.1], 1_000, 6_000);
        c.missing_get_ratio = 1.0;
        let ops = generate_workload(&c).unwrap();
        let gets = oracle_gets(&ops);
        assert!(gets.len() > 1_500);
        assert!(
            gets.iter().all(Option::is_none),
            "{dist:?}: a missing GET found a key"
        );
    }
}

#[test]
fn present_gets_on_a_rolling_queue_hit_live_keys() {
    let c = cfg(
        KeyDistribution::RollingQueue,
        [0.4, 0.3, 0.0, 0.3],
        500,
        6_000,
    );
    let ops = generate_workload(&c).unwrap();
    let gets = oracle_gets(&ops);
    assert!(
        gets.iter().all(Option::is_some),
        "missing_get_ratio 0 reads only live keys"
    );
}

#[test]
fn delete_only_and_empty_queue_traces_run_cleanly() {
    for (w, warmup) in [
        ([0.0, 0.0, 0.0, 1.0], 100u32),
        ([0.0, 0.0, 0.0, 1.0], 0),
        ([0.0, 1.0, 0.0, 0.0], 0),
        ([0.3, 0.0, 0.2, 0.5], 0),
    ] {
        let mut c = cfg(KeyDistribution::RollingQueue, w, warmup, 2_000);
        c.missing_get_ratio = 0.5;
        let res = run_three_engines(&c).unwrap();
        assert_eq!(res.oracle_mismatches, 0, "{w:?} warmup {warmup}");
        assert_eq!(res.ops_executed, 2_000);
    }
}
