//! Deterministic bounded LRU 4 KiB page / block buffer pool.
//!
//! Uses ordered containers only (a page-id-sorted `Vec` and a `VecDeque`; no hashing) for
//! cross-target determinism.

use crate::model::{IoStats, ReadBucket};
use std::collections::VecDeque;

#[derive(Debug, Clone)]
struct CacheEntry {
    last_tick: u64,
    dirty: bool,
}

/// Resident pages as a `Vec` sorted by page id (binary-searched). Pools hold at most a few
/// hundred pages, where this beats a `BTreeMap` on lookups and is cheap to update.
#[derive(Debug, Clone, Default)]
struct Resident {
    slots: Vec<(u64, CacheEntry)>,
}

impl Resident {
    fn find(&self, page_id: u64) -> Result<usize, usize> {
        self.slots.binary_search_by(|(pid, _)| pid.cmp(&page_id))
    }

    fn len(&self) -> usize {
        self.slots.len()
    }

    fn get(&self, page_id: &u64) -> Option<&CacheEntry> {
        self.find(*page_id).ok().map(|i| &self.slots[i].1)
    }

    fn get_mut(&mut self, page_id: &u64) -> Option<&mut CacheEntry> {
        self.find(*page_id).ok().map(|i| &mut self.slots[i].1)
    }

    fn insert(&mut self, page_id: u64, entry: CacheEntry) {
        match self.find(page_id) {
            Ok(i) => self.slots[i].1 = entry,
            Err(i) => self.slots.insert(i, (page_id, entry)),
        }
    }

    fn remove(&mut self, page_id: &u64) -> Option<CacheEntry> {
        self.find(*page_id).ok().map(|i| self.slots.remove(i).1)
    }

    /// Remove every page with id in `lo..hi`.
    fn remove_range(&mut self, lo: u64, hi: u64) {
        let start = self.slots.partition_point(|(pid, _)| *pid < lo);
        let end = self.slots.partition_point(|(pid, _)| *pid < hi);
        if start < end {
            self.slots.drain(start..end);
        }
    }

    fn values(&self) -> impl Iterator<Item = &CacheEntry> {
        self.slots.iter().map(|(_, e)| e)
    }

    fn values_mut(&mut self) -> impl Iterator<Item = &mut CacheEntry> {
        self.slots.iter_mut().map(|(_, e)| e)
    }
}

/// Independent per-engine LRU buffer pool tracking exact 4 KiB page reads & dirty evictions.
///
/// Recency is kept in a tick-ordered queue of `(tick, page_id)` touches. A touch appends a new
/// record and leaves the previous one behind as stale (its tick no longer matches the entry),
/// so the least-recently-used page is always the first non-stale record at the front.
#[derive(Debug, Clone)]
pub struct BufferPool {
    capacity: usize,
    tick: u64,
    entries: Resident,
    lru_order: VecDeque<(u64, u64)>,
}

impl BufferPool {
    pub fn new(capacity_pages: usize) -> Self {
        Self {
            capacity: capacity_pages,
            tick: 0,
            entries: Resident::default(),
            lru_order: VecDeque::new(),
        }
    }

    fn next_tick(&mut self) -> u64 {
        self.tick += 1;
        self.tick
    }

    /// Append a recency record and drop stale ones once they outnumber the live entries.
    fn push_touch(&mut self, tick: u64, page_id: u64) {
        self.lru_order.push_back((tick, page_id));
        if self.lru_order.len() > 8 * self.capacity + 256 {
            let entries = &self.entries;
            self.lru_order
                .retain(|&(t, pid)| entries.get(&pid).is_some_and(|e| e.last_tick == t));
        }
    }

    fn evict_one_if_full(&mut self, stats: &mut IoStats) {
        if self.capacity == 0 || self.entries.len() < self.capacity {
            return;
        }
        while let Some((tick, victim_pid)) = self.lru_order.pop_front() {
            let live = self
                .entries
                .get(&victim_pid)
                .is_some_and(|e| e.last_tick == tick);
            if !live {
                continue;
            }
            if let Some(victim) = self.entries.remove(&victim_pid) {
                if victim.dirty {
                    stats.physical_pages_written += 1;
                }
            }
            break;
        }
    }

    /// Read a 4 KiB page/block through the LRU pool. Returns `true` if physical disk read occurred.
    pub fn read_page(&mut self, page_id: u64, bucket: ReadBucket, stats: &mut IoStats) -> bool {
        if self.capacity == 0 {
            stats.cache_misses += 1;
            stats.record_read(bucket, 1);
            return true;
        }
        if let Some(entry) = self.entries.get_mut(&page_id) {
            self.tick += 1;
            let new_tick = self.tick;
            entry.last_tick = new_tick;
            self.push_touch(new_tick, page_id);
            stats.cache_hits += 1;
            return false;
        }
        stats.cache_misses += 1;
        stats.record_read(bucket, 1);
        self.evict_one_if_full(stats);
        let t = self.next_tick();
        self.entries.insert(
            page_id,
            CacheEntry {
                last_tick: t,
                dirty: false,
            },
        );
        self.push_touch(t, page_id);
        true
    }

    /// Mark a page dirty in the pool (or write immediately when `capacity == 0`).
    pub fn mark_dirty(&mut self, page_id: u64, stats: &mut IoStats) {
        if self.capacity == 0 {
            stats.physical_pages_written += 1;
            return;
        }
        if let Some(entry) = self.entries.get_mut(&page_id) {
            self.tick += 1;
            let new_tick = self.tick;
            entry.last_tick = new_tick;
            entry.dirty = true;
            self.push_touch(new_tick, page_id);
            return;
        }
        self.evict_one_if_full(stats);
        let t = self.next_tick();
        self.entries.insert(
            page_id,
            CacheEntry {
                last_tick: t,
                dirty: true,
            },
        );
        self.push_touch(t, page_id);
    }

    /// Flush all currently dirty pages to disk (checkpoint / mandatory end-of-trace durability).
    pub fn flush_dirty(&mut self, stats: &mut IoStats) -> u64 {
        let mut flushed = 0u64;
        for entry in self.entries.values_mut() {
            if entry.dirty {
                entry.dirty = false;
                stats.physical_pages_written += 1;
                flushed += 1;
            }
        }
        flushed
    }

    /// Remove a cached page/block without writing (e.g. deleted compacted SSTable or freed page).
    pub fn invalidate(&mut self, page_id: u64) {
        // Any queued recency record for this page becomes stale and is skipped later.
        self.entries.remove(&page_id);
    }

    /// Remove every cached page whose id lies in `lo..hi` (same as calling [`Self::invalidate`]
    /// on each of them).
    pub fn invalidate_range(&mut self, lo: u64, hi: u64) {
        self.entries.remove_range(lo, hi);
    }

    pub fn dirty_count(&self) -> usize {
        self.entries.values().filter(|e| e.dirty).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lru_evicts_oldest_and_counts_dirty_writeback() {
        let mut pool = BufferPool::new(2);
        let mut stats = IoStats::default();
        assert!(pool.read_page(1, ReadBucket::Point, &mut stats));
        pool.mark_dirty(1, &mut stats);
        assert!(pool.read_page(2, ReadBucket::Point, &mut stats));
        assert!(!pool.read_page(2, ReadBucket::Point, &mut stats));
        assert_eq!(stats.cache_hits, 1);
        assert_eq!(stats.point_pages_read, 2);
        assert_eq!(stats.physical_pages_written, 0);

        // Reading page 3 evicts dirty page 1 -> 1 physical write.
        assert!(pool.read_page(3, ReadBucket::Point, &mut stats));
        assert_eq!(stats.physical_pages_written, 1);
        assert_eq!(pool.dirty_count(), 0);
    }

    #[test]
    fn direct_io_zero_capacity_writes_immediately() {
        let mut pool = BufferPool::new(0);
        let mut stats = IoStats::default();
        assert!(pool.read_page(7, ReadBucket::WritePath, &mut stats));
        pool.mark_dirty(7, &mut stats);
        assert_eq!(stats.write_path_pages_read, 1);
        assert_eq!(stats.physical_pages_written, 1);
    }
}
