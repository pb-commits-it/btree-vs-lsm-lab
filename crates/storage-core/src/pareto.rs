//! Pinned 13-point RUM sweep plus the 3 active engine points, with the exact 3D
//! non-dominated set over `(WAF, RAF, SAF)` and 2D lower-left frontiers.
//!
//! Every point runs `run_single_engine_metrics` (oracle, scrub recorder and inspector lists off) on the SAME
//! operation trace generated from the active configuration; each sweep point overrides only
//! its pinned engine parameters.
//!
//! # Missing RAF rule
//!
//! `RAF` is `None` when the trace contains no `GET`/`SCAN` operations. Because every point runs
//! the same trace this is all-or-nothing in practice, but the rule is defined per point:
//!
//! * **3D set:** a missing `RAF` ranks as `+inf` (worse than any measured value). Two points
//!   that both lack `RAF` tie on that axis, so when every point lacks `RAF` the 3D set reduces
//!   exactly to the `WAF x SAF` non-dominated set.
//! * **2D frontiers with an `RAF` axis** (`WAF x RAF`, `RAF x SAF`): points without `RAF` are
//!   excluded because they cannot be placed on that plane (the frontier may be empty).
//!
//! Dominance is the usual minimisation rule: `a` dominates `b` iff `a <= b` on every axis and
//! `a < b` on at least one. Points with identical coordinates do not dominate each other, so
//! duplicates are all kept. Any non-finite `WAF`/`SAF` value ranks as `+inf`.

use crate::model::{EngineKind, FilterKind, LabConfig, LabError, WorkloadOp};
use crate::sim::run_single_engine_metrics;
use crate::workload::generate_workload;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Number of pinned sweep points.
pub const SWEEP_POINTS: usize = 13;

/// One pinned engine parameter override of the sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SweepSpec {
    Btree {
        fill_factor: u8,
        buffer_pool_pages: u16,
    },
    Lsm {
        engine: EngineKind,
        size_ratio: u8,
        filter_kind: FilterKind,
        bits_per_key: u8,
    },
}

const fn bt(fill_factor: u8, buffer_pool_pages: u16) -> SweepSpec {
    SweepSpec::Btree {
        fill_factor,
        buffer_pool_pages,
    }
}

const fn lsm(engine: EngineKind, size_ratio: u8, filter_kind: FilterKind, bpk: u8) -> SweepSpec {
    SweepSpec::Lsm {
        engine,
        size_ratio,
        filter_kind,
        bits_per_key: bpk,
    }
}

/// The exact pinned 13-point sweep (plan section 2.3), in order.
pub const PINNED_SWEEP: [SweepSpec; SWEEP_POINTS] = [
    bt(60, 32),
    bt(75, 32),
    bt(90, 32),
    bt(95, 64),
    lsm(EngineKind::LeveledLsm, 3, FilterKind::Ribbon, 10),
    lsm(EngineKind::LeveledLsm, 4, FilterKind::Ribbon, 10),
    lsm(EngineKind::LeveledLsm, 6, FilterKind::Ribbon, 10),
    lsm(EngineKind::LeveledLsm, 10, FilterKind::Ribbon, 10),
    lsm(EngineKind::LeveledLsm, 4, FilterKind::Bloom, 10),
    lsm(EngineKind::SizeTieredLsm, 3, FilterKind::Ribbon, 10),
    lsm(EngineKind::SizeTieredLsm, 4, FilterKind::Ribbon, 10),
    lsm(EngineKind::SizeTieredLsm, 6, FilterKind::Ribbon, 10),
    lsm(EngineKind::SizeTieredLsm, 4, FilterKind::None, 0),
];

impl SweepSpec {
    pub fn engine(self) -> EngineKind {
        match self {
            Self::Btree { .. } => EngineKind::SlottedBtree,
            Self::Lsm { engine, .. } => engine,
        }
    }

    /// Apply this override to a copy of the active configuration.
    pub fn apply(self, base: &LabConfig) -> LabConfig {
        let mut cfg = base.clone();
        match self {
            Self::Btree {
                fill_factor,
                buffer_pool_pages,
            } => {
                cfg.fill_factor = fill_factor;
                cfg.buffer_pool_pages = buffer_pool_pages;
            }
            Self::Lsm {
                size_ratio,
                filter_kind,
                bits_per_key,
                ..
            } => {
                cfg.size_ratio = size_ratio;
                cfg.filter_kind = filter_kind;
                cfg.bits_per_key = bits_per_key;
            }
        }
        cfg
    }

    /// The spec describing the active configuration's own point for `engine`.
    pub fn active_for(engine: EngineKind, cfg: &LabConfig) -> Self {
        match engine {
            EngineKind::SlottedBtree => bt(cfg.fill_factor, cfg.buffer_pool_pages),
            EngineKind::LeveledLsm | EngineKind::SizeTieredLsm => {
                lsm(engine, cfg.size_ratio, cfg.filter_kind, cfg.bits_per_key)
            }
        }
    }

    fn label(self) -> String {
        match self {
            Self::Btree {
                fill_factor,
                buffer_pool_pages,
            } => format!("B+Tree fill={fill_factor}% bp={buffer_pool_pages}"),
            Self::Lsm {
                engine,
                size_ratio,
                filter_kind,
                bits_per_key,
            } => {
                let e = if engine == EngineKind::LeveledLsm {
                    "Leveled"
                } else {
                    "Tiered"
                };
                let f = match filter_kind {
                    FilterKind::None => "None",
                    FilterKind::Bloom => "Bloom",
                    FilterKind::Ribbon => "Ribbon",
                };
                format!("{e} T={size_ratio} {f} {bits_per_key}")
            }
        }
    }
}

/// Origin of a frontier point.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointSource {
    Sweep,
    Active,
}

/// One engine configuration evaluated on the shared trace.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParetoPoint {
    /// Position in `ParetoResult::points` (0..13 sweep, 13..16 active).
    pub index: u8,
    pub source: PointSource,
    pub engine: EngineKind,
    pub label: String,
    pub fill_factor: u8,
    pub buffer_pool_pages: u16,
    pub size_ratio: u8,
    pub filter_kind: FilterKind,
    pub bits_per_key: u8,
    pub waf: f64,
    pub raf: Option<f64>,
    /// Pages read per foreground GET (`None` when the trace has no GETs).
    pub point_raf: Option<f64>,
    /// Pages read per foreground SCAN (`None` when the trace has no SCANs).
    pub scan_raf: Option<f64>,
    /// `None` when the trace ends with no live logical bytes (SAF undefined).
    pub saf: Option<f64>,
    pub pages_written: u64,
    pub foreground_pages_read: u64,
    pub disk_bytes: u64,
    /// For active points whose configuration equals a sweep point, that sweep index
    /// (the engine run is deterministic, so its metrics are reused rather than recomputed).
    pub same_as_sweep: Option<u8>,
    /// Member of the exact 3D non-dominated set.
    pub on_pareto_3d: bool,
}

/// Full sweep output with frontier index lists (ascending / staircase order).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParetoResult {
    pub preset_slug: String,
    pub ops: u32,
    pub live_keys: u64,
    pub live_logical_bytes: u64,
    pub wal_enabled: bool,
    pub points: Vec<ParetoPoint>,
    /// Indices of the 3D non-dominated set, ascending.
    pub pareto_3d: Vec<u8>,
    /// 2D lower-left frontiers, sorted by x ascending then y ascending then index.
    pub frontier_waf_raf: Vec<u8>,
    pub frontier_waf_saf: Vec<u8>,
    pub frontier_raf_saf: Vec<u8>,
    pub raf_missing_rule: String,
    pub saf_missing_rule: String,
}

/// Human-readable statement of the missing-RAF rule embedded in every result.
pub const RAF_MISSING_RULE: &str = "3D: missing RAF ranks as +inf (ties with other missing RAF); \
2D WAF-RAF and RAF-SAF: points without RAF are excluded";

/// Human-readable statement of the undefined-SAF rule embedded in every result.
pub const SAF_MISSING_RULE: &str =
    "SAF is undefined when no live logical bytes remain: such points \
are excluded from the 3D set and from the WAF-SAF and RAF-SAF frontiers, and kept in WAF-RAF";

/// Live key count and live logical bytes after replaying `ops` (matches the lockstep oracle).
pub fn live_after(ops: &[WorkloadOp]) -> (u64, u64) {
    let mut live: BTreeMap<&[u8], u64> = BTreeMap::new();
    let mut bytes: u64 = 0;
    for op in ops {
        match op {
            WorkloadOp::Put { key, value } => {
                let sz = (key.len() + value.len()) as u64;
                if let Some(old) = live.insert(key.as_slice(), sz) {
                    bytes = bytes.saturating_sub(old);
                }
                bytes += sz;
            }
            WorkloadOp::Delete { key } => {
                if let Some(old) = live.remove(key.as_slice()) {
                    bytes = bytes.saturating_sub(old);
                }
            }
            WorkloadOp::Get { .. } | WorkloadOp::Scan { .. } => {}
        }
    }
    (live.len() as u64, bytes)
}

fn rank(v: Option<f64>) -> f64 {
    match v {
        Some(x) if !x.is_nan() => x,
        _ => f64::INFINITY,
    }
}

/// `true` iff `a` dominates `b` under minimisation (`<=` everywhere, `<` somewhere).
pub fn dominates(a: &[f64], b: &[f64]) -> bool {
    let mut strictly = false;
    for (x, y) in a.iter().zip(b) {
        if x > y {
            return false;
        }
        if x < y {
            strictly = true;
        }
    }
    strictly
}

/// Indices (ascending) of the non-dominated members of `coords`.
pub fn non_dominated(coords: &[Vec<f64>]) -> Vec<usize> {
    (0..coords.len())
        .filter(|&i| {
            !coords
                .iter()
                .enumerate()
                .any(|(j, c)| j != i && dominates(c, &coords[i]))
        })
        .collect()
}

/// 3D `(WAF, RAF, SAF)` non-dominated set using the missing-RAF rule; points with an
/// undefined SAF are excluded (see [`SAF_MISSING_RULE`]).
pub fn pareto_3d(points: &[ParetoPoint]) -> Vec<u8> {
    let eligible: Vec<&ParetoPoint> = points
        .iter()
        .filter(|p| p.saf.is_some_and(|v| !v.is_nan()))
        .collect();
    let coords: Vec<Vec<f64>> = eligible
        .iter()
        .map(|p| vec![rank(Some(p.waf)), rank(p.raf), rank(p.saf)])
        .collect();
    non_dominated(&coords)
        .into_iter()
        .map(|i| eligible[i].index)
        .collect()
}

/// Axis selector for 2D frontiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Axis {
    Waf,
    Raf,
    Saf,
}

fn axis_value(p: &ParetoPoint, a: Axis) -> Option<f64> {
    match a {
        Axis::Waf => Some(rank(Some(p.waf))),
        Axis::Raf => p.raf.filter(|v| !v.is_nan()),
        Axis::Saf => p.saf.filter(|v| !v.is_nan()),
    }
}

/// 2D lower-left frontier over `(x, y)`, sorted by x asc, y asc, index asc.
pub fn frontier_2d(points: &[ParetoPoint], x: Axis, y: Axis) -> Vec<u8> {
    let eligible: Vec<(f64, f64, u8)> = points
        .iter()
        .filter_map(|p| Some((axis_value(p, x)?, axis_value(p, y)?, p.index)))
        .collect();
    let coords: Vec<Vec<f64>> = eligible.iter().map(|&(a, b, _)| vec![a, b]).collect();
    let mut members: Vec<(f64, f64, u8)> = non_dominated(&coords)
        .into_iter()
        .map(|i| eligible[i])
        .collect();
    members.sort_by(|a, b| {
        a.0.total_cmp(&b.0)
            .then(a.1.total_cmp(&b.1))
            .then(a.2.cmp(&b.2))
    });
    members.into_iter().map(|m| m.2).collect()
}

fn make_point(
    index: u8,
    source: PointSource,
    spec: SweepSpec,
    cfg: &LabConfig,
    res: &crate::model::EngineResult,
) -> ParetoPoint {
    ParetoPoint {
        index,
        source,
        engine: spec.engine(),
        label: match source {
            PointSource::Sweep => spec.label(),
            PointSource::Active => format!("Active {}", spec.label()),
        },
        fill_factor: cfg.fill_factor,
        buffer_pool_pages: cfg.buffer_pool_pages,
        size_ratio: cfg.size_ratio,
        filter_kind: cfg.filter_kind,
        bits_per_key: cfg.bits_per_key,
        waf: res.waf,
        raf: res.raf,
        point_raf: res.point_raf,
        scan_raf: res.scan_raf,
        saf: res.saf,
        pages_written: res.stats.physical_pages_written
            + if cfg.wal_enabled {
                res.stats.wal_pages_written
            } else {
                0
            },
        foreground_pages_read: res.stats.point_pages_read + res.stats.scan_pages_read,
        disk_bytes: res.stats.disk_bytes_total,
        same_as_sweep: None,
        on_pareto_3d: false,
    }
}

/// Run the pinned sweep plus the 3 active engine points on `ops`.
pub fn run_pareto_on_ops(cfg: &LabConfig, ops: &[WorkloadOp]) -> Result<ParetoResult, LabError> {
    cfg.validate()?;
    let (live_keys, live_bytes) = live_after(ops);
    let mut points: Vec<ParetoPoint> = Vec::with_capacity(SWEEP_POINTS + 3);

    for (i, spec) in PINNED_SWEEP.iter().enumerate() {
        let pcfg = spec.apply(cfg);
        let res = run_single_engine_metrics(spec.engine(), &pcfg, ops, live_keys, live_bytes)?;
        points.push(make_point(i as u8, PointSource::Sweep, *spec, &pcfg, &res));
    }

    for engine in [
        EngineKind::SlottedBtree,
        EngineKind::LeveledLsm,
        EngineKind::SizeTieredLsm,
    ] {
        let spec = SweepSpec::active_for(engine, cfg);
        let index = points.len() as u8;
        let label = format!("Active {}", spec.label());
        // `spec.apply(cfg)` only rewrites the overridden fields, so an equal spec implies an
        // identical configuration and therefore (deterministically) identical metrics.
        let point = match PINNED_SWEEP.iter().position(|s| *s == spec) {
            Some(j) => {
                let mut p = points[j].clone();
                p.index = index;
                p.source = PointSource::Active;
                p.label = label;
                p.same_as_sweep = Some(j as u8);
                p
            }
            None => {
                let res = run_single_engine_metrics(engine, cfg, ops, live_keys, live_bytes)?;
                make_point(index, PointSource::Active, spec, cfg, &res)
            }
        };
        points.push(point);
    }

    let set3 = pareto_3d(&points);
    for &i in &set3 {
        points[i as usize].on_pareto_3d = true;
    }

    Ok(ParetoResult {
        preset_slug: cfg.preset_slug.clone(),
        ops: ops.len() as u32,
        live_keys,
        live_logical_bytes: live_bytes,
        wal_enabled: cfg.wal_enabled,
        frontier_waf_raf: frontier_2d(&points, Axis::Waf, Axis::Raf),
        frontier_waf_saf: frontier_2d(&points, Axis::Waf, Axis::Saf),
        frontier_raf_saf: frontier_2d(&points, Axis::Raf, Axis::Saf),
        pareto_3d: set3,
        points,
        raf_missing_rule: RAF_MISSING_RULE.to_string(),
        saf_missing_rule: SAF_MISSING_RULE.to_string(),
    })
}

/// Generate the active trace and run the full sweep.
pub fn run_pareto(cfg: &LabConfig) -> Result<ParetoResult, LabError> {
    let ops = generate_workload(cfg)?;
    run_pareto_on_ops(cfg, &ops)
}
