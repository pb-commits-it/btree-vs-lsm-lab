//! Page-accurate Leveled and Size-Tiered LSM-Tree storage engine.
//!
//! Features:
//! - Ordered MemTable with monotonic `seq: u64` (`InternalKey`)
//! - 4 KiB block-aligned SSTables with fence pointers & Bloom/Ribbon filters
//! - Independent unified LRU block cache for foreground reads (`fill_cache = false` on compaction)
//! - Full-L0 Leveled compaction + cascading `while`-loop level checks
//! - Size-Tiered compaction with mathematically safe per-key tombstone dropping
//!   (never drops a tombstone if any older SSTable in `Tier k+1` or `Tier > k+1` overlaps its key)
//! - Lazy k-way cursor merge for `SCAN(start_key, limit)` counting `tombstones_scanned`

use crate::buffer_pool::BufferPool;
use crate::bytes;
use crate::model::{
    EngineKind, EngineResult, FilterKind, IoStats, LabConfig, ReadBucket, SstInfo, StorageEvent,
    PAGE_SIZE,
};
use crate::sstable::{DataBlock, InternalEntry, Sstable, DATA_BLOCK_HEADER_BYTES};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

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

/// Ordered MemTable keyed by the big-endian 16-byte key prefix (cheap integer comparisons)
/// with a small key-sorted bucket per prefix for keys that share it.
///
/// Prefix order is a coarsening of byte-lexicographic key order, so iterating buckets in
/// prefix order and each bucket in key order visits keys in exact lexicographic order.
#[derive(Debug, Clone, Default)]
struct MemTable {
    buckets: BTreeMap<u128, Vec<(Vec<u8>, MemValue)>>,
    len: usize,
}

impl MemTable {
    fn is_empty(&self) -> bool {
        self.len == 0
    }

    fn get(&self, key: &[u8]) -> Option<&MemValue> {
        self.buckets
            .get(&key_prefix(key))?
            .iter()
            .find(|(k, _)| bytes::eq(k, key))
            .map(|(_, mv)| mv)
    }

    /// Insert or overwrite `key`; returns the previous value length (`0` for a tombstone) if
    /// the key was already present.
    fn upsert(&mut self, key: &[u8], seq: u64, value: Option<Vec<u8>>) -> Option<usize> {
        let bucket = self.buckets.entry(key_prefix(key)).or_default();
        let pos = bucket.partition_point(|(k, _)| bytes::cmp(k, key).is_lt());
        if let Some((k, prev)) = bucket.get_mut(pos) {
            if bytes::eq(k, key) {
                let old_len = prev.value.as_ref().map_or(0, Vec::len);
                prev.seq = seq;
                prev.value = value;
                return Some(old_len);
            }
        }
        bucket.insert(pos, (key.to_vec(), MemValue { seq, value }));
        self.len += 1;
        None
    }

    fn iter(&self) -> impl Iterator<Item = (&[u8], &MemValue)> {
        self.buckets
            .values()
            .flat_map(|b| b.iter().map(|(k, mv)| (k.as_slice(), mv)))
    }

    /// Cursor over the entries with key `>= start`, in key order.
    fn cursor_from<'a>(&'a self, start: &[u8]) -> MemCursor<'a> {
        let mut buckets = self.buckets.range(key_prefix(start)..);
        let (bucket, idx) = match buckets.next() {
            // Only the bucket sharing `start`'s prefix can hold keys below `start`.
            Some((_, b)) => (
                b.as_slice(),
                b.partition_point(|(k, _)| bytes::cmp(k, start).is_lt()),
            ),
            None => (&[][..], 0),
        };
        MemCursor {
            buckets,
            bucket,
            idx,
        }
    }

    /// Drain every entry in key order.
    fn take_sorted(&mut self) -> impl Iterator<Item = (Vec<u8>, MemValue)> {
        self.len = 0;
        core::mem::take(&mut self.buckets).into_values().flatten()
    }
}

/// Borrowed `(key, seq, value)` view of one stored version (`None` value = tombstone).
type VersionRef<'a> = (&'a [u8], u64, Option<&'a [u8]>);

/// Forward cursor over a [`MemTable`] in key order.
struct MemCursor<'a> {
    buckets: std::collections::btree_map::Range<'a, u128, Vec<(Vec<u8>, MemValue)>>,
    bucket: &'a [(Vec<u8>, MemValue)],
    idx: usize,
}

impl<'a> MemCursor<'a> {
    fn next_entry(&mut self) -> Option<(&'a [u8], &'a MemValue)> {
        loop {
            if let Some((k, mv)) = self.bucket.get(self.idx) {
                self.idx += 1;
                return Some((k.as_slice(), mv));
            }
            self.bucket = self.buckets.next()?.1.as_slice();
            self.idx = 0;
        }
    }
}

/// Head entry of one cursor in the lazy k-way merge for `SCAN`.
///
/// Borrows key/value bytes from the MemTable and SSTables (which are immutable during a scan),
/// so shadowed versions and tombstones are never copied.
#[derive(Debug, Clone, Copy)]
struct ScanItem<'a> {
    /// First 16 key bytes (zero-padded) as two little-endian words: equal words mean equal
    /// bytes, and the lowest differing byte of unequal words is the first differing key byte.
    head: [u64; 2],
    key: &'a [u8],
    seq: u64,
    value: Option<&'a [u8]>,
    source_idx: usize,
}

impl<'a> ScanItem<'a> {
    #[inline(always)]
    fn new(key: &'a [u8], seq: u64, value: Option<&'a [u8]>, source_idx: usize) -> Self {
        Self {
            head: bytes::head_words(key),
            key,
            seq,
            value,
            source_idx,
        }
    }

    /// Byte-lexicographic key order (identical to `<[u8] as Ord>::cmp` on the keys).
    #[inline(always)]
    fn key_order(&self, other: &Self) -> Ordering {
        for (x, y) in self.head.iter().zip(&other.head) {
            if x != y {
                let shift = (x ^ y).trailing_zeros() & !7;
                return ((x >> shift) & 0xff).cmp(&((y >> shift) & 0xff));
            }
        }
        if self.key.len() <= 16 && other.key.len() <= 16 {
            // Equal zero-padded heads: the shorter key is a prefix of the longer one.
            self.key.len().cmp(&other.key.len())
        } else {
            bytes::cmp(self.key, other.key)
        }
    }

    /// Merge order: smaller key first; on equal key the higher seq (newer version) first;
    /// then the lower source index. This is a strict total order over the cursor heads.
    #[inline(always)]
    fn precedes(&self, other: &Self) -> bool {
        match self.key_order(other) {
            Ordering::Less => true,
            Ordering::Greater => false,
            Ordering::Equal => (self.seq, other.source_idx) > (other.seq, self.source_idx),
        }
    }
}

/// Big-endian, zero-padded 16-byte key prefix (see [`bytes::prefix16`]).
fn key_prefix(key: &[u8]) -> u128 {
    bytes::prefix16(key)
}

/// Location of the newest version of a key found by a point lookup.
enum PointHit {
    Absent,
    MemTable,
    Sst {
        level: usize,
        sst_pos: usize,
        block_idx: usize,
        entry_idx: usize,
    },
}

/// Cursor over one SSTable (or, for Leveled L1..Ln, one concatenated sorted run of SSTables)
/// inside a `SCAN`. Holds slices of the run/blocks so advancing is plain slice indexing.
struct SstCursor<'a> {
    run: &'a [Sstable],
    sst_pos: usize,
    blocks: &'a [DataBlock],
    block_idx: usize,
    entries: &'a [InternalEntry],
    /// Index of the next entry to hand out from `entries`.
    entry_idx: usize,
    /// When true (Leveled L1..Ln), lazily concatenate into `sst_pos + 1` on exhaustion.
    advance_level_run: bool,
}

impl<'a> SstCursor<'a> {
    /// Next entry in key order, charging the block (and index) page reads a real iterator
    /// would issue when it crosses into a new data block or SSTable.
    #[inline(always)]
    fn advance(&mut self, pool: &mut BufferPool, stats: &mut IoStats) -> Option<&'a InternalEntry> {
        if let Some(e) = self.entries.get(self.entry_idx) {
            self.entry_idx += 1;
            return Some(e);
        }
        let sst = &self.run[self.sst_pos];
        if self.block_idx + 1 < self.blocks.len() {
            self.block_idx += 1;
            // Crossing into a block whose fence lives on the next index page reads that page.
            let ipage = sst.index_page_of(self.block_idx);
            if ipage != sst.index_page_of(self.block_idx - 1) {
                pool.read_page(sst.block_page_id(1, ipage), ReadBucket::Scan, stats);
            }
            pool.read_page(
                sst.block_page_id(0, self.block_idx as u32),
                ReadBucket::Scan,
                stats,
            );
        } else if self.advance_level_run && self.sst_pos + 1 < self.run.len() {
            self.sst_pos += 1;
            let next_sst = &self.run[self.sst_pos];
            pool.read_page(next_sst.block_page_id(1, 0), ReadBucket::Scan, stats);
            pool.read_page(next_sst.block_page_id(0, 0), ReadBucket::Scan, stats);
            self.blocks = &next_sst.data_blocks;
            self.block_idx = 0;
        } else {
            return None;
        }
        self.entries = &self.blocks[self.block_idx].entries;
        self.entry_idx = 1;
        self.entries.first()
    }
}

/// Restore the min-heap property (in merge order) below `pos` for `heap[..len]`.
#[inline(always)]
fn sift_down(heap: &mut [usize], len: usize, mut pos: usize, heads: &[ScanItem<'_>]) {
    loop {
        let left = 2 * pos + 1;
        if left >= len {
            return;
        }
        let mut child = left;
        if left + 1 < len && heads[heap[left + 1]].precedes(&heads[heap[left]]) {
            child = left + 1;
        }
        if heads[heap[child]].precedes(&heads[heap[pos]]) {
            heap.swap(child, pos);
            pos = child;
        } else {
            return;
        }
    }
}

/// Unified page-accurate LSM-Tree supporting both Leveled and Size-Tiered compaction.
#[derive(Debug, Clone)]
pub struct LsmEngine {
    strategy: CompactionStrategy,
    seq: u64,
    next_sst_id: u32,
    memtable: MemTable,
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
            memtable: MemTable::default(),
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
        // Every page this SSTable can have cached (data blocks `0..data_pages`, index and
        // filter pages) shares its id prefix, so drop the whole `sst_id` page-id range.
        self.pool
            .invalidate_range(sst.block_page_id(0, 0), sst.block_page_id(0, 0) + (1 << 24));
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
        match self.memtable.upsert(key, self.seq, value) {
            Some(old_value_len) => {
                let old_bytes = 13 + key.len() + old_value_len;
                self.memtable_bytes = self.memtable_bytes.saturating_sub(old_bytes) + new_bytes;
            }
            None => self.memtable_bytes += new_bytes,
        }
        if self.memtable_bytes >= self.memtable_limit_bytes {
            // Flushing (and any compaction) refreshes the full space accounting.
            self.flush_memtable(op_idx);
        } else {
            // Without a flush the on-disk levels are unchanged: only the MemTable size moved.
            self.stats.memtable_bytes = self.memtable_bytes as u64;
        }
    }

    /// Flush non-empty MemTable into L0/Tier-0 SSTable and trigger cascading compaction if needed.
    pub fn flush_memtable(&mut self, op_idx: u32) {
        if self.memtable.is_empty() {
            return;
        }
        let entries: Vec<InternalEntry> = self
            .memtable
            .take_sorted()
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
                pages_dirtied: 0,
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
        l1_keep.sort_by(|a, b| bytes::cmp(&a.min_key, &b.min_key));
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
        dst_keep.sort_by(|a, b| bytes::cmp(&a.min_key, &b.min_key));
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
        let total_entries: usize = inputs.iter().map(|s| s.entry_count as usize).sum();
        let mut raw_entries: Vec<InternalEntry> = Vec::with_capacity(total_entries);
        for sst in inputs {
            pages_read += sst.total_pages();
            self.invalidate_sst_blocks(&sst);
            for blk in sst.data_blocks {
                raw_entries.extend(blk.entries);
            }
        }
        // Compaction reads bypass the LRU cache (`fill_cache = false`).
        self.stats.compaction_pages_read += pages_read as u64;
        let keys_in = raw_entries.len() as u32;

        // Sort by (key ASC, seq DESC) and keep only the newest version of each key.
        raw_entries.sort_by(|a, b| bytes::cmp(&a.key, &b.key).then_with(|| b.seq.cmp(&a.seq)));

        // Keep only the first (newest) version of each key.
        raw_entries.dedup_by(|later, first| bytes::eq(&later.key, &first.key));
        let mut merged: Vec<InternalEntry> = Vec::with_capacity(raw_entries.len());
        let mut tombstones_dropped = 0u32;
        for entry in raw_entries {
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
                pages_dirtied: 0,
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
        let total_entries: usize = inputs.iter().map(|s| s.entry_count as usize).sum();
        let mut raw_entries: Vec<InternalEntry> = Vec::with_capacity(total_entries);
        for sst in inputs {
            pages_read += sst.total_pages();
            self.invalidate_sst_blocks(&sst);
            for blk in sst.data_blocks {
                raw_entries.extend(blk.entries);
            }
        }
        self.stats.compaction_pages_read += pages_read as u64;
        let keys_in = raw_entries.len() as u32;

        raw_entries.sort_by(|a, b| bytes::cmp(&a.key, &b.key).then_with(|| b.seq.cmp(&a.seq)));

        // Keep only the first (newest) version of each key.
        raw_entries.dedup_by(|later, first| bytes::eq(&later.key, &first.key));
        let mut merged: Vec<InternalEntry> = Vec::with_capacity(raw_entries.len());
        let mut tombstones_dropped = 0u32;
        for entry in raw_entries {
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
                pages_dirtied: 0,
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
    /// Returns `Some(hit)` if the key (value or tombstone) was found, or `None` to keep searching.
    fn probe_sst_point(&mut self, level: usize, sst_pos: usize, key: &[u8]) -> Option<PointHit> {
        let (filter_active, filter_hit, filter_pages) = {
            let sst = &self.levels[level][sst_pos];
            if !sst.overlaps_key(key) {
                return None;
            }
            let active = sst.filter.is_active();
            let (hit, pages) = sst.filter.probe(key);
            (active, hit, pages)
        };

        if filter_active {
            // Charge every filter page the probe inspects (multi-page filters can need more
            // than one; a Bloom probe stops at its first zero bit).
            for &fp in filter_pages.as_slice() {
                let pid = self.levels[level][sst_pos].block_page_id(2, fp);
                self.pool.read_page(pid, ReadBucket::Point, &mut self.stats);
            }
            self.stats.filter_probes += 1;
            self.levels[level][sst_pos].filter_probes += 1;
            if !filter_hit {
                self.stats.filter_negatives += 1;
                return None;
            }
        }

        // Read the index page holding the fence pointer the binary search lands on.
        let (index_pid, block_opt, steps) = {
            let sst = &self.levels[level][sst_pos];
            let (blk, st, ipage) = sst.find_block_for_key(key);
            (sst.block_page_id(1, ipage), blk, st)
        };
        self.pool
            .read_page(index_pid, ReadBucket::Point, &mut self.stats);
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
        match entries.binary_search_by(|e| bytes::cmp(&e.key, key)) {
            Ok(idx) => Some(PointHit::Sst {
                level,
                sst_pos,
                block_idx: blk_idx,
                entry_idx: idx,
            }),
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

    /// Charge a foreground point lookup and locate the newest version of `key`.
    fn locate_point(&mut self, key: &[u8]) -> PointHit {
        self.stats.get_ops += 1;
        if self.memtable.get(key).is_some() {
            return PointHit::MemTable;
        }

        match self.strategy {
            CompactionStrategy::Leveled => {
                // L0: newest-to-oldest (overlapping).
                for idx in (0..self.levels[0].len()).rev() {
                    if let Some(hit) = self.probe_sst_point(0, idx, key) {
                        return hit;
                    }
                }
                // L1..Ln: non-overlapping sorted by min_key -> binary search at most 1 SSTable per level.
                for lvl in 1..self.levels.len() {
                    let pos =
                        self.levels[lvl].partition_point(|s| bytes::cmp(&s.min_key, key).is_le());
                    if pos > 0 {
                        let cand = pos - 1;
                        if let Some(hit) = self.probe_sst_point(lvl, cand, key) {
                            return hit;
                        }
                    }
                }
                PointHit::Absent
            }
            CompactionStrategy::SizeTiered => {
                // Tier 0..max_tier; within each tier newest-to-oldest (max_seq DESC).
                for tier in 0..self.levels.len() {
                    for idx in (0..self.levels[tier].len()).rev() {
                        if let Some(hit) = self.probe_sst_point(tier, idx, key) {
                            return hit;
                        }
                    }
                }
                PointHit::Absent
            }
        }
    }

    /// Foreground point lookup returning a borrowed value (`None` if absent or deleted).
    pub fn get_ref(&mut self, key: &[u8]) -> Option<&[u8]> {
        match self.locate_point(key) {
            PointHit::Absent => None,
            PointHit::MemTable => self.memtable.get(key).and_then(|mv| mv.value.as_deref()),
            PointHit::Sst {
                level,
                sst_pos,
                block_idx,
                entry_idx,
            } => self.levels[level][sst_pos].data_blocks[block_idx].entries[entry_idx]
                .value
                .as_deref(),
        }
    }

    pub fn get(&mut self, key: &[u8]) -> Option<Vec<u8>> {
        self.get_ref(key).map(<[u8]>::to_vec)
    }

    pub fn scan(&mut self, start_key: &[u8], limit: usize) -> Vec<(Vec<u8>, Vec<u8>)> {
        let mut results = Vec::with_capacity(limit.min(256));
        self.scan_visit(start_key, limit, |k, v| {
            results.push((k.to_vec(), v.to_vec()))
        });
        results
    }

    /// `SCAN(start_key, limit)` that hands each emitted live pair to `visit` (in key order)
    /// instead of copying it; returns the number of pairs emitted. Charges exactly the same
    /// page reads and counters as [`Self::scan`].
    pub fn scan_visit<F: FnMut(&[u8], &[u8])>(
        &mut self,
        start_key: &[u8],
        limit: usize,
        mut visit: F,
    ) -> usize {
        self.stats.scan_ops += 1;
        if limit == 0 {
            return 0;
        }

        let leveled = self.strategy == CompactionStrategy::Leveled;
        let levels = &self.levels;
        let memtable = &self.memtable;
        let pool = &mut self.pool;
        let stats = &mut self.stats;

        #[inline(always)]
        fn entry_item(e: &InternalEntry, source_idx: usize) -> ScanItem<'_> {
            ScanItem::new(&e.key, e.seq, e.value.as_deref(), source_idx)
        }
        fn mem_item<'a>(
            kv: Option<(&'a [u8], &'a MemValue)>,
            source_idx: usize,
        ) -> Option<ScanItem<'a>> {
            kv.map(|(k, mv)| ScanItem::new(k, mv.seq, mv.value.as_deref(), source_idx))
        }

        // Cursor 0 is the MemTable (when it has a candidate); cursor `i > 0` (or every cursor
        // when the MemTable has none) is `ssts[i - mem_offset]`; `heads[i]` is the cursor's
        // current, not yet merged entry.
        let mut ssts: Vec<SstCursor<'_>> = Vec::new();
        let mut heads: Vec<ScanItem<'_>> = Vec::new();

        // 1. MemTable cursor starting at `start_key` (a single ordered range iterator).
        let mut mem_iter = memtable.cursor_from(start_key);
        if let Some(item) = mem_item(mem_iter.next_entry(), 0) {
            heads.push(item);
        }
        let mem_offset = heads.len();

        // 2. Open SSTable scan cursors:
        //    - Leveled L1..Ln are non-overlapping sorted runs -> open ONE concatenating iterator
        //      per level starting at the first SSTable with max_key >= start_key (RocksDB TwoLevelIterator).
        //    - Leveled L0 and all Size-Tiered tiers contain overlapping runs -> open every SSTable
        //      whose max_key >= start_key.
        for (lvl, run) in levels.iter().enumerate() {
            let concat = leveled && lvl >= 1;
            let (lo, hi) = if concat {
                let first_sst = run.partition_point(|s| bytes::cmp(&s.max_key, start_key).is_lt());
                (first_sst, run.len().min(first_sst + 1))
            } else {
                (0, run.len())
            };
            for (sst_pos, sst) in run.iter().enumerate().take(hi).skip(lo) {
                if !concat && bytes::cmp(&sst.max_key, start_key).is_lt() {
                    continue;
                }
                // Partition page first; a start key in the gap after that page's last block
                // also reads the next index page, whose first fence is the answer.
                let (blk_opt, steps, ipage, next_ipage) = sst.find_first_block_ge(start_key);
                pool.read_page(sst.block_page_id(1, ipage), ReadBucket::Scan, stats);
                if let Some(np) = next_ipage {
                    pool.read_page(sst.block_page_id(1, np), ReadBucket::Scan, stats);
                }
                stats.fence_probes += steps;
                let Some(blk_idx) = blk_opt else {
                    continue;
                };
                pool.read_page(
                    sst.block_page_id(0, blk_idx as u32),
                    ReadBucket::Scan,
                    stats,
                );
                let blk_entries = sst.data_blocks[blk_idx].entries.as_slice();
                let entry_idx =
                    blk_entries.partition_point(|e| bytes::cmp(&e.key, start_key).is_lt());
                if let Some(first) = blk_entries.get(entry_idx) {
                    heads.push(entry_item(first, heads.len()));
                    ssts.push(SstCursor {
                        run,
                        sst_pos,
                        blocks: &sst.data_blocks,
                        block_idx: blk_idx,
                        entries: blk_entries,
                        entry_idx: entry_idx + 1,
                        advance_level_run: concat,
                    });
                }
            }
        }

        let heads = heads.as_mut_slice();
        let ssts = ssts.as_mut_slice();
        let mut emitted = 0usize;
        let mut last: Option<ScanItem<'_>> = None;

        // Binary min-heap (in merge order) of the cursors that still have a head entry.
        // `precedes` is a strict total order, so the selection sequence is fully determined.
        let mut heap: Vec<usize> = (0..heads.len()).collect();
        let heap_len = heap.len();
        let heap = &mut heap[..];
        let mut live = heap_len;
        for i in (0..live / 2).rev() {
            sift_down(heap, live, i, heads);
        }
        while live > 0 {
            let winner = heap[0];
            let item = heads[winner];
            // Advance this source lazily before inspecting the selected entry.
            let next_item = if item.source_idx < mem_offset {
                mem_item(mem_iter.next_entry(), item.source_idx)
            } else {
                ssts[item.source_idx - mem_offset]
                    .advance(pool, stats)
                    .map(|e| entry_item(e, item.source_idx))
            };
            match next_item {
                Some(next) => heads[winner] = next,
                None => {
                    live -= 1;
                    heap[0] = heap[live];
                }
            }
            sift_down(heap, live, 0, heads);

            if last.is_some_and(|prev| prev.key_order(&item) == Ordering::Equal) {
                continue;
            }
            last = Some(item);

            match item.value {
                Some(val) => {
                    visit(item.key, val);
                    emitted += 1;
                    if emitted >= limit {
                        break;
                    }
                }
                None => {
                    stats.tombstones_scanned += 1;
                }
            }
        }

        emitted
    }

    /// Full ordered live dump for end-of-trace oracle verification (does not charge stats).
    pub fn dump_all_live(&self) -> Vec<(Vec<u8>, Vec<u8>)> {
        self.dump_all_live_refs()
            .into_iter()
            .map(|(k, v)| (k.to_vec(), v.to_vec()))
            .collect()
    }

    /// Borrowed variant of [`Self::dump_all_live`] (no key/value copies).
    pub fn dump_all_live_refs(&self) -> Vec<(&[u8], &[u8])> {
        // Gather every version, order by (key ASC, seq DESC) and keep the newest per key.
        let mut all: Vec<VersionRef<'_>> = Vec::new();
        for lvl in &self.levels {
            for sst in lvl {
                for blk in &sst.data_blocks {
                    all.extend(
                        blk.entries
                            .iter()
                            .map(|e| (e.key.as_slice(), e.seq, e.value.as_deref())),
                    );
                }
            }
        }
        all.extend(
            self.memtable
                .iter()
                .map(|(k, mv)| (k, mv.seq, mv.value.as_deref())),
        );
        // Each SSTable / the MemTable contributes an already sorted run, which the stable
        // run-adaptive merge sort exploits.
        all.sort_by(|a, b| bytes::cmp(a.0, b.0).then_with(|| b.1.cmp(&a.1)));
        all.dedup_by(|later, first| bytes::eq(later.0, first.0));
        all.into_iter()
            .filter_map(|(k, _, v)| v.map(|val| (k, val)))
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
        let mut winning_keys: BTreeSet<(u128, &[u8])> = self
            .memtable
            .iter()
            .map(|(k, _)| (bytes::prefix16(k), k))
            .collect();
        let mut sst_infos: Vec<SstInfo> = Vec::new();
        for lvl in &self.levels {
            for sst in lvl.iter().rev() {
                sst_infos.push(sst.to_info_refs(&mut winning_keys));
            }
        }
        // Sort cleanly by (level ASC, sst_id ASC) for UI display.
        sst_infos.sort_by_key(|s| (s.level, s.sst_id));
        let mut res = self.snapshot_metrics();
        res.sstables = sst_infos;
        res
    }

    /// [`Self::snapshot`] without the per-SSTable inspector list (`sstables` is empty).
    pub fn snapshot_metrics(&self) -> EngineResult {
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
            sstables: Vec::new(),
            level_pages: self.level_pages(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_item_key_order_matches_slice_order() {
        let keys: [&[u8]; 14] = [
            b"",
            b"\0",
            b"a",
            b"a\0",
            b"ab",
            b"abcdefgh",
            b"abcdefgh\0",
            b"abcdefgi",
            b"k000000000000042",
            b"k000000000000042\0",
            b"k0000000000000420",
            b"k000000000000043",
            b"k0000000000000429999",
            &[0xff; 20],
        ];
        for (i, a) in keys.iter().enumerate() {
            for (j, b) in keys.iter().enumerate() {
                let x = ScanItem::new(a, 5, None, i);
                let y = ScanItem::new(b, 5, None, j);
                assert_eq!(x.key_order(&y), a.cmp(b), "{a:?} vs {b:?}");
                assert_eq!(bytes::prefix16(a) < bytes::prefix16(b), {
                    bytes::prefix16(a) != bytes::prefix16(b) && a < b
                });
            }
        }
        // Equal keys: newer seq first, then lower source index.
        let newer = ScanItem::new(b"k1", 9, None, 3);
        let older = ScanItem::new(b"k1", 4, None, 1);
        assert!(newer.precedes(&older) && !older.precedes(&newer));
        let left = ScanItem::new(b"k1", 4, None, 0);
        assert!(left.precedes(&older) && !older.precedes(&left));
    }
}
