// Shapes of the JSON documents returned by the WASM module (see crates/storage-core).

export type EngineKind = "slotted_btree" | "leveled_lsm" | "size_tiered_lsm";
export type FilterKind = "none" | "bloom" | "ribbon";

export interface LabConfig {
  preset_slug: string;
  seed: number;
  ops: number;
  key_space: number;
  key_bytes: number;
  value_bytes: number;
  distribution: string;
  zipf_theta: number;
  put_weight: number;
  get_weight: number;
  scan_weight: number;
  delete_weight: number;
  missing_get_ratio: number;
  scan_limit: number;
  warmup_puts: number;
  fill_factor: number;
  right_edge_split_opt: boolean;
  underflow_policy: string;
  buffer_pool_pages: number;
  checkpoint_interval: number;
  memtable_pages: number;
  l0_trigger: number;
  l1_budget_pages: number;
  target_sstable_pages: number;
  size_ratio: number;
  filter_kind: FilterKind;
  bits_per_key: number;
  wal_enabled: boolean;
}

export interface PresetMeta {
  slug: string;
  name: string;
  summary: string;
  config: LabConfig;
}

export interface IoStats {
  logical_bytes_written: number;
  live_logical_bytes: number;
  live_key_count: number;
  physical_pages_written: number;
  get_ops: number;
  scan_ops: number;
  put_ops: number;
  delete_ops: number;
  splits: number;
  merges: number;
  flushes: number;
  compactions: number;
  tombstones_scanned: number;
  tombstones_reclaimed: number;
  disk_bytes_total: number;
}

export interface EngineResult {
  engine: EngineKind;
  label: string;
  stats: IoStats;
  waf: number;
  waf_data: number;
  waf_with_wal: number;
  raf: number | null;
  point_raf: number | null;
  scan_raf: number | null;
  /** null when no live logical bytes remain (SAF undefined). */
  saf: number | null;
  filter_fpr: number | null;
  tree_height: number;
  btree_pages: BTreePageInfo[];
  sstables: SstInfo[];
  level_pages: number[];
}

/** One 4,096-byte slotted B+Tree page at the end of the trace. */
export interface BTreePageInfo {
  page_id: number;
  level: number;
  slot_count: number;
  live_bytes: number;
  dead_bytes: number;
  free_bytes: number;
  split_count: number;
  read_heat: number;
  write_heat: number;
  min_key: string;
  max_key: string;
}

/** One immutable SSTable at the end of the trace. */
export interface SstInfo {
  sst_id: number;
  level: number;
  data_pages: number;
  index_pages: number;
  filter_pages: number;
  total_pages: number;
  entry_count: number;
  live_entries: number;
  obsolete_entries: number;
  tombstone_entries: number;
  live_bytes: number;
  obsolete_bytes: number;
  tombstone_bytes: number;
  filter_bytes: number;
  filter_kind: FilterKind;
  filter_fpr_theoretical: number;
  filter_probes: number;
  filter_false_positives: number;
  min_key: string;
  max_key: string;
  fence_sample: string[];
}

/** Split, flush or compaction recorded during the trace. */
export interface StorageEvent {
  op_idx: number;
  engine: EngineKind;
  kind: string;
  src_level: number;
  dst_level: number;
  inputs: number;
  outputs: number;
  pages_read: number;
  pages_written: number;
  /** B+Tree pages a split or merge modified in the buffer pool; written back later. */
  pages_dirtied: number;
  keys_in: number;
  keys_out: number;
  tombstones_dropped: number;
  detail: string;
}

export interface FilterProbeStats {
  kind: FilterKind;
  serialized_bytes: number;
  false_positives: number;
  false_negatives: number;
  empirical_fpr: number;
  theoretical_fpr: number;
  ribbon_width: number;
  ribbon_r_bits: number;
  ribbon_solve_failed: boolean;
}

export interface FilterProbeResult {
  n_keys: number;
  n_probes: number;
  bits_per_key: number;
  seed: number;
  filters: FilterProbeStats[];
  bloom_over_ribbon: number | null;
}

export interface KeyVerdict {
  kind: FilterKind;
  maybe: boolean;
  false_positive: boolean;
}

export interface KeyProbeResult {
  key: string;
  n_keys: number;
  n_probes: number;
  bits_per_key: number;
  seed: number;
  in_set: boolean;
  verdicts: KeyVerdict[];
  bloom_fp_examples: string[];
  ribbon_fp_examples: string[];
}

export interface EngineFrameMetrics {
  waf: number;
  raf: number | null;
  saf: number | null;
}

export interface ScrubFrame {
  frame_idx: number;
  op_idx: number;
  live_keys: number;
  btree: EngineFrameMetrics;
  leveled: EngineFrameMetrics;
  tiered: EngineFrameMetrics;
}

export interface LabRunResult {
  config: LabConfig;
  ops_executed: number;
  oracle_checks: number;
  oracle_mismatches: number;
  btree: EngineResult;
  leveled: EngineResult;
  tiered: EngineResult;
  frames: ScrubFrame[];
  events: StorageEvent[];
  digest_sha256: string;
}

export interface ParetoPoint {
  index: number;
  source: "sweep" | "active";
  engine: EngineKind;
  label: string;
  fill_factor: number;
  buffer_pool_pages: number;
  size_ratio: number;
  filter_kind: FilterKind;
  bits_per_key: number;
  waf: number;
  raf: number | null;
  point_raf: number | null;
  scan_raf: number | null;
  /** null when no live logical bytes remain (SAF undefined). */
  saf: number | null;
  same_as_sweep: number | null;
  on_pareto_3d: boolean;
}

export interface ParetoResult {
  preset_slug: string;
  ops: number;
  live_keys: number;
  live_logical_bytes: number;
  wal_enabled: boolean;
  points: ParetoPoint[];
  pareto_3d: number[];
  frontier_waf_raf: number[];
  frontier_waf_saf: number[];
  frontier_raf_saf: number[];
  raf_missing_rule: string;
  saf_missing_rule: string;
}

export interface LabErrorBody {
  code: string;
  message: string;
}

export type Envelope<T> = { ok: true; data: T } | { ok: false; error: LabErrorBody };

/** Chart projection: x metric × y metric; the third metric sets marker area. */
export type Projection = "wr" | "ws" | "rs";
/** Which RAF measure the RAF axis shows. */
export type RafKind = "point" | "scan" | "all";
export type EngineKey = "btree" | "leveled" | "tiered";

export const ENGINE_KEYS: readonly EngineKey[] = ["btree", "leveled", "tiered"];

export const ENGINE_OF_KIND: Record<EngineKind, EngineKey> = {
  slotted_btree: "btree",
  leveled_lsm: "leveled",
  size_tiered_lsm: "tiered",
};

export interface EngineStyle {
  key: EngineKey;
  name: string;
  family: string;
  shape: "sq" | "ci" | "tr";
}

export const ENGINES: Record<EngineKey, EngineStyle> = {
  btree: { key: "btree", name: "B+Tree", family: "Slotted B+Tree", shape: "sq" },
  leveled: { key: "leveled", name: "Leveled", family: "Leveled LSM", shape: "ci" },
  tiered: { key: "tiered", name: "Tiered", family: "Size-Tiered LSM", shape: "tr" },
};

/** Everything one render needs. */
export interface RunBundle {
  preset: PresetMeta;
  config: LabConfig;
  run: LabRunResult;
  pareto: ParetoResult;
  runMs: number;
  sweepMs: number;
  /** The config as a URL query (null if the module would not encode it). */
  query: string | null;
  queryError: LabErrorBody | null;
}
