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
  saf: number;
  filter_fpr: number | null;
  tree_height: number;
  sstables: unknown[];
  level_pages: number[];
}

export interface EngineFrameMetrics {
  waf: number;
  raf: number | null;
  saf: number;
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
  saf: number;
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
}
