use storage_core::model::{EngineKind, FilterKind, LabConfig, WorkloadOp};
use storage_core::pareto::{
    dominates, frontier_2d, live_after, pareto_3d, run_pareto, run_pareto_on_ops, Axis,
    ParetoPoint, PointSource, SweepSpec, PINNED_SWEEP, SWEEP_POINTS,
};
use storage_core::{generate_workload, list_presets, preset_by_slug, run_single_engine_fast};

#[test]
fn pinned_sweep_is_exactly_the_plan_13_points_in_order() {
    use EngineKind::{LeveledLsm as L, SizeTieredLsm as T};
    use FilterKind::{Bloom, None as NoFilter, Ribbon};
    let bt = |f, b| SweepSpec::Btree {
        fill_factor: f,
        buffer_pool_pages: b,
    };
    let lsm = |e, t, f, k| SweepSpec::Lsm {
        engine: e,
        size_ratio: t,
        filter_kind: f,
        bits_per_key: k,
    };
    let expected = [
        bt(60, 32),
        bt(75, 32),
        bt(90, 32),
        bt(95, 64),
        lsm(L, 3, Ribbon, 10),
        lsm(L, 4, Ribbon, 10),
        lsm(L, 6, Ribbon, 10),
        lsm(L, 10, Ribbon, 10),
        lsm(L, 4, Bloom, 10),
        lsm(T, 3, Ribbon, 10),
        lsm(T, 4, Ribbon, 10),
        lsm(T, 6, Ribbon, 10),
        lsm(T, 4, NoFilter, 0),
    ];
    assert_eq!(SWEEP_POINTS, 13);
    assert_eq!(PINNED_SWEEP, expected);
}

#[test]
fn sweep_points_equal_direct_fast_runs_on_the_same_active_trace() {
    let cfg = preset_by_slug("negative-lookup-storm").expect("preset");
    let ops = generate_workload(&cfg).expect("ops");
    let res = run_pareto_on_ops(&cfg, &ops).expect("pareto");
    assert_eq!(res.points.len(), SWEEP_POINTS + 3);
    assert_eq!(res.ops, cfg.ops);
    let (lk, lb) = live_after(&ops);
    assert_eq!((res.live_keys, res.live_logical_bytes), (lk, lb));
    for (i, spec) in PINNED_SWEEP.iter().enumerate() {
        let p = &res.points[i];
        assert_eq!(p.index as usize, i);
        assert_eq!(p.source, PointSource::Sweep);
        assert_eq!(p.engine, spec.engine());
        let direct = run_single_engine_fast(spec.engine(), &spec.apply(&cfg), &ops, lk, lb)
            .expect("direct run");
        assert_eq!(p.waf.to_bits(), direct.waf.to_bits(), "WAF point {i}");
        assert_eq!(p.raf.map(f64::to_bits), direct.raf.map(f64::to_bits));
        assert_eq!(p.saf.to_bits(), direct.saf.to_bits(), "SAF point {i}");
    }
    let engines: Vec<EngineKind> = res.points[13..].iter().map(|p| p.engine).collect();
    assert_eq!(
        engines,
        [
            EngineKind::SlottedBtree,
            EngineKind::LeveledLsm,
            EngineKind::SizeTieredLsm
        ]
    );
    assert!(res.points[13..]
        .iter()
        .all(|p| p.source == PointSource::Active));
}

#[test]
fn active_points_reuse_identical_sweep_configs_and_compute_others() {
    let cfg = preset_by_slug("random-write-heavy").expect("preset");
    let res = run_pareto(&cfg).expect("pareto");
    let reuse: Vec<Option<u8>> = res.points[13..].iter().map(|p| p.same_as_sweep).collect();
    assert_eq!(reuse, [Some(2), Some(5), Some(10)]);

    let mut custom = cfg.clone();
    custom.fill_factor = 80;
    custom.size_ratio = 5;
    let ops = generate_workload(&custom).expect("ops");
    let (lk, lb) = live_after(&ops);
    let res2 = run_pareto_on_ops(&custom, &ops).expect("pareto");
    for (k, engine) in [
        EngineKind::SlottedBtree,
        EngineKind::LeveledLsm,
        EngineKind::SizeTieredLsm,
    ]
    .into_iter()
    .enumerate()
    {
        let p = &res2.points[13 + k];
        assert_eq!(p.same_as_sweep, None);
        let direct = run_single_engine_fast(engine, &custom, &ops, lk, lb).expect("direct");
        assert_eq!(p.waf.to_bits(), direct.waf.to_bits());
        assert_eq!(p.saf.to_bits(), direct.saf.to_bits());
    }
}

fn coords(p: &ParetoPoint) -> [f64; 3] {
    [p.waf, p.raf.unwrap_or(f64::INFINITY), p.saf]
}

#[test]
fn pareto_3d_is_exact_non_dominated_set_for_all_presets() {
    for preset in list_presets() {
        let res = run_pareto(&preset.config).expect("pareto");
        let set: Vec<usize> = res.pareto_3d.iter().map(|&i| i as usize).collect();
        assert!(!set.is_empty());
        assert!(set.windows(2).all(|w| w[0] < w[1]), "ascending order");
        for (i, p) in res.points.iter().enumerate() {
            let dominated = res.points.iter().any(|q| dominates(&coords(q), &coords(p)));
            assert_eq!(set.contains(&i), !dominated, "{} point {i}", preset.slug);
            assert_eq!(p.on_pareto_3d, !dominated);
        }
    }
}

fn check_frontier(
    points: &[ParetoPoint],
    f: &[u8],
    x: fn(&ParetoPoint) -> Option<f64>,
    y: fn(&ParetoPoint) -> Option<f64>,
) {
    let eligible: Vec<&ParetoPoint> = points
        .iter()
        .filter(|p| x(p).is_some() && y(p).is_some())
        .collect();
    for p in &eligible {
        let dominated = eligible.iter().any(|q| {
            dominates(
                &[x(q).unwrap_or(0.0), y(q).unwrap_or(0.0)],
                &[x(p).unwrap_or(0.0), y(p).unwrap_or(0.0)],
            )
        });
        assert_eq!(f.contains(&p.index), !dominated, "point {}", p.index);
    }
    // Staircase: x non-decreasing, y non-increasing.
    for w in f.windows(2) {
        let (a, b) = (&points[w[0] as usize], &points[w[1] as usize]);
        assert!(x(a) <= x(b));
        assert!(y(a) >= y(b));
    }
}

#[test]
fn two_d_frontiers_are_lower_left_staircases() {
    let waf = |p: &ParetoPoint| Some(p.waf);
    let raf = |p: &ParetoPoint| p.raf;
    let saf = |p: &ParetoPoint| Some(p.saf);
    for preset in list_presets() {
        let res = run_pareto(&preset.config).expect("pareto");
        check_frontier(&res.points, &res.frontier_waf_raf, waf, raf);
        check_frontier(&res.points, &res.frontier_waf_saf, waf, saf);
        check_frontier(&res.points, &res.frontier_raf_saf, raf, saf);
    }
}

#[test]
fn rum_tradeoff_visible_in_sweep_for_random_writes() {
    let res = run_pareto(&preset_by_slug("random-write-heavy").expect("preset")).expect("run");
    let max_tiered_waf = res.points[9..13].iter().map(|p| p.waf).fold(0.0, f64::max);
    let min_btree_waf = res.points[0..4]
        .iter()
        .map(|p| p.waf)
        .fold(f64::MAX, f64::min);
    assert!(
        max_tiered_waf < min_btree_waf,
        "{max_tiered_waf} vs {min_btree_waf}"
    );
    // A Tiered point always reaches the WAF x SAF frontier (lowest WAF).
    assert!(res.frontier_waf_saf.iter().any(|&i| (9..13).contains(&i)));
}

fn synth(index: u8, waf: f64, raf: Option<f64>, saf: f64) -> ParetoPoint {
    ParetoPoint {
        index,
        source: PointSource::Sweep,
        engine: EngineKind::SlottedBtree,
        label: String::new(),
        fill_factor: 90,
        buffer_pool_pages: 32,
        size_ratio: 4,
        filter_kind: FilterKind::Ribbon,
        bits_per_key: 10,
        waf,
        raf,
        point_raf: raf,
        scan_raf: None,
        saf,
        pages_written: 0,
        foreground_pages_read: 0,
        disk_bytes: 0,
        same_as_sweep: None,
        on_pareto_3d: false,
    }
}

#[test]
fn missing_raf_rule_all_missing_reduces_to_waf_saf() {
    let pts = vec![
        synth(0, 1.0, None, 3.0),
        synth(1, 2.0, None, 2.0),
        synth(2, 3.0, None, 3.0), // dominated by 1
        synth(3, 0.5, None, 9.0),
    ];
    assert_eq!(pareto_3d(&pts), vec![0, 1, 3]);
    assert_eq!(frontier_2d(&pts, Axis::Waf, Axis::Saf), vec![3, 0, 1]);
    assert!(frontier_2d(&pts, Axis::Waf, Axis::Raf).is_empty());
    assert!(frontier_2d(&pts, Axis::Raf, Axis::Saf).is_empty());
}

#[test]
fn missing_raf_rule_mixed_ranks_missing_as_worst_and_excludes_from_raf_planes() {
    let pts = vec![
        synth(0, 2.0, Some(1.0), 2.0),
        synth(1, 2.0, None, 2.0), // same WAF/SAF, missing RAF -> dominated by 0
        synth(2, 1.0, None, 5.0), // best WAF -> survives despite missing RAF
        synth(3, 3.0, Some(0.5), 3.0), // best RAF -> survives
        synth(4, 3.0, Some(0.5), 3.0), // exact duplicate of 3 -> both kept
    ];
    assert_eq!(pareto_3d(&pts), vec![0, 2, 3, 4]);
    assert_eq!(frontier_2d(&pts, Axis::Waf, Axis::Raf), vec![0, 3, 4]);
    assert_eq!(frontier_2d(&pts, Axis::Raf, Axis::Saf), vec![3, 4, 0]);
    assert_eq!(frontier_2d(&pts, Axis::Waf, Axis::Saf), vec![2, 0, 1]);
}

#[test]
fn write_only_trace_has_no_raf_and_empty_raf_frontiers() {
    let cfg = LabConfig {
        put_weight: 1.0,
        get_weight: 0.0,
        ops: 1200,
        ..LabConfig::default()
    };
    let ops = generate_workload(&cfg).expect("ops");
    assert!(ops.iter().all(|o| matches!(o, WorkloadOp::Put { .. })));
    let res = run_pareto_on_ops(&cfg, &ops).expect("pareto");
    assert!(res.points.iter().all(|p| p.raf.is_none()));
    assert!(res.frontier_waf_raf.is_empty() && res.frontier_raf_saf.is_empty());
    assert_eq!(res.pareto_3d, {
        let mut v = res.frontier_waf_saf.clone();
        v.sort_unstable();
        v
    });
}

#[test]
fn pareto_output_is_deterministic_and_validates_config() {
    let cfg = preset_by_slug("tombstone-delete-churn").expect("preset");
    let a = serde_json::to_string(&run_pareto(&cfg).expect("a")).expect("json");
    let b = serde_json::to_string(&run_pareto(&cfg).expect("b")).expect("json");
    assert_eq!(a, b);
    let mut bad = cfg;
    bad.size_ratio = 1;
    assert_eq!(
        run_pareto(&bad).expect_err("invalid").code,
        "INVALID_SIZE_RATIO"
    );
}
