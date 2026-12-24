//! Immutable 4,096-byte block-aligned SSTables with fence pointers and Bloom/Ribbon filters.

use crate::bytes;
use crate::filter::SstFilter;
use crate::model::{FilterKind, SstInfo, PAGE_SIZE};
use std::collections::BTreeSet;

/// Fixed per-data-block header bytes (checksum/count/flags).
pub const DATA_BLOCK_HEADER_BYTES: usize = 16;
/// Fixed per-entry overhead inside a data block (`key_len:2 + val_len:2 + seq_kind:8 + flags:1`).
pub const ENTRY_OVERHEAD_BYTES: usize = 13;
/// Fixed header bytes at the start of an SSTable's first index page.
pub const INDEX_HEADER_BYTES: usize = 16;

/// Internal versioned entry carrying RocksDB-style `(seq << 8) | kind` ordering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalEntry {
    pub key: Vec<u8>,
    pub seq: u64,
    /// `Some(value)` = Put (`kind = 1`), `None` = Tombstone (`kind = 0`).
    pub value: Option<Vec<u8>>,
}

impl InternalEntry {
    pub fn encoded_bytes(&self) -> usize {
        ENTRY_OVERHEAD_BYTES + self.key.len() + self.value.as_ref().map_or(0, Vec::len)
    }

    pub fn is_tombstone(&self) -> bool {
        self.value.is_none()
    }
}

/// One 4,096-byte physical SSTable data block.
#[derive(Debug, Clone)]
pub struct DataBlock {
    pub entries: Vec<InternalEntry>,
    pub min_key: Vec<u8>,
    pub max_key: Vec<u8>,
    pub used_bytes: usize,
}

/// Fence pointer indexing one 4,096-byte data block.
#[derive(Debug, Clone)]
pub struct FencePointer {
    pub min_key: Vec<u8>,
    pub max_key: Vec<u8>,
    pub block_idx: usize,
}

/// Immutable on-disk SSTable partitioned into 4 KiB data, index, and filter blocks.
#[derive(Debug, Clone)]
pub struct Sstable {
    pub sst_id: u32,
    pub level: u8,
    pub min_seq: u64,
    pub max_seq: u64,
    pub min_key: Vec<u8>,
    pub max_key: Vec<u8>,
    pub data_blocks: Vec<DataBlock>,
    pub fence_pointers: Vec<FencePointer>,
    /// Index page (0-based, within this table's index pages) holding each fence pointer.
    /// Entries never straddle a page boundary.
    pub fence_index_page: Vec<u32>,
    pub index_pages: u32,
    pub filter_pages: u32,
    pub filter: SstFilter,
    pub entry_count: u32,
    pub tombstone_count: u32,
    pub payload_bytes: u64,
    pub tombstone_bytes: u64,
    pub filter_probes: u64,
    pub filter_false_positives: u64,
}

impl Sstable {
    /// Build a new immutable SSTable from entries sorted by `(key ASC, seq DESC)`.
    /// Returns `(sstable, did_ribbon_fallback)`.
    pub fn build(
        sst_id: u32,
        level: u8,
        entries: Vec<InternalEntry>,
        filter_kind: FilterKind,
        bits_per_key: u8,
        filter_seed: u64,
    ) -> (Self, bool) {
        assert!(!entries.is_empty(), "cannot build empty SSTable");

        let min_key = entries[0].key.clone();
        let max_key = entries[entries.len() - 1].key.clone();
        let mut min_seq = u64::MAX;
        let mut max_seq = 0u64;
        let mut tombstone_count = 0u32;
        let mut payload_bytes = 0u64;
        let mut tombstone_bytes = 0u64;

        let total = entries.len();
        let mut data_blocks: Vec<DataBlock> = Vec::new();
        let mut cur_entries: Vec<InternalEntry> = Vec::new();
        let mut cur_bytes = DATA_BLOCK_HEADER_BYTES;

        for e in entries {
            min_seq = min_seq.min(e.seq);
            max_seq = max_seq.max(e.seq);
            let eb = e.encoded_bytes();
            if e.is_tombstone() {
                tombstone_count += 1;
                tombstone_bytes += eb as u64;
            } else {
                payload_bytes += (e.key.len() + e.value.as_ref().map_or(0, Vec::len)) as u64;
            }

            if !cur_entries.is_empty() && cur_bytes + eb > PAGE_SIZE {
                let b_min = cur_entries[0].key.clone();
                let b_max = cur_entries[cur_entries.len() - 1].key.clone();
                // Blocks of one table hold similar entry counts: size the next one alike.
                let next_cap = cur_entries.len() + 2;
                data_blocks.push(DataBlock {
                    entries: cur_entries,
                    min_key: b_min,
                    max_key: b_max,
                    used_bytes: cur_bytes,
                });
                cur_entries = Vec::with_capacity(next_cap);
                cur_bytes = DATA_BLOCK_HEADER_BYTES;
            }
            cur_bytes += eb;
            cur_entries.push(e);
        }
        if !cur_entries.is_empty() {
            let b_min = cur_entries[0].key.clone();
            let b_max = cur_entries[cur_entries.len() - 1].key.clone();
            data_blocks.push(DataBlock {
                entries: cur_entries,
                min_key: b_min,
                max_key: b_max,
                used_bytes: cur_bytes,
            });
        }

        // Partitioned index: fence entries (`8 + key` bytes) are packed into 4 KiB index pages
        // after a 16-byte header, starting a new page when an entry would straddle a boundary.
        // The table handle keeps the small top-level partition index (first key per index page)
        // in memory, so a point lookup reads exactly the one index page holding the fence it
        // lands on. A scan whose start key falls in the gap after the last block of one index
        // page reads that page and the next one (see `find_first_block_ge`).
        let mut fence_pointers = Vec::with_capacity(data_blocks.len());
        let mut fence_index_page = Vec::with_capacity(data_blocks.len());
        let mut page = 0u32;
        let mut used = INDEX_HEADER_BYTES;
        for (idx, blk) in data_blocks.iter().enumerate() {
            let eb = 8 + blk.min_key.len();
            if used + eb > PAGE_SIZE {
                page += 1;
                used = 0;
            }
            used += eb;
            fence_index_page.push(page);
            fence_pointers.push(FencePointer {
                min_key: blk.min_key.clone(),
                max_key: blk.max_key.clone(),
                block_idx: idx,
            });
        }
        let index_pages = page + 1;

        // Collect unique user keys in deterministic sorted order for filter construction.
        let mut entry_count = 0u32;
        let mut key_refs: Vec<&[u8]> = Vec::with_capacity(total);
        for blk in &data_blocks {
            for e in &blk.entries {
                entry_count += 1;
                if !key_refs.last().is_some_and(|k| bytes::eq(k, &e.key)) {
                    key_refs.push(e.key.as_slice());
                }
            }
        }
        let (filter, did_fallback) = SstFilter::build(
            filter_kind,
            &key_refs,
            bits_per_key,
            filter_seed ^ ((sst_id as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15)),
        );
        let filter_bytes = filter.serialized_bytes();
        let filter_pages = if filter_bytes == 0 {
            0
        } else {
            filter_bytes.div_ceil(PAGE_SIZE) as u32
        };

        (
            Self {
                sst_id,
                level,
                min_seq,
                max_seq,
                min_key,
                max_key,
                data_blocks,
                fence_pointers,
                fence_index_page,
                index_pages,
                filter_pages,
                filter,
                entry_count,
                tombstone_count,
                payload_bytes,
                tombstone_bytes,
                filter_probes: 0,
                filter_false_positives: 0,
            },
            did_fallback,
        )
    }

    pub fn data_pages(&self) -> u32 {
        self.data_blocks.len() as u32
    }

    pub fn total_pages(&self) -> u32 {
        self.data_pages() + self.index_pages + self.filter_pages
    }

    pub fn overlaps_key(&self, key: &[u8]) -> bool {
        bytes::cmp(key, &self.min_key).is_ge() && bytes::cmp(key, &self.max_key).is_le()
    }

    pub fn overlaps_range(&self, min_k: &[u8], max_k: &[u8]) -> bool {
        bytes::cmp(&self.min_key, max_k).is_le() && bytes::cmp(&self.max_key, min_k).is_ge()
    }

    /// Unique buffer-pool page ID encoding `(sst_id, kind_tag, block_idx)`.
    /// `kind_tag`: `0` = data block, `1` = index block, `2` = filter block.
    pub fn block_page_id(&self, kind_tag: u8, block_idx: u32) -> u64 {
        ((self.sst_id as u64) << 24) | ((kind_tag as u64) << 20) | (block_idx as u64)
    }

    /// Index page holding fence pointer `fence_idx` (clamped to the last fence).
    pub fn index_page_of(&self, fence_idx: usize) -> u32 {
        self.fence_index_page
            .get(fence_idx.min(self.fence_index_page.len().saturating_sub(1)))
            .copied()
            .unwrap_or(0)
    }

    /// Binary-search fence pointers for the block that could contain `key`.
    /// Returns `(Option<block_idx>, binary_search_steps, index_page_read)`: the index page is
    /// the one holding the fence the search lands on (the last fence with `min_key <= key`).
    pub fn find_block_for_key(&self, key: &[u8]) -> (Option<usize>, u64, u32) {
        let mut lo = 0usize;
        let mut hi = self.fence_pointers.len();
        let mut steps = 0u64;
        while lo < hi {
            steps += 1;
            let mid = lo + (hi - lo) / 2;
            if bytes::cmp(&self.fence_pointers[mid].min_key, key).is_le() {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if lo == 0 {
            return (None, steps.max(1), self.index_page_of(0));
        }
        let cand = lo - 1;
        let page = self.index_page_of(cand);
        if bytes::cmp(key, &self.fence_pointers[cand].max_key).is_le() {
            (Some(cand), steps.max(1), page)
        } else {
            (None, steps.max(1), page)
        }
    }

    /// Locate the first block with `max_key >= start_key`, as a two-level index lookup would.
    ///
    /// Returns `(Option<block_idx>, binary_search_steps, partition_page, next_page)`.
    /// Only the first key of each index page is resident, so the lookup first reads the
    /// *partition page*: the last index page whose first fence has `min_key <= start_key`
    /// (page 0 when `start_key` precedes every block). If that page holds a fence with
    /// `max_key >= start_key`, that block is the answer and `next_page` is `None`. Otherwise
    /// `start_key` lies in the gap after the last block of the partition page; the answer (if
    /// any) is the first fence of the following index page, which must be read too, and is
    /// returned as `Some(page)`. When no index page follows, the scan finds nothing and only
    /// the partition page is read.
    pub fn find_first_block_ge(&self, start_key: &[u8]) -> (Option<usize>, u64, u32, Option<u32>) {
        let mut lo = 0usize;
        let mut hi = self.fence_pointers.len();
        let mut steps = 0u64;
        while lo < hi {
            steps += 1;
            let mid = lo + (hi - lo) / 2;
            if bytes::cmp(&self.fence_pointers[mid].max_key, start_key).is_lt() {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        // Last fence with `min_key <= start_key` decides the partition page; fences are sorted
        // and disjoint, so it is `lo` itself or the one before it.
        let landing = if lo < self.fence_pointers.len()
            && bytes::cmp(&self.fence_pointers[lo].min_key, start_key).is_le()
        {
            lo
        } else {
            lo.saturating_sub(1)
        };
        let partition_page = self.index_page_of(landing);
        if lo < self.fence_pointers.len() {
            let answer_page = self.index_page_of(lo);
            let next_page = (answer_page != partition_page).then_some(answer_page);
            (Some(lo), steps.max(1), partition_page, next_page)
        } else {
            (None, steps.max(1), partition_page, None)
        }
    }

    /// Export inspector summary, classifying entries against the live winning-version set.
    pub fn to_info(&self, winning_keys: &mut BTreeSet<Vec<u8>>) -> SstInfo {
        self.info_with(|key| {
            if winning_keys.contains(key) {
                false
            } else {
                winning_keys.insert(key.to_vec())
            }
        })
    }

    /// Borrowed variant of [`Self::to_info`]: the winning-version set holds
    /// `(bytes::prefix16(key), key)` pairs (same order as the keys, cheaper comparisons).
    pub fn to_info_refs<'a>(&'a self, winning_keys: &mut BTreeSet<(u128, &'a [u8])>) -> SstInfo {
        self.info_with(|key| winning_keys.insert((bytes::prefix16(key), key)))
    }

    /// Build the inspector summary; `first_seen(key)` must return `true` exactly when no newer
    /// version of `key` has been classified yet (and record it).
    fn info_with<'a>(&'a self, mut first_seen: impl FnMut(&'a [u8]) -> bool) -> SstInfo {
        let mut live_entries = 0u32;
        let mut obsolete_entries = 0u32;
        let mut tombstone_entries = 0u32;
        let mut live_bytes = 0u64;
        let mut obsolete_bytes = 0u64;
        let mut tombstone_bytes = 0u64;

        for blk in &self.data_blocks {
            for e in &blk.entries {
                let sz = e.encoded_bytes() as u64;
                let is_newest = first_seen(e.key.as_slice());
                if e.is_tombstone() {
                    tombstone_entries += 1;
                    tombstone_bytes += sz;
                } else if is_newest {
                    live_entries += 1;
                    live_bytes += sz;
                } else {
                    obsolete_entries += 1;
                    obsolete_bytes += sz;
                }
            }
        }

        let fence_sample: Vec<String> = self
            .fence_pointers
            .iter()
            .take(8)
            .map(|fp| String::from_utf8_lossy(&fp.min_key).into_owned())
            .collect();

        SstInfo {
            sst_id: self.sst_id,
            level: self.level,
            data_pages: self.data_pages(),
            index_pages: self.index_pages,
            filter_pages: self.filter_pages,
            total_pages: self.total_pages(),
            entry_count: self.entry_count,
            live_entries,
            obsolete_entries,
            tombstone_entries,
            live_bytes,
            obsolete_bytes,
            tombstone_bytes,
            filter_bytes: self.filter.serialized_bytes() as u32,
            filter_kind: self.filter.kind(),
            filter_fpr_theoretical: self.filter.theoretical_fpr(),
            filter_probes: self.filter_probes,
            filter_false_positives: self.filter_false_positives,
            min_key: String::from_utf8_lossy(&self.min_key).into_owned(),
            max_key: String::from_utf8_lossy(&self.max_key).into_owned(),
            fence_sample,
        }
    }
}
