//! Core data models, configuration validation, 4-bucket I/O accounting, and snapshots.

use serde::{Deserialize, Serialize};
use std::fmt;

/// Physical page and SSTable block size in bytes.
pub const PAGE_SIZE: usize = 4096;

/// Cap on `ops * (key_bytes + value_bytes)`: bounds peak memory of a three-engine lockstep run
/// (trace + oracle + 3 engines) so it fits the 32 MiB wasm32 linear-memory limit. Admits the
/// maximum `ops = 12,000` at the default 16 B keys / 256 B values.
pub const MAX_TRACE_PAYLOAD_BYTES: u64 = 3_276_800;

/// Largest accepted seed: `2^53 - 1`, the largest integer a JSON number (an IEEE-754 double,
/// as parsed by browsers) holds exactly. Larger seeds are rejected rather than rounded, so a
/// seed always survives the URL -> JSON -> run round trip unchanged.
pub const MAX_SEED: u64 = (1 << 53) - 1;

/// Storage engine variant under comparison.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineKind {
    SlottedBtree,
    LeveledLsm,
    SizeTieredLsm,
}

impl EngineKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::SlottedBtree => "Slotted B+Tree",
            Self::LeveledLsm => "Leveled LSM",
            Self::SizeTieredLsm => "Size-Tiered LSM",
        }
    }

    pub fn code(self) -> u8 {
        match self {
            Self::SlottedBtree => 0,
            Self::LeveledLsm => 1,
            Self::SizeTieredLsm => 2,
        }
    }
}

/// Per-SSTable membership filter kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterKind {
    None,
    Bloom,
    Ribbon,
}

impl FilterKind {
    pub fn code(self) -> u8 {
        match self {
            Self::None => 0,
            Self::Bloom => 1,
            Self::Ribbon => 2,
        }
    }
}

/// Key access distribution for workload generation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyDistribution {
    Uniform,
    Zipfian,
    Sequential,
    RollingQueue,
}

/// B+Tree leaf underflow handling policy on DELETE.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnderflowPolicy {
    LazyRetention,
    EagerMerge,
}

/// Four disjoint buckets for physical 4 KiB page reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadBucket {
    Point,
    Scan,
    WritePath,
    Compaction,
}

/// Complete configuration for running the three storage engines side-by-side.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LabConfig {
    pub preset_slug: String,
    pub seed: u64,
    pub ops: u32,
    pub key_space: u32,
    pub key_bytes: u16,
    pub value_bytes: u16,
    pub distribution: KeyDistribution,
    pub zipf_theta: f64,
    pub put_weight: f64,
    pub get_weight: f64,
    pub scan_weight: f64,
    pub delete_weight: f64,
    pub missing_get_ratio: f64,
    pub scan_limit: u16,
    pub warmup_puts: u32,
    pub fill_factor: u8,
    pub right_edge_split_opt: bool,
    pub underflow_policy: UnderflowPolicy,
    pub buffer_pool_pages: u16,
    pub checkpoint_interval: u16,
    pub memtable_pages: u16,
    pub l0_trigger: u8,
    pub l1_budget_pages: u16,
    pub target_sstable_pages: u16,
    pub size_ratio: u8,
    pub filter_kind: FilterKind,
    pub bits_per_key: u8,
    pub wal_enabled: bool,
}

impl Default for LabConfig {
    fn default() -> Self {
        Self {
            preset_slug: "random-write-heavy".to_string(),
            seed: 42,
            ops: 4000,
            key_space: 4096,
            key_bytes: 16,
            value_bytes: 256,
            distribution: KeyDistribution::Uniform,
            zipf_theta: 0.99,
            put_weight: 0.80,
            get_weight: 0.20,
            scan_weight: 0.0,
            delete_weight: 0.0,
            missing_get_ratio: 0.0,
            scan_limit: 32,
            warmup_puts: 0,
            fill_factor: 90,
            right_edge_split_opt: true,
            underflow_policy: UnderflowPolicy::LazyRetention,
            buffer_pool_pages: 32,
            checkpoint_interval: 256,
            memtable_pages: 8,
            l0_trigger: 4,
            l1_budget_pages: 32,
            target_sstable_pages: 16,
            size_ratio: 4,
            filter_kind: FilterKind::Ribbon,
            bits_per_key: 10,
            wal_enabled: false,
        }
    }
}

/// Structured validation or runtime error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LabError {
    pub code: String,
    pub message: String,
}

impl LabError {
    pub fn invalid(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

impl fmt::Display for LabError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for LabError {}

impl LabConfig {
    /// Validate every numeric and structural cap to prevent DoS or invalid engine states.
    pub fn validate(&self) -> Result<(), LabError> {
        if self.seed > MAX_SEED {
            return Err(LabError::invalid(
                "INVALID_SEED",
                format!("seed must be in 0..={MAX_SEED} (2^53 - 1)"),
            ));
        }
        if !(100..=12_000).contains(&self.ops) {
            return Err(LabError::invalid(
                "INVALID_OPS",
                "ops must be in 100..=12000",
            ));
        }
        if !(16..=65_536).contains(&self.key_space) {
            return Err(LabError::invalid(
                "INVALID_KEY_SPACE",
                "key_space must be in 16..=65536",
            ));
        }
        if !(8..=64).contains(&self.key_bytes) {
            return Err(LabError::invalid(
                "INVALID_KEY_BYTES",
                "key_bytes must be in 8..=64",
            ));
        }
        if !(16..=1024).contains(&self.value_bytes) {
            return Err(LabError::invalid(
                "INVALID_VALUE_BYTES",
                "value_bytes must be in 16..=1024",
            ));
        }
        let trace_bytes =
            u64::from(self.ops) * (u64::from(self.key_bytes) + u64::from(self.value_bytes));
        if trace_bytes > MAX_TRACE_PAYLOAD_BYTES {
            return Err(LabError::invalid(
                "INVALID_TRACE_BUDGET",
                format!(
                    "ops * (key_bytes + value_bytes) = {trace_bytes} exceeds {MAX_TRACE_PAYLOAD_BYTES}"
                ),
            ));
        }
        if !(1..=256).contains(&self.scan_limit) {
            return Err(LabError::invalid(
                "INVALID_SCAN_LIMIT",
                "scan_limit must be in 1..=256",
            ));
        }
        if self.warmup_puts > self.ops {
            return Err(LabError::invalid(
                "INVALID_WARMUP",
                "warmup_puts must be <= ops",
            ));
        }
        if !(50..=100).contains(&self.fill_factor) {
            return Err(LabError::invalid(
                "INVALID_FILL_FACTOR",
                "fill_factor must be in 50..=100",
            ));
        }
        if self.buffer_pool_pages > 512 {
            return Err(LabError::invalid(
                "INVALID_BUFFER_POOL",
                "buffer_pool_pages must be <= 512",
            ));
        }
        if !(16..=4096).contains(&self.checkpoint_interval) {
            return Err(LabError::invalid(
                "INVALID_CHECKPOINT",
                "checkpoint_interval must be in 16..=4096",
            ));
        }
        if !(4..=64).contains(&self.memtable_pages) {
            return Err(LabError::invalid(
                "INVALID_MEMTABLE",
                "memtable_pages must be in 4..=64",
            ));
        }
        if !(2..=16).contains(&self.l0_trigger) {
            return Err(LabError::invalid(
                "INVALID_L0_TRIGGER",
                "l0_trigger must be in 2..=16",
            ));
        }
        if !(8..=256).contains(&self.l1_budget_pages) {
            return Err(LabError::invalid(
                "INVALID_L1_BUDGET",
                "l1_budget_pages must be in 8..=256",
            ));
        }
        if !(4..=64).contains(&self.target_sstable_pages) {
            return Err(LabError::invalid(
                "INVALID_TARGET_SST",
                "target_sstable_pages must be in 4..=64",
            ));
        }
        if !(2..=12).contains(&self.size_ratio) {
            return Err(LabError::invalid(
                "INVALID_SIZE_RATIO",
                "size_ratio must be in 2..=12",
            ));
        }
        if self.bits_per_key > 16 {
            return Err(LabError::invalid(
                "INVALID_BPK",
                "bits_per_key must be in 0..=16",
            ));
        }
        if !self.zipf_theta.is_finite() || !(0.0..=1.5).contains(&self.zipf_theta) {
            return Err(LabError::invalid(
                "INVALID_ZIPF",
                "zipf_theta must be finite in 0.0..=1.5",
            ));
        }
        if !self.missing_get_ratio.is_finite() || !(0.0..=1.0).contains(&self.missing_get_ratio) {
            return Err(LabError::invalid(
                "INVALID_MISSING_RATIO",
                "missing_get_ratio must be finite in 0.0..=1.0",
            ));
        }
        for &(name, w) in &[
            ("put_weight", self.put_weight),
            ("get_weight", self.get_weight),
            ("scan_weight", self.scan_weight),
            ("delete_weight", self.delete_weight),
        ] {
            if !w.is_finite() || w < 0.0 {
                return Err(LabError::invalid(
                    "INVALID_WEIGHT",
                    format!("{name} must be finite and >= 0"),
                ));
            }
        }
        let weight_sum = self.put_weight + self.get_weight + self.scan_weight + self.delete_weight;
        if !weight_sum.is_finite() || weight_sum <= 0.0 {
            return Err(LabError::invalid(
                "INVALID_WEIGHT_SUM",
                "operation weights must sum > 0",
            ));
        }
        if self.preset_slug.len() > 64 {
            return Err(LabError::invalid(
                "INVALID_SLUG",
                "preset_slug length must be <= 64",
            ));
        }
        Ok(())
    }
}

/// Deterministic operation in an executed storage trace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkloadOp {
    Put { key: Vec<u8>, value: Vec<u8> },
    Get { key: Vec<u8> },
    Delete { key: Vec<u8> },
    Scan { start_key: Vec<u8>, limit: usize },
}

/// Complete physical 4 KiB I/O and amplification telemetry for one engine.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct IoStats {
    pub logical_bytes_written: u64,
    pub live_logical_bytes: u64,
    pub live_key_count: u64,
    pub physical_pages_written: u64,
    pub wal_bytes_written: u64,
    pub wal_pages_written: u64,
    pub point_pages_read: u64,
    pub scan_pages_read: u64,
    pub write_path_pages_read: u64,
    pub compaction_pages_read: u64,
    pub cache_hits: u64,
    pub cache_misses: u64,
    pub put_ops: u64,
    pub get_ops: u64,
    pub scan_ops: u64,
    pub delete_ops: u64,
    pub splits: u64,
    pub merges: u64,
    pub flushes: u64,
    pub compactions: u64,
    pub filter_probes: u64,
    pub filter_negatives: u64,
    pub filter_false_positives: u64,
    pub wasted_fp_page_reads: u64,
    pub ribbon_fallbacks: u64,
    pub fence_probes: u64,
    pub tombstones_scanned: u64,
    pub tombstones_reclaimed: u64,
    pub disk_bytes_total: u64,
    pub memtable_bytes: u64,
    pub data_bytes_total: u64,
    pub index_bytes_total: u64,
    pub filter_bytes_total: u64,
    pub dead_or_obsolete_bytes: u64,
    pub tombstone_bytes: u64,
}

impl IoStats {
    pub fn record_read(&mut self, bucket: ReadBucket, pages: u64) {
        match bucket {
            ReadBucket::Point => self.point_pages_read += pages,
            ReadBucket::Scan => self.scan_pages_read += pages,
            ReadBucket::WritePath => self.write_path_pages_read += pages,
            ReadBucket::Compaction => self.compaction_pages_read += pages,
        }
    }

    /// Data-only Write Amplification Factor: physical 4 KiB bytes written / logical bytes written.
    pub fn waf_data(&self) -> f64 {
        if self.logical_bytes_written == 0 {
            return 0.0;
        }
        ((self.physical_pages_written * (PAGE_SIZE as u64)) as f64)
            / (self.logical_bytes_written as f64)
    }

    /// Durable Write Amplification Factor including sequential 4 KiB WAL pages.
    pub fn waf_with_wal(&self) -> f64 {
        if self.logical_bytes_written == 0 {
            return 0.0;
        }
        let total_pages = self.physical_pages_written + self.wal_pages_written;
        ((total_pages * (PAGE_SIZE as u64)) as f64) / (self.logical_bytes_written as f64)
    }

    pub fn waf(&self, wal_enabled: bool) -> f64 {
        if wal_enabled {
            self.waf_with_wal()
        } else {
            self.waf_data()
        }
    }

    /// Foreground Read Amplification Factor: (point + scan 4 KiB pages read) / (get + scan ops).
    /// Returns `None` when no foreground read ops occurred.
    pub fn raf(&self) -> Option<f64> {
        let reads = self.get_ops + self.scan_ops;
        if reads == 0 {
            return None;
        }
        Some(((self.point_pages_read + self.scan_pages_read) as f64) / (reads as f64))
    }

    pub fn point_raf(&self) -> Option<f64> {
        if self.get_ops == 0 {
            return None;
        }
        Some((self.point_pages_read as f64) / (self.get_ops as f64))
    }

    pub fn scan_raf(&self) -> Option<f64> {
        if self.scan_ops == 0 {
            return None;
        }
        Some((self.scan_pages_read as f64) / (self.scan_ops as f64))
    }

    /// Space Amplification Factor: physical 4 KiB disk bytes / live logical bytes.
    /// Returns `None` when no live logical bytes remain (empty or deleted-to-empty traces):
    /// the ratio is undefined, like RAF without reads.
    pub fn saf(&self) -> Option<f64> {
        if self.live_logical_bytes == 0 {
            return None;
        }
        Some((self.disk_bytes_total as f64) / (self.live_logical_bytes as f64))
    }

    pub fn filter_fpr(&self) -> Option<f64> {
        let neg_tests = self.filter_negatives + self.filter_false_positives;
        if neg_tests == 0 {
            return None;
        }
        Some((self.filter_false_positives as f64) / (neg_tests as f64))
    }
}

/// Summary of one 4,096-byte slotted B+Tree page for the byte-level heatmap & inspector.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BTreePageInfo {
    pub page_id: u32,
    pub level: u8,
    pub slot_count: u16,
    pub live_bytes: u16,
    pub dead_bytes: u16,
    pub free_bytes: u16,
    pub split_count: u32,
    pub read_heat: u32,
    pub write_heat: u32,
    pub min_key: String,
    pub max_key: String,
}

/// Summary of one immutable SSTable for the byte-level heatmap & inspector.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SstInfo {
    pub sst_id: u32,
    pub level: u8,
    pub data_pages: u32,
    pub index_pages: u32,
    pub filter_pages: u32,
    pub total_pages: u32,
    pub entry_count: u32,
    pub live_entries: u32,
    pub obsolete_entries: u32,
    pub tombstone_entries: u32,
    pub live_bytes: u64,
    pub obsolete_bytes: u64,
    pub tombstone_bytes: u64,
    pub filter_bytes: u32,
    pub filter_kind: FilterKind,
    pub filter_fpr_theoretical: f64,
    pub filter_probes: u64,
    pub filter_false_positives: u64,
    pub min_key: String,
    pub max_key: String,
    pub fence_sample: Vec<String>,
}

/// Chronological compaction, flush, or page-split ledger entry.
///
/// `pages_read` / `pages_written` are the physical 4 KiB reads and writes issued while the event
/// ran (flushes and compactions write their output SSTables immediately; a B+Tree split or merge
/// writes only pages its buffer-pool evictions force out). `pages_dirtied` counts B+Tree pages the
/// event modified in the buffer pool: they reach disk later, on eviction, checkpoint or the final
/// flush, and are counted in WAF then.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageEvent {
    pub op_idx: u32,
    pub engine: EngineKind,
    pub kind: String,
    pub src_level: u8,
    pub dst_level: u8,
    pub inputs: u32,
    pub outputs: u32,
    pub pages_read: u32,
    pub pages_written: u32,
    pub pages_dirtied: u32,
    pub keys_in: u32,
    pub keys_out: u32,
    pub tombstones_dropped: u32,
    pub detail: String,
}

/// Compact per-engine snapshot inside a scrub timeline frame.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineFrameMetrics {
    pub waf: f64,
    pub waf_data: f64,
    pub waf_with_wal: f64,
    pub raf: Option<f64>,
    pub point_raf: Option<f64>,
    pub scan_raf: Option<f64>,
    /// `None` when no live logical bytes remain (see [`IoStats::saf`]).
    pub saf: Option<f64>,
    pub pages_written: u64,
    pub point_pages_read: u64,
    pub scan_pages_read: u64,
    pub write_path_pages_read: u64,
    pub compaction_pages_read: u64,
    pub splits_or_compactions: u64,
    pub fp_reads: u64,
    pub tombstones_scanned: u64,
    pub disk_bytes: u64,
    pub memtable_bytes: u64,
    pub level_pages: Vec<u32>,
}

/// One deterministic checkpoint frame for the interactive 48-frame scrub bar.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScrubFrame {
    pub frame_idx: u16,
    pub op_idx: u32,
    pub live_keys: u32,
    pub btree: EngineFrameMetrics,
    pub leveled: EngineFrameMetrics,
    pub tiered: EngineFrameMetrics,
}

/// Full result for one storage engine at end of trace.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineResult {
    pub engine: EngineKind,
    pub label: String,
    pub stats: IoStats,
    pub waf: f64,
    pub waf_data: f64,
    pub waf_with_wal: f64,
    pub raf: Option<f64>,
    pub point_raf: Option<f64>,
    pub scan_raf: Option<f64>,
    /// `None` when no live logical bytes remain (see [`IoStats::saf`]).
    pub saf: Option<f64>,
    pub filter_fpr: Option<f64>,
    pub tree_height: u8,
    pub btree_pages: Vec<BTreePageInfo>,
    pub sstables: Vec<SstInfo>,
    pub level_pages: Vec<u32>,
}

/// Complete three-engine lockstep simulation output.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LabRunResult {
    pub config: LabConfig,
    pub ops_executed: u32,
    pub oracle_checks: u32,
    pub oracle_mismatches: u32,
    pub oracle_first_mismatch: Option<String>,
    pub btree: EngineResult,
    pub leveled: EngineResult,
    pub tiered: EngineResult,
    pub frames: Vec<ScrubFrame>,
    pub events: Vec<StorageEvent>,
    pub digest_sha256: String,
}

/// Preset metadata returned to UI selectors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresetMeta {
    pub slug: String,
    pub name: String,
    pub summary: String,
    pub config: LabConfig,
}
