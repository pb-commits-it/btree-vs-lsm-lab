//! Page-accurate Leveled and Size-Tiered LSM-Tree storage engine.
//!
//! Features:
//! - Ordered MemTable with monotonic `seq: u64` (`InternalKey`)
//! - 4 KiB block-aligned SSTables with fence pointers & Bloom/Ribbon filters
//! - Independent unified LRU block cache for foreground reads (`fill_cache = false` on compaction)
//! - Full-L0 Leveled compaction + cascading `while`-loop level checks
//! - Size-Tiered compaction with mathematically safe per-key tombstone dropping
//!   (never drops a tombstone if any older SSTable in `Tier k+1` or `Tier > k+1` overlaps its key)
//! - Lazy k-way `BinaryHeap` merge iterator for `SCAN(start_key, limit)` counting `tombstones_scanned`

use crate::buffer_pool::BufferPool;
use crate::model::{
    EngineKind, EngineResult, FilterKind, IoStats, LabConfig, ReadBucket, SstInfo, StorageEvent,
    PAGE_SIZE,
};
use crate::sstable::{InternalEntry, Sstable, DATA_BLOCK_HEADER_BYTES};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

/// Compaction layout strategy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionStrategy {
    Leveled,
    SizeTiered,
}

#[derive(Debug, Clone)]
struct MemValue {
    seq: u64,
    value: Option<Vec<u8>>,
}

/// Cursor entry inside the lazy k-way merge heap for `SCAN`.
#[derive(Debug, Clone, Eq, PartialEq)]
struct ScanHeapItem {
    key: Vec<u8>,
    seq: u64,
    value: Option<Vec<u8>>,
    source_idx: usize,
}

impl Ord for ScanHeapItem {
    fn cmp(&self, other: &Self) -> Ordering {
        // Max-heap: smaller key pops first; on equal key, higher seq pops first.
        other
            .key
            .cmp(&self.key)
            .then_with(|| self.seq.cmp(&other.seq))
            .then_with(|| other.source_idx.cmp(&self.source_idx))
    }
}

impl PartialOrd for ScanHeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone)]
enum ScanSource {
    MemTable {
        entries: Vec<InternalEntry>,
        pos: usize,
    },
    Sst {
        level: usize,
        sst_pos: usize,
        block_idx: usize,
        entry_idx: usize,
        /// When true (Leveled L1..Ln), lazily concatenate into `sst_pos + 1` on exhaustion.
        advance_level_run: bool,
    },
}

/// Unified page-accurate LSM-Tree supporting both Leveled and Size-Tiered compaction.
#[derive(Debug, Clone)]
pub struct LsmEngine {
    strategy: CompactionStrategy,
    seq: u64,
    next_sst_id: u32,
    memtable: BTreeMap<Vec<u8>, MemValue>,
    memtable_bytes: usize,
    memtable_limit_bytes: usize,
    levels: Vec<Vec<Sstable>>,
    l0_trigger: usize,
    l1_budget_pages: u64,
    target_sstable_pages: usize,
    size_ratio: usize,
    filter_kind: FilterKind,
    bits_per_key: u8,
    filter_seed: u64,
    wal_enabled: bool,
    pool: BufferPool,
    stats: IoStats,
    record_events: bool,
    events: Vec<StorageEvent>,
}

impl LsmEngine {
    pub fn new(strategy: CompactionStrategy, cfg: &LabConfig, record_events: bool) -> Self {
        let mut engine = Self {
            strategy,
            seq: 0,
            next_sst_id: 1,
            memtable: BTreeMap::new(),
            memtable_bytes: 0,
            memtable_limit_bytes: (cfg.memtable_pages as usize) * PAGE_SIZE,
            levels: vec![Vec::new(); 2],
            l0_trigger: cfg.l0_trigger as usize,
            l1_budget_pages: cfg.l1_budget_pages as u64,
            target_sstable_pages: cfg.target_sstable_pages as usize,
            size_ratio: cfg.size_ratio as usize,
            filter_kind: cfg.filter_kind,
            bits_per_key: cfg.bits_per_key,
            filter_seed: cfg.seed ^ 0xA5A5_5A5A_1357_9BDF,
            wal_enabled: cfg.wal_enabled,
            pool: BufferPool::new(cfg.buffer_pool_pages as usize),
            stats: IoStats::default(),
            record_events,
            events: Vec::new(),
        };
        engine.refresh_space_accounting();
        engine
    }

    pub fn engine_kind(&self) -> EngineKind {
        match self.strategy {
            CompactionStrategy::Leveled => EngineKind::LeveledLsm,
            CompactionStrategy::SizeTiered => EngineKind::SizeTieredLsm,
        }
    }

    fn alloc_sst_id(&mut self) -> u32 {
        let id = self.next_sst_id;
        self.next_sst_id += 1;
        id
    }

    fn record_wal(&mut self, payload_bytes: usize) {
        self.stats.wal_bytes_written += (16 + payload_bytes) as u64;
        self.stats.wal_pages_written = self.stats.wal_bytes_written.div_ceil(PAGE_SIZE as u64);
    }

    fn invalidate_sst_blocks(&mut self, sst: &Sstable) {
        for blk_idx in 0..sst.data_pages() {
            self.pool.invalidate(sst.block_page_id(0, blk_idx));
        }
        for idx_p in 0..sst.index_pages {
            self.pool.invalidate(sst.block_page_id(1, idx_p));
        }
        for flt_p in 0..sst.filter_pages {
            self.pool.invalidate(sst.block_page_id(2, flt_p));
        }
    }

    pub fn put(&mut self, op_idx: u32, key: &[u8], value: &[u8]) {
        self.stats.put_ops += 1;
        self.stats.logical_bytes_written += (key.len() + value.len()) as u64;
        self.record_wal(key.len() + value.len());
        self.insert_memtable(op_idx, key, Some(value.to_vec()));
    }

    pub fn delete(&mut self, op_idx: u32, key: &[u8]) {
        self.stats.delete_ops += 1;
        self.stats.logical_bytes_written += key.len() as u64;
        self.record_wal(key.len());
        self.insert_memtable(op_idx, key, None);
    }

    fn insert_memtable(&mut self, op_idx: u32, key: &[u8], value: Option<Vec<u8>>) {
        self.seq += 1;
        let new_bytes = 13 + key.len() + value.as_ref().map_or(0, Vec::len);
        if let Some(prev) = self.memtable.get_mut(key) {
            let old_bytes = 13 + key.len() + prev.value.as_ref().map_or(0, Vec::len);
            self.memtable_bytes = self.memtable_bytes.saturating_sub(old_bytes) + new_bytes;
            prev.seq = self.seq;
            prev.value = value;
        } else {
            self.memtable_bytes += new_bytes;
            self.memtable.insert(
                key.to_vec(),
                MemValue {
                    seq: self.seq,
                    value,
                },
            );
        }
        if self.memtable_bytes >= self.memtable_limit_bytes {
            self.flush_memtable(op_idx);
        }
        self.refresh_space_accounting();
    }

    /// Flush non-empty MemTable into L0/Tier-0 SSTable and trigger cascading compaction if needed.
    pub fn flush_memtable(&mut self, op_idx: u32) {
        if self.memtable.is_empty() {
            return;
        }
        let entries: Vec<InternalEntry> = core::mem::take(&mut self.memtable)
            .into_iter()
            .map(|(key, mv)| InternalEntry {
                key,
                seq: mv.seq,
                value: mv.value,
            })
            .collect();
        self.memtable_bytes = 0;

        let sst_id = self.alloc_sst_id();
        let keys_out = entries.len() as u32;
        let (sst, fallback) = Sstable::build(
            sst_id,
            0,
            entries,
            self.filter_kind,
            self.bits_per_key,
            self.filter_seed,
        );
        if fallback {
            self.stats.ribbon_fallbacks += 1;
        }
        let written = sst.total_pages();
        self.stats.physical_pages_written += written as u64;
        self.stats.flushes += 1;

        if self.record_events && self.events.len() < 512 {
            self.events.push(StorageEvent {
                op_idx,
                engine: self.engine_kind(),
                kind: "memtable_flush".to_string(),
                src_level: 0,
                dst_level: 0,
                inputs: 1,
                outputs: 1,
                pages_read: 0,
                pages_written: written,
                keys_in: keys_out,
                keys_out,
                tombstones_dropped: 0,
                detail: format!(
                    "Flush MemTable -> SST#{} L0 ({} data + {} idx + {} flt = {} pages)",
                    sst_id,
                    sst.data_pages(),
                    sst.index_pages,
                    sst.filter_pages,
                    written
                ),
            });
        }

        self.levels[0].push(sst);
        self.maybe_compact(op_idx);
        self.refresh_space_accounting();
    }

    /// Mandatory end-of-trace durability flush so no live keys hide in RAM.
    pub fn flush_final(&mut self, op_idx: u32) {
        self.flush_memtable(op_idx);
        self.refresh_space_accounting();
    }

    fn ensure_level(&mut self, level: usize) {
        while self.levels.len() <= level {
            self.levels.push(Vec::new());
        }
    }

    fn maybe_compact(&mut self, op_idx: u32) {
        match self.strategy {
            CompactionStrategy::Leveled => self.compact_leveled(op_idx),
            CompactionStrategy::SizeTiered => self.compact_size_tiered(op_idx),
        }
    }

    fn compact_leveled(&mut self, op_idx: u32) {
        loop {
            // 1. Check L0 trigger -> full-L0 compaction into L1 (prevents L0 recency inversion).
            if self.levels[0].len() >= self.l0_trigger {
                self.compact_leveled_l0_to_l1(op_idx);
                continue;
            }
            // 2. Check L1..Ln budgets -> pick overlapping SSTable into L_{k+1}.
            let mut compacted = false;
            let mut budget = self.l1_budget_pages;
            for lvl in 1..self.levels.len() {
                let used: u64 = self.levels[lvl]
                    .iter()
                    .map(|s| s.total_pages() as u64)
                    .sum();
                if used > budget && !self.levels[lvl].is_empty() {
                    self.compact_leveled_level(op_idx, lvl);
                    compacted = true;
                    break;
                }
                budget = budget.saturating_mul(self.size_ratio as u64);
            }
            if !compacted {
                break;
            }
        }
    }

    fn compact_leveled_l0_to_l1(&mut self, op_idx: u32) {
        self.ensure_level(1);
        let l0_inputs = core::mem::take(&mut self.levels[0]);
        if l0_inputs.is_empty() {
            return;
        }
        let min_k = l0_inputs
            .iter()
            .map(|s| s.min_key.as_slice())
            .min()
            .unwrap()
            .to_vec();
        let max_k = l0_inputs
            .iter()
            .map(|s| s.max_key.as_slice())
            .max()
            .unwrap()
            .to_vec();

        let mut l1_overlap = Vec::new();
        let mut l1_keep = Vec::new();
        for sst in core::mem::take(&mut self.levels[1]) {
            if sst.overlaps_range(&min_k, &max_k) {
                l1_overlap.push(sst);
            } else {
                l1_keep.push(sst);
            }
        }

        let mut all_inputs = l0_inputs;
        all_inputs.extend(l1_overlap);
        let outputs = self.merge_and_split_leveled(op_idx, 0, 1, all_inputs);
        l1_keep.extend(outputs);
        l1_keep.sort_by(|a, b| a.min_key.cmp(&b.min_key));
        self.levels[1] = l1_keep;
    }

    fn compact_leveled_level(&mut self, op_idx: u32, src_lvl: usize) {
        let dst_lvl = src_lvl + 1;
        self.ensure_level(dst_lvl);

        // Pick SSTable in src_lvl prioritizing tombstone-bearing runs (deletion-triggered compaction),
        // then minimum overlap in dst_lvl, then oldest min_seq (deterministic).
        let pick_idx = self.levels[src_lvl]
            .iter()
            .enumerate()
            .min_by_key(|(_, cand)| {
                let overlap: usize = self.levels[dst_lvl]
                    .iter()
                    .filter(|d| d.overlaps_range(&cand.min_key, &cand.max_key))
                    .map(|d| d.total_pages() as usize)
                    .sum();
                (cand.tombstone_count == 0, overlap, cand.min_seq)
            })
            .map(|(i, _)| i)
            .unwrap_or(0);

        let picked = self.levels[src_lvl].remove(pick_idx);
        let min_k = picked.min_key.clone();
        let max_k = picked.max_key.clone();

        let mut dst_overlap = Vec::new();
        let mut dst_keep = Vec::new();
        for sst in core::mem::take(&mut self.levels[dst_lvl]) {
            if sst.overlaps_range(&min_k, &max_k) {
                dst_overlap.push(sst);
            } else {
                dst_keep.push(sst);
            }
        }

        let mut all_inputs = Vec::with_capacity(1 + dst_overlap.len());
        all_inputs.push(picked);
        all_inputs.extend(dst_overlap);
        let outputs = self.merge_and_split_leveled(op_idx, src_lvl, dst_lvl, all_inputs);
        dst_keep.extend(outputs);
        dst_keep.sort_by(|a, b| a.min_key.cmp(&b.min_key));
        self.levels[dst_lvl] = dst_keep;
    }

    fn has_deeper_leveled_overlap(&self, dst_lvl: usize, key: &[u8]) -> bool {
        for level in self.levels.iter().skip(dst_lvl + 1) {
            for sst in level {
                if sst.overlaps_key(key) {
                    return true;
                }
            }
        }
        false
    }

    fn merge_and_split_leveled(
        &mut self,
        op_idx: u32,
        src_lvl: usize,
        dst_lvl: usize,
        inputs: Vec<Sstable>,
    ) -> Vec<Sstable> {
        let input_count = inputs.len() as u32;
        let mut pages_read = 0u32;
        let mut raw_entries: Vec<InternalEntry> = Vec::new();
        for sst in &inputs {
            pages_read += sst.total_pages();
            self.invalidate_sst_blocks(sst);
            for blk in &sst.data_blocks {
                raw_entries.extend(blk.entries.iter().cloned());
            }
        }
        // Compaction reads bypass the LRU cache (`fill_cache = false`).
        self.stats.compaction_pages_read += pages_read as u64;
        let keys_in = raw_entries.len() as u32;

        // Sort by (key ASC, seq DESC) and keep only the newest version of each key.
        raw_entries.sort_by(|a, b| a.key.cmp(&b.key).then_with(|| b.seq.cmp(&a.seq)));

        let mut merged: Vec<InternalEntry> = Vec::with_capacity(raw_entries.len());
        let mut last_seen_key: Option<Vec<u8>> = None;
        let mut tombstones_dropped = 0u32;
        for entry in raw_entries {
            if last_seen_key.as_deref() == Some(entry.key.as_slice()) {
                continue;
            }
            last_seen_key = Some(entry.key.clone());
            if entry.is_tombstone() && !self.has_deeper_leveled_overlap(dst_lvl, &entry.key) {
                tombstones_dropped += 1;
                continue;
            }
            merged.push(entry);
        }

        self.stats.tombstones_reclaimed += tombstones_dropped as u64;
        self.stats.compactions += 1;

        // Partition merged entries into target_sstable_pages-sized non-overlapping SSTables.
        let target_bytes = self.target_sstable_pages * (PAGE_SIZE - DATA_BLOCK_HEADER_BYTES);
        let mut outputs = Vec::new();
        let mut cur_chunk: Vec<InternalEntry> = Vec::new();
        let mut cur_bytes = 0usize;
        let mut pages_written = 0u32;
        let keys_out = merged.len() as u32;

        for entry in merged {
            let eb = entry.encoded_bytes();
            if !cur_chunk.is_empty() && cur_bytes + eb > target_bytes {
                let sst_id = self.alloc_sst_id();
                let (sst, fallback) = Sstable::build(
                    sst_id,
                    dst_lvl as u8,
                    core::mem::take(&mut cur_chunk),
                    self.filter_kind,
                    self.bits_per_key,
                    self.filter_seed,
                );
                if fallback {
                    self.stats.ribbon_fallbacks += 1;
                }
                pages_written += sst.total_pages();
                outputs.push(sst);
                cur_bytes = 0;
            }
            cur_bytes += eb;
            cur_chunk.push(entry);
        }
        if !cur_chunk.is_empty() {
            let sst_id = self.alloc_sst_id();
            let (sst, fallback) = Sstable::build(
                sst_id,
                dst_lvl as u8,
                cur_chunk,
                self.filter_kind,
                self.bits_per_key,
                self.filter_seed,
            );
            if fallback {
                self.stats.ribbon_fallbacks += 1;
            }
            pages_written += sst.total_pages();
            outputs.push(sst);
        }

        self.stats.physical_pages_written += pages_written as u64;

        if self.record_events && self.events.len() < 512 {
            self.events.push(StorageEvent {
                op_idx,
                engine: EngineKind::LeveledLsm,
                kind: "leveled_compaction".to_string(),
                src_level: src_lvl as u8,
                dst_level: dst_lvl as u8,
                inputs: input_count,
                outputs: outputs.len() as u32,
                pages_read,
                pages_written,
                keys_in,
                keys_out,
                tombstones_dropped,
                detail: format!(
                    "L{}->L{}: {} SSTs -> {} SSTs (read {}p, write {}p, -{} tombstones)",
                    src_lvl,
                    dst_lvl,
                    input_count,
                    outputs.len(),
                    pages_read,
                    pages_written,
                    tombstones_dropped
                ),
            });
        }
        outputs
    }

    fn compact_size_tiered(&mut self, op_idx: u32) {
        loop {
            let mut did_merge = false;
            for tier in 0..self.levels.len() {
                if self.levels[tier].len() >= self.size_ratio {
                    let dst_tier = tier + 1;
                    self.ensure_level(dst_tier);
                    let inputs = core::mem::take(&mut self.levels[tier]);
                    self.merge_tier(op_idx, tier, dst_tier, inputs);
                    did_merge = true;
                    break;
                }
            }
            if !did_merge {
                break;
            }
        }
    }

    /// Check whether ANY remaining SSTable older than `oldest_input_seq` (in `dst_tier` or any `tier > dst_tier`)
    /// overlaps `key`. Prevents cross-tier tombstone resurrection.
    fn has_older_tiered_overlap(&self, dst_tier: usize, oldest_input_seq: u64, key: &[u8]) -> bool {
        for level in self.levels.iter().skip(dst_tier) {
            for sst in level {
                if sst.min_seq < oldest_input_seq && sst.overlaps_key(key) {
                    return true;
                }
            }
        }
        false
    }

    fn merge_tier(&mut self, op_idx: u32, src_tier: usize, dst_tier: usize, inputs: Vec<Sstable>) {
        let input_count = inputs.len() as u32;
        let oldest_input_seq = inputs.iter().map(|s| s.min_seq).min().unwrap_or(0);
        let mut pages_read = 0u32;
        let mut raw_entries: Vec<InternalEntry> = Vec::new();
        for sst in &inputs {
            pages_read += sst.total_pages();
            self.invalidate_sst_blocks(sst);
            for blk in &sst.data_blocks {
                raw_entries.extend(blk.entries.iter().cloned());
            }
        }
        self.stats.compaction_pages_read += pages_read as u64;
        let keys_in = raw_entries.len() as u32;

        raw_entries.sort_by(|a, b| a.key.cmp(&b.key).then_with(|| b.seq.cmp(&a.seq)));

        let mut merged: Vec<InternalEntry> = Vec::with_capacity(raw_entries.len());
        let mut last_seen_key: Option<Vec<u8>> = None;
        let mut tombstones_dropped = 0u32;
        for entry in raw_entries {
            if last_seen_key.as_deref() == Some(entry.key.as_slice()) {
                continue;
            }
            last_seen_key = Some(entry.key.clone());
            if entry.is_tombstone()
                && !self.has_older_tiered_overlap(dst_tier, oldest_input_seq, &entry.key)
            {
                tombstones_dropped += 1;
                continue;
            }
            merged.push(entry);
        }

        self.stats.tombstones_reclaimed += tombstones_dropped as u64;
        self.stats.compactions += 1;

        let mut pages_written = 0u32;
        let keys_out = merged.len() as u32;
        let mut out_count = 0u32;
        if !merged.is_empty() {
            let sst_id = self.alloc_sst_id();
            let (sst, fallback) = Sstable::build(
                sst_id,
                dst_tier as u8,
                merged,
                self.filter_kind,
                self.bits_per_key,
                self.filter_seed,
            );
            if fallback {
                self.stats.ribbon_fallbacks += 1;
            }
            pages_written = sst.total_pages();
            self.stats.physical_pages_written += pages_written as u64;
            self.levels[dst_tier].push(sst);
            out_count = 1;
        }

        if self.record_events && self.events.len() < 512 {
            self.events.push(StorageEvent {
                op_idx,
                engine: EngineKind::SizeTieredLsm,
                kind: "tiered_compaction".to_string(),
                src_level: src_tier as u8,
                dst_level: dst_tier as u8,
                inputs: input_count,
                outputs: out_count,
                pages_read,
                pages_written,
                keys_in,
                keys_out,
                tombstones_dropped,
                detail: format!(
                    "T{}->T{}: {} SSTs -> {} SST (read {}p, write {}p, -{} tombstones)",
                    src_tier,
                    dst_tier,
                    input_count,
                    out_count,
                    pages_read,
                    pages_written,
                    tombstones_dropped
                ),
            });
        }
    }

    /// Probe one candidate SSTable during a foreground `GET`.
    /// Returns `Some(value_opt)` if key (value or tombstone) was found, or `None` to keep searching.
    fn probe_sst_point(
        &mut self,
        level: usize,
        sst_pos: usize,
        key: &[u8],
    ) -> Option<Option<Vec<u8>>> {
        let (filter_active, filter_hit, filter_pages, filter_pid) = {
            let sst = &self.levels[level][sst_pos];
            if !sst.overlaps_key(key) {
                return None;
            }
            let active = sst.filter.is_active();
            let hit = if active {
                sst.filter.contains(key)
            } else {
                true
            };
            (active, hit, sst.filter_pages, sst.block_page_id(2, 0))
        };

        if filter_active {
            if filter_pages > 0 {
                self.pool
                    .read_page(filter_pid, ReadBucket::Point, &mut self.stats);
            }
            self.stats.filter_probes += 1;
            self.levels[level][sst_pos].filter_probes += 1;
            if !filter_hit {
                self.stats.filter_negatives += 1;
                return None;
            }
        }

        // Read index block via LRU block cache & binary-search fence pointers.
        let (index_pid, index_pages, block_opt, steps) = {
            let sst = &self.levels[level][sst_pos];
            let (blk, st) = sst.find_block_for_key(key);
            (sst.block_page_id(1, 0), sst.index_pages, blk, st)
        };
        if index_pages > 0 {
            self.pool
                .read_page(index_pid, ReadBucket::Point, &mut self.stats);
        }
        self.stats.fence_probes += steps;

        let Some(blk_idx) = block_opt else {
            if filter_active {
                self.stats.filter_false_positives += 1;
                self.levels[level][sst_pos].filter_false_positives += 1;
            }
            return None;
        };

        let data_pid = self.levels[level][sst_pos].block_page_id(0, blk_idx as u32);
        let was_disk_read = self
            .pool
            .read_page(data_pid, ReadBucket::Point, &mut self.stats);

        let entries = &self.levels[level][sst_pos].data_blocks[blk_idx].entries;
        match entries.binary_search_by(|e| e.key.as_slice().cmp(key)) {
            Ok(idx) => Some(entries[idx].value.clone()),
            Err(_) => {
                if filter_active {
                    self.stats.filter_false_positives += 1;
                    self.levels[level][sst_pos].filter_false_positives += 1;
                    if was_disk_read {
                        self.stats.wasted_fp_page_reads += 1;
                    }
                }
                None
            }
        }
    }

    pub fn get(&mut self, key: &[u8]) -> Option<Vec<u8>> {
        self.stats.get_ops += 1;
        if let Some(mv) = self.memtable.get(key) {
            return mv.value.clone();
        }

        match self.strategy {
            CompactionStrategy::Leveled => {
                // L0: newest-to-oldest (overlapping).
                for idx in (0..self.levels[0].len()).rev() {
                    if let Some(res) = self.probe_sst_point(0, idx, key) {
                        return res;
                    }
                }
                // L1..Ln: non-overlapping sorted by min_key -> binary search at most 1 SSTable per level.
                for lvl in 1..self.levels.len() {
                    let pos = self.levels[lvl].partition_point(|s| s.min_key.as_slice() <= key);
                    if pos > 0 {
                        let cand = pos - 1;
                        if let Some(res) = self.probe_sst_point(lvl, cand, key) {
                            return res;
                        }
                    }
                }
                None
            }
            CompactionStrategy::SizeTiered => {
                // Tier 0..max_tier; within each tier newest-to-oldest (max_seq DESC).
                for tier in 0..self.levels.len() {
                    for idx in (0..self.levels[tier].len()).rev() {
                        if let Some(res) = self.probe_sst_point(tier, idx, key) {
                            return res;
                        }
                    }
                }
                None
            }
        }
    }

    pub fn scan(&mut self, start_key: &[u8], limit: usize) -> Vec<(Vec<u8>, Vec<u8>)> {
        self.stats.scan_ops += 1;
        if limit == 0 {
            return Vec::new();
        }

        let mut sources: Vec<ScanSource> = Vec::new();
        let mut heap: BinaryHeap<ScanHeapItem> = BinaryHeap::new();

        // 1. MemTable cursor starting at `start_key`.
        let mem_entries: Vec<InternalEntry> = self
            .memtable
            .range(start_key.to_vec()..)
            .map(|(k, mv)| InternalEntry {
                key: k.clone(),
                seq: mv.seq,
                value: mv.value.clone(),
            })
            .collect();
        if !mem_entries.is_empty() {
            let first = mem_entries[0].clone();
            let src_idx = sources.len();
            sources.push(ScanSource::MemTable {
                entries: mem_entries,
                pos: 1,
            });
            heap.push(ScanHeapItem {
                key: first.key,
                seq: first.seq,
                value: first.value,
                source_idx: src_idx,
            });
        }

        // 2. Open SSTable scan cursors:
        //    - Leveled L1..Ln are non-overlapping sorted runs -> open ONE concatenating iterator
        //      per level starting at the first SSTable with max_key >= start_key (RocksDB TwoLevelIterator).
        //    - Leveled L0 and all Size-Tiered tiers contain overlapping runs -> open every SSTable
        //      whose max_key >= start_key.
        for lvl in 0..self.levels.len() {
            if self.strategy == CompactionStrategy::Leveled && lvl >= 1 {
                let first_sst =
                    self.levels[lvl].partition_point(|s| s.max_key.as_slice() < start_key);
                if first_sst < self.levels[lvl].len() {
                    let (index_pid, index_pages, blk_opt, steps) = {
                        let sst = &self.levels[lvl][first_sst];
                        let (b, st) = sst.find_first_block_ge(start_key);
                        (sst.block_page_id(1, 0), sst.index_pages, b, st)
                    };
                    if index_pages > 0 {
                        self.pool
                            .read_page(index_pid, ReadBucket::Scan, &mut self.stats);
                    }
                    self.stats.fence_probes += steps;

                    if let Some(blk_idx) = blk_opt {
                        let data_pid = self.levels[lvl][first_sst].block_page_id(0, blk_idx as u32);
                        self.pool
                            .read_page(data_pid, ReadBucket::Scan, &mut self.stats);

                        let blk_entries = &self.levels[lvl][first_sst].data_blocks[blk_idx].entries;
                        let entry_idx =
                            blk_entries.partition_point(|e| e.key.as_slice() < start_key);
                        if entry_idx < blk_entries.len() {
                            let first = blk_entries[entry_idx].clone();
                            let src_idx = sources.len();
                            sources.push(ScanSource::Sst {
                                level: lvl,
                                sst_pos: first_sst,
                                block_idx: blk_idx,
                                entry_idx: entry_idx + 1,
                                advance_level_run: true,
                            });
                            heap.push(ScanHeapItem {
                                key: first.key,
                                seq: first.seq,
                                value: first.value,
                                source_idx: src_idx,
                            });
                        }
                    }
                }
                continue;
            }

            for sst_pos in 0..self.levels[lvl].len() {
                if self.levels[lvl][sst_pos].max_key.as_slice() < start_key {
                    continue;
                }
                let (index_pid, index_pages, blk_opt, steps) = {
                    let sst = &self.levels[lvl][sst_pos];
                    let (b, st) = sst.find_first_block_ge(start_key);
                    (sst.block_page_id(1, 0), sst.index_pages, b, st)
                };
                if index_pages > 0 {
                    self.pool
                        .read_page(index_pid, ReadBucket::Scan, &mut self.stats);
                }
                self.stats.fence_probes += steps;

                let Some(blk_idx) = blk_opt else {
                    continue;
                };
                let data_pid = self.levels[lvl][sst_pos].block_page_id(0, blk_idx as u32);
                self.pool
                    .read_page(data_pid, ReadBucket::Scan, &mut self.stats);

                let blk_entries = &self.levels[lvl][sst_pos].data_blocks[blk_idx].entries;
                let entry_idx = blk_entries.partition_point(|e| e.key.as_slice() < start_key);
                if entry_idx < blk_entries.len() {
                    let first = blk_entries[entry_idx].clone();
                    let src_idx = sources.len();
                    sources.push(ScanSource::Sst {
                        level: lvl,
                        sst_pos,
                        block_idx: blk_idx,
                        entry_idx: entry_idx + 1,
                        advance_level_run: false,
                    });
                    heap.push(ScanHeapItem {
                        key: first.key,
                        seq: first.seq,
                        value: first.value,
                        source_idx: src_idx,
                    });
                }
            }
        }

        let mut results = Vec::with_capacity(limit.min(256));
        let mut last_key: Option<Vec<u8>> = None;

        while let Some(item) = heap.pop() {
            // Advance this source lazily before inspecting the popped entry.
            let next_entry = match &mut sources[item.source_idx] {
                ScanSource::MemTable { entries, pos } => {
                    if *pos < entries.len() {
                        let e = entries[*pos].clone();
                        *pos += 1;
                        Some(e)
                    } else {
                        None
                    }
                }
                ScanSource::Sst {
                    level,
                    sst_pos,
                    block_idx,
                    entry_idx,
                    advance_level_run,
                } => {
                    let sst = &self.levels[*level][*sst_pos];
                    if *entry_idx < sst.data_blocks[*block_idx].entries.len() {
                        let e = sst.data_blocks[*block_idx].entries[*entry_idx].clone();
                        *entry_idx += 1;
                        Some(e)
                    } else if *block_idx + 1 < sst.data_blocks.len() {
                        *block_idx += 1;
                        *entry_idx = 1;
                        let next_blk = *block_idx;
                        let pid = sst.block_page_id(0, next_blk as u32);
                        self.pool.read_page(pid, ReadBucket::Scan, &mut self.stats);
                        let e =
                            self.levels[*level][*sst_pos].data_blocks[next_blk].entries[0].clone();
                        Some(e)
                    } else if *advance_level_run && *sst_pos + 1 < self.levels[*level].len() {
                        *sst_pos += 1;
                        *block_idx = 0;
                        *entry_idx = 1;
                        let next_sst = &self.levels[*level][*sst_pos];
                        if next_sst.index_pages > 0 {
                            let idx_pid = next_sst.block_page_id(1, 0);
                            self.pool
                                .read_page(idx_pid, ReadBucket::Scan, &mut self.stats);
                        }
                        let data_pid = next_sst.block_page_id(0, 0);
                        self.pool
                            .read_page(data_pid, ReadBucket::Scan, &mut self.stats);
                        let e = self.levels[*level][*sst_pos].data_blocks[0].entries[0].clone();
                        Some(e)
                    } else {
                        None
                    }
                }
            };
            if let Some(ne) = next_entry {
                heap.push(ScanHeapItem {
                    key: ne.key,
                    seq: ne.seq,
                    value: ne.value,
                    source_idx: item.source_idx,
                });
            }

            if last_key.as_deref() == Some(item.key.as_slice()) {
                continue;
            }
            last_key = Some(item.key.clone());

            match item.value {
                Some(val) => {
                    results.push((item.key, val));
                    if results.len() >= limit {
                        break;
                    }
                }
                None => {
                    self.stats.tombstones_scanned += 1;
                }
            }
        }

        results
    }

    /// Full ordered live dump for end-of-trace oracle verification (does not charge stats).
    pub fn dump_all_live(&self) -> Vec<(Vec<u8>, Vec<u8>)> {
        let mut merged: BTreeMap<Vec<u8>, (u64, Option<Vec<u8>>)> = BTreeMap::new();
        for lvl in &self.levels {
            for sst in lvl {
                for blk in &sst.data_blocks {
                    for e in &blk.entries {
                        let replace = merged
                            .get(&e.key)
                            .is_none_or(|(prev_seq, _)| e.seq > *prev_seq);
                        if replace {
                            merged.insert(e.key.clone(), (e.seq, e.value.clone()));
                        }
                    }
                }
            }
        }
        for (k, mv) in &self.memtable {
            let replace = merged.get(k).is_none_or(|(prev_seq, _)| mv.seq > *prev_seq);
            if replace {
                merged.insert(k.clone(), (mv.seq, mv.value.clone()));
            }
        }
        merged
            .into_iter()
            .filter_map(|(k, (_, v))| v.map(|val| (k, val)))
            .collect()
    }

    /// Recompute exact disk byte breakdown (data/index/filter) & live logical bytes.
    pub fn refresh_space_accounting(&mut self) {
        let mut data_pages = 0u64;
        let mut index_pages = 0u64;
        let mut filter_pages = 0u64;
        let mut tombstone_bytes = 0u64;
        for lvl in &self.levels {
            for sst in lvl {
                data_pages += sst.data_pages() as u64;
                index_pages += sst.index_pages as u64;
                filter_pages += sst.filter_pages as u64;
                tombstone_bytes += sst.tombstone_bytes;
            }
        }
        self.stats.data_bytes_total = data_pages * (PAGE_SIZE as u64);
        self.stats.index_bytes_total = index_pages * (PAGE_SIZE as u64);
        self.stats.filter_bytes_total = filter_pages * (PAGE_SIZE as u64);
        self.stats.disk_bytes_total =
            (data_pages + index_pages + filter_pages) * (PAGE_SIZE as u64);
        self.stats.memtable_bytes = self.memtable_bytes as u64;
        self.stats.tombstone_bytes = tombstone_bytes;
    }

    /// Synchronize exact live logical bytes from ground-truth live dataset size.
    pub fn set_live_logical(&mut self, live_keys: u64, live_logical_bytes: u64) {
        self.stats.live_key_count = live_keys;
        self.stats.live_logical_bytes = live_logical_bytes;
        self.stats.dead_or_obsolete_bytes = self
            .stats
            .disk_bytes_total
            .saturating_sub(live_logical_bytes)
            .saturating_sub(self.stats.tombstone_bytes);
    }

    pub fn stats(&self) -> &IoStats {
        &self.stats
    }

    pub fn level_pages(&self) -> Vec<u32> {
        self.levels
            .iter()
            .map(|lvl| lvl.iter().map(Sstable::total_pages).sum())
            .collect()
    }

    pub fn take_events(&mut self) -> Vec<StorageEvent> {
        core::mem::take(&mut self.events)
    }

    pub fn snapshot(&self) -> EngineResult {
        // Walk newest-to-oldest SSTables to accurately classify live vs obsolete entries.
        let mut winning_keys: BTreeSet<Vec<u8>> = self.memtable.keys().cloned().collect();
        let mut sst_infos: Vec<SstInfo> = Vec::new();
        for lvl in &self.levels {
            for sst in lvl.iter().rev() {
                sst_infos.push(sst.to_info(&mut winning_keys));
            }
        }
        // Sort cleanly by (level ASC, sst_id ASC) for UI display.
        sst_infos.sort_by_key(|s| (s.level, s.sst_id));
        let kind = self.engine_kind();
        EngineResult {
            engine: kind,
            label: kind.label().to_string(),
            stats: self.stats.clone(),
            waf: self.stats.waf(self.wal_enabled),
            waf_data: self.stats.waf_data(),
            waf_with_wal: self.stats.waf_with_wal(),
            raf: self.stats.raf(),
            point_raf: self.stats.point_raf(),
            scan_raf: self.stats.scan_raf(),
            saf: self.stats.saf(),
            filter_fpr: self.stats.filter_fpr(),
            tree_height: self.levels.len() as u8,
            btree_pages: Vec::new(),
            sstables: sst_infos,
            level_pages: self.level_pages(),
        }
    }
}
