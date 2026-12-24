//! Empirical Ribbon vs Bloom vs None false-positive-rate probe (Filter Lab).

use crate::filter::{BloomFilter, RibbonFilter};
use crate::model::{FilterKind, LabError};
use crate::workload::format_key;
use serde::{Deserialize, Serialize};

/// Maximum keys inserted into a probe filter.
pub const MAX_PROBE_KEYS: u32 = 10_000;
/// Maximum absent-key probes per filter.
pub const MAX_PROBE_QUERIES: u32 = 100_000;
/// Key length used for probe keys.
pub const PROBE_KEY_BYTES: usize = 16;

/// Measured outcome for one filter kind.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilterProbeStats {
    pub kind: FilterKind,
    pub serialized_bytes: u64,
    pub false_positives: u64,
    pub false_negatives: u64,
    pub empirical_fpr: f64,
    pub theoretical_fpr: f64,
    /// Ribbon only: band width and fingerprint bits (0 otherwise).
    pub ribbon_width: u32,
    pub ribbon_r_bits: u8,
    /// Ribbon only: `true` if the GF(2) solve failed and no Ribbon could be built.
    pub ribbon_solve_failed: bool,
}

/// Full Filter Lab probe result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilterProbeResult {
    pub n_keys: u32,
    pub n_probes: u32,
    pub bits_per_key: u8,
    pub seed: u64,
    pub filters: Vec<FilterProbeStats>,
    /// `bloom_fpr / ribbon_fpr` (None when Ribbon recorded zero false positives).
    pub bloom_over_ribbon: Option<f64>,
}

/// Build Bloom and Ribbon over `n_keys` present keys (even ids) and probe `n_probes`
/// guaranteed-absent keys (odd ids). `None` is the no-filter baseline (FPR 1.0).
pub fn probe_filters(
    n_keys: u32,
    n_probes: u32,
    bits_per_key: u8,
    seed: u64,
) -> Result<FilterProbeResult, LabError> {
    if !(1..=MAX_PROBE_KEYS).contains(&n_keys) {
        return Err(LabError::invalid(
            "INVALID_PROBE_KEYS",
            format!("n_keys must be in 1..={MAX_PROBE_KEYS}"),
        ));
    }
    if !(1..=MAX_PROBE_QUERIES).contains(&n_probes) {
        return Err(LabError::invalid(
            "INVALID_PROBE_QUERIES",
            format!("n_probes must be in 1..={MAX_PROBE_QUERIES}"),
        ));
    }
    if !(1..=16).contains(&bits_per_key) {
        return Err(LabError::invalid(
            "INVALID_BPK",
            "bits_per_key must be in 1..=16",
        ));
    }
    let keys: Vec<Vec<u8>> = (0..n_keys)
        .map(|i| format_key(b'k', i * 2, PROBE_KEY_BYTES))
        .collect();
    let refs: Vec<&[u8]> = keys.iter().map(Vec::as_slice).collect();
    let bloom = BloomFilter::build(&refs, bits_per_key, seed);
    let ribbon = RibbonFilter::try_build(&refs, bits_per_key, seed);

    let bloom_fn = refs.iter().filter(|k| !bloom.contains(k)).count() as u64;
    let ribbon_fn = ribbon
        .as_ref()
        .map_or(0, |r| refs.iter().filter(|k| !r.contains(k)).count() as u64);

    let mut bloom_fp = 0u64;
    let mut ribbon_fp = 0u64;
    for p in 0..n_probes {
        let key = format_key(b'k', p * 2 + 1, PROBE_KEY_BYTES);
        if bloom.contains(&key) {
            bloom_fp += 1;
        }
        if ribbon.as_ref().is_some_and(|r| r.contains(&key)) {
            ribbon_fp += 1;
        }
    }
    let np = n_probes as f64;
    let none = FilterProbeStats {
        kind: FilterKind::None,
        serialized_bytes: 0,
        false_positives: n_probes as u64,
        false_negatives: 0,
        empirical_fpr: 1.0,
        theoretical_fpr: 1.0,
        ribbon_width: 0,
        ribbon_r_bits: 0,
        ribbon_solve_failed: false,
    };
    let bloom_stats = FilterProbeStats {
        kind: FilterKind::Bloom,
        serialized_bytes: bloom.serialized_bytes() as u64,
        false_positives: bloom_fp,
        false_negatives: bloom_fn,
        empirical_fpr: bloom_fp as f64 / np,
        theoretical_fpr: bloom.theoretical_fpr(),
        ribbon_width: 0,
        ribbon_r_bits: 0,
        ribbon_solve_failed: false,
    };
    let ribbon_stats = match &ribbon {
        Some(r) => FilterProbeStats {
            kind: FilterKind::Ribbon,
            serialized_bytes: r.serialized_bytes() as u64,
            false_positives: ribbon_fp,
            false_negatives: ribbon_fn,
            empirical_fpr: ribbon_fp as f64 / np,
            theoretical_fpr: r.theoretical_fpr(),
            ribbon_width: r.width() as u32,
            ribbon_r_bits: r.r_bits(),
            ribbon_solve_failed: false,
        },
        None => FilterProbeStats {
            kind: FilterKind::Ribbon,
            serialized_bytes: 0,
            false_positives: 0,
            false_negatives: 0,
            empirical_fpr: 0.0,
            theoretical_fpr: 0.0,
            ribbon_width: 0,
            ribbon_r_bits: 0,
            ribbon_solve_failed: true,
        },
    };
    let bloom_over_ribbon = if ribbon.is_some() && ribbon_fp > 0 {
        Some(bloom_stats.empirical_fpr / ribbon_stats.empirical_fpr)
    } else {
        None
    };
    Ok(FilterProbeResult {
        n_keys,
        n_probes,
        bits_per_key,
        seed,
        filters: vec![none, bloom_stats, ribbon_stats],
        bloom_over_ribbon,
    })
}
