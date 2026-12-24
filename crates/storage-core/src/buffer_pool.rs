//! Deterministic bounded LRU 4 KiB page / block buffer pool.
//!
//! Uses `BTreeMap` exclusively for cross-target determinism.

use crate::model::{IoStats, ReadBucket};
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
struct CacheEntry {
    last_tick: u64,
    dirty: bool,
}

/// Independent per-engine LRU buffer pool tracking exact 4 KiB page reads & dirty evictions.
#[derive(Debug, Clone)]
pub struct BufferPool {
    capacity: usize,
    tick: u64,
    entries: BTreeMap<u64, CacheEntry>,
    lru_order: BTreeMap<u64, u64>,
}

impl BufferPool {
    pub fn new(capacity_pages: usize) -> Self {
        Self {
            capacity: capacity_pages,
            tick: 0,
            entries: BTreeMap::new(),
            lru_order: BTreeMap::new(),
        }
    }

    fn next_tick(&mut self) -> u64 {
        self.tick += 1;
        self.tick
    }

    fn evict_one_if_full(&mut self, stats: &mut IoStats) {
        if self.capacity == 0 || self.entries.len() < self.capacity {
            return;
        }
        if let Some((&oldest_tick, &victim_pid)) = self.lru_order.iter().next() {
            self.lru_order.remove(&oldest_tick);
            if let Some(victim) = self.entries.remove(&victim_pid) {
                if victim.dirty {
                    stats.physical_pages_written += 1;
                }
            }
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
            let old_tick = entry.last_tick;
            self.lru_order.remove(&old_tick);
            self.tick += 1;
            let new_tick = self.tick;
            entry.last_tick = new_tick;
            self.lru_order.insert(new_tick, page_id);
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
        self.lru_order.insert(t, page_id);
        true
    }

    /// Mark a page dirty in the pool (or write immediately when `capacity == 0`).
    pub fn mark_dirty(&mut self, page_id: u64, stats: &mut IoStats) {
        if self.capacity == 0 {
            stats.physical_pages_written += 1;
            return;
        }
        if let Some(entry) = self.entries.get_mut(&page_id) {
            let old_tick = entry.last_tick;
            self.lru_order.remove(&old_tick);
            self.tick += 1;
            let new_tick = self.tick;
            entry.last_tick = new_tick;
            entry.dirty = true;
            self.lru_order.insert(new_tick, page_id);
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
        self.lru_order.insert(t, page_id);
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
        if let Some(entry) = self.entries.remove(&page_id) {
            self.lru_order.remove(&entry.last_tick);
        }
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
