//! Page-accurate 4,096-byte slotted-page B+Tree engine.
//!
//! Exact 24-byte on-disk header (no `parent_id` on disk; descent path kept in memory):
//! `page_id(4) + level(1) + flags(1) + slot_count(2) + free_start(2) + free_end(2)`
//! `+ dead_bytes(2) + right_sibling(4) + leftmost_child(4) + reserved(2) = 24 B`.

use crate::buffer_pool::BufferPool;
use crate::bytes;
use crate::model::{
    BTreePageInfo, EngineKind, EngineResult, IoStats, LabConfig, ReadBucket, StorageEvent,
    UnderflowPolicy, PAGE_SIZE,
};

/// Exact on-disk slotted page header size in bytes.
pub const PAGE_HEADER_BYTES: usize = 24;
/// Slot directory entry size (`u16` offset).
pub const SLOT_BYTES: usize = 2;
/// Leaf cell overhead (`key_len: u16` + `val_len: u16`).
pub const LEAF_CELL_OVERHEAD: usize = 4;
/// Internal separator cell overhead (`key_len: u16` + `right_child: u32`).
pub const INTERNAL_CELL_OVERHEAD: usize = 6;
/// Sentinel indicating no sibling or no child.
pub const NO_PAGE: u32 = u32::MAX;

#[derive(Debug, Clone)]
struct LeafEntry {
    key: Vec<u8>,
    value: Vec<u8>,
}

impl LeafEntry {
    fn cell_bytes(&self) -> usize {
        LEAF_CELL_OVERHEAD + self.key.len() + self.value.len()
    }
}

#[derive(Debug, Clone)]
struct InternalEntry {
    key: Vec<u8>,
    right_child: u32,
}

impl InternalEntry {
    fn cell_bytes(&self) -> usize {
        INTERNAL_CELL_OVERHEAD + self.key.len()
    }
}

#[derive(Debug, Clone)]
enum PageBody {
    Leaf(Vec<LeafEntry>),
    Internal {
        leftmost_child: u32,
        entries: Vec<InternalEntry>,
    },
}

#[derive(Debug, Clone)]
struct SlottedPage {
    page_id: u32,
    level: u8,
    right_sibling: u32,
    dead_bytes: usize,
    split_count: u32,
    read_heat: u32,
    write_heat: u32,
    body: PageBody,
}

impl SlottedPage {
    fn new_leaf(page_id: u32) -> Self {
        Self {
            page_id,
            level: 0,
            right_sibling: NO_PAGE,
            dead_bytes: 0,
            split_count: 0,
            read_heat: 0,
            write_heat: 0,
            body: PageBody::Leaf(Vec::new()),
        }
    }

    fn new_internal(page_id: u32, level: u8, leftmost_child: u32) -> Self {
        Self {
            page_id,
            level,
            right_sibling: NO_PAGE,
            dead_bytes: 0,
            split_count: 0,
            read_heat: 0,
            write_heat: 0,
            body: PageBody::Internal {
                leftmost_child,
                entries: Vec::new(),
            },
        }
    }

    fn slot_count(&self) -> usize {
        match &self.body {
            PageBody::Leaf(v) => v.len(),
            PageBody::Internal { entries, .. } => entries.len(),
        }
    }

    fn live_bytes(&self) -> usize {
        let cells: usize = match &self.body {
            PageBody::Leaf(v) => v.iter().map(LeafEntry::cell_bytes).sum(),
            PageBody::Internal { entries, .. } => {
                entries.iter().map(InternalEntry::cell_bytes).sum()
            }
        };
        PAGE_HEADER_BYTES + self.slot_count() * SLOT_BYTES + cells
    }

    fn payload_bytes(&self) -> usize {
        self.live_bytes().saturating_sub(PAGE_HEADER_BYTES)
    }

    fn compact_in_page(&mut self) {
        self.dead_bytes = 0;
    }

    fn min_max_keys(&self) -> (String, String) {
        match &self.body {
            PageBody::Leaf(v) => {
                if v.is_empty() {
                    (String::new(), String::new())
                } else {
                    (
                        String::from_utf8_lossy(&v[0].key).into_owned(),
                        String::from_utf8_lossy(&v[v.len() - 1].key).into_owned(),
                    )
                }
            }
            PageBody::Internal { entries, .. } => {
                if entries.is_empty() {
                    (String::new(), String::new())
                } else {
                    (
                        String::from_utf8_lossy(&entries[0].key).into_owned(),
                        String::from_utf8_lossy(&entries[entries.len() - 1].key).into_owned(),
                    )
                }
            }
        }
    }

    fn to_info(&self) -> BTreePageInfo {
        let live = self.live_bytes().min(PAGE_SIZE);
        let dead = self.dead_bytes.min(PAGE_SIZE.saturating_sub(live));
        let free = PAGE_SIZE.saturating_sub(live + dead);
        let (min_key, max_key) = self.min_max_keys();
        BTreePageInfo {
            page_id: self.page_id,
            level: self.level,
            slot_count: self.slot_count() as u16,
            live_bytes: live as u16,
            dead_bytes: dead as u16,
            free_bytes: free as u16,
            split_count: self.split_count,
            read_heat: self.read_heat,
            write_heat: self.write_heat,
            min_key,
            max_key,
        }
    }
}

/// Page directory indexed directly by the sequentially allocated page id.
///
/// Mirrors the subset of the `BTreeMap<u32, SlottedPage>` API the engine uses; iteration is
/// in ascending page-id order, exactly like the ordered map.
#[derive(Debug, Clone, Default)]
struct PageTable {
    slots: Vec<Option<SlottedPage>>,
}

impl PageTable {
    fn get(&self, id: &u32) -> Option<&SlottedPage> {
        self.slots.get(*id as usize).and_then(Option::as_ref)
    }

    fn get_mut(&mut self, id: &u32) -> Option<&mut SlottedPage> {
        self.slots.get_mut(*id as usize).and_then(Option::as_mut)
    }

    fn insert(&mut self, id: u32, page: SlottedPage) -> Option<SlottedPage> {
        let idx = id as usize;
        if idx >= self.slots.len() {
            self.slots.resize_with(idx + 1, || None);
        }
        self.slots[idx].replace(page)
    }

    fn remove(&mut self, id: &u32) -> Option<SlottedPage> {
        self.slots.get_mut(*id as usize).and_then(Option::take)
    }

    fn values(&self) -> impl Iterator<Item = &SlottedPage> {
        self.slots.iter().flatten()
    }
}

impl core::ops::Index<&u32> for PageTable {
    type Output = SlottedPage;

    fn index(&self, id: &u32) -> &SlottedPage {
        self.get(id).expect("page must exist")
    }
}

/// Real 4,096-byte slotted-page B+Tree engine with bounded LRU buffer pool.
#[derive(Debug, Clone)]
pub struct SlottedBTreeEngine {
    root_id: u32,
    next_page_id: u32,
    pages: PageTable,
    pool: BufferPool,
    stats: IoStats,
    fill_limit: usize,
    right_edge_split_opt: bool,
    underflow_policy: UnderflowPolicy,
    checkpoint_interval: u64,
    writes_since_checkpoint: u64,
    wal_enabled: bool,
    record_events: bool,
    events: Vec<StorageEvent>,
}

impl SlottedBTreeEngine {
    pub fn new(cfg: &LabConfig, record_events: bool) -> Self {
        let mut pages = PageTable::default();
        pages.insert(0, SlottedPage::new_leaf(0));
        let fill_limit =
            ((PAGE_SIZE * (cfg.fill_factor as usize)) / 100).clamp(PAGE_SIZE / 2, PAGE_SIZE);
        let mut pool = BufferPool::new(cfg.buffer_pool_pages as usize);
        let mut stats = IoStats::default();
        pool.mark_dirty(0, &mut stats);
        let mut engine = Self {
            root_id: 0,
            next_page_id: 1,
            pages,
            pool,
            stats,
            fill_limit,
            right_edge_split_opt: cfg.right_edge_split_opt,
            underflow_policy: cfg.underflow_policy,
            checkpoint_interval: cfg.checkpoint_interval as u64,
            writes_since_checkpoint: 0,
            wal_enabled: cfg.wal_enabled,
            record_events,
            events: Vec::new(),
        };
        engine.refresh_space_accounting();
        engine
    }

    fn alloc_page_id(&mut self) -> u32 {
        let id = self.next_page_id;
        self.next_page_id += 1;
        id
    }

    fn touch_read(&mut self, page_id: u32, bucket: ReadBucket) {
        self.pool.read_page(page_id as u64, bucket, &mut self.stats);
        if let Some(p) = self.pages.get_mut(&page_id) {
            p.read_heat = p.read_heat.saturating_add(1);
        }
    }

    fn touch_dirty(&mut self, page_id: u32) {
        self.pool.mark_dirty(page_id as u64, &mut self.stats);
        if let Some(p) = self.pages.get_mut(&page_id) {
            p.write_heat = p.write_heat.saturating_add(1);
        }
    }

    fn record_wal(&mut self, payload_bytes: usize) {
        // Sequential redo record: 16-byte header + key/value payload.
        self.stats.wal_bytes_written += (16 + payload_bytes) as u64;
        self.stats.wal_pages_written = self.stats.wal_bytes_written.div_ceil(PAGE_SIZE as u64);
    }

    fn maybe_checkpoint(&mut self) {
        self.writes_since_checkpoint += 1;
        if self.writes_since_checkpoint >= self.checkpoint_interval {
            self.writes_since_checkpoint = 0;
            self.pool.flush_dirty(&mut self.stats);
        }
    }

    /// Descend root -> leaf, tracking the in-memory ancestor stack `(page_id, child_slot_index)`.
    fn descend(&mut self, key: &[u8], bucket: ReadBucket) -> Vec<u32> {
        let mut stack = Vec::with_capacity(6);
        let mut curr = self.root_id;
        loop {
            self.touch_read(curr, bucket);
            stack.push(curr);
            let next_child = match &self.pages[&curr].body {
                PageBody::Leaf(_) => return stack,
                PageBody::Internal {
                    leftmost_child,
                    entries,
                } => {
                    let pos = entries.partition_point(|e| bytes::cmp(&e.key, key).is_le());
                    if pos == 0 {
                        *leftmost_child
                    } else {
                        entries[pos - 1].right_child
                    }
                }
            };
            curr = next_child;
        }
    }

    /// Descend root -> leaf like [`Self::descend`] without materialising the ancestor stack.
    fn descend_leaf(&mut self, key: &[u8], bucket: ReadBucket) -> u32 {
        let mut curr = self.root_id;
        loop {
            self.touch_read(curr, bucket);
            match &self.pages[&curr].body {
                PageBody::Leaf(_) => return curr,
                PageBody::Internal {
                    leftmost_child,
                    entries,
                } => {
                    let pos = entries.partition_point(|e| bytes::cmp(&e.key, key).is_le());
                    curr = if pos == 0 {
                        *leftmost_child
                    } else {
                        entries[pos - 1].right_child
                    };
                }
            }
        }
    }

    pub fn put(&mut self, op_idx: u32, key: &[u8], value: &[u8]) {
        self.stats.put_ops += 1;
        self.stats.logical_bytes_written += (key.len() + value.len()) as u64;
        self.record_wal(key.len() + value.len());

        let mut stack = self.descend(key, ReadBucket::WritePath);
        let leaf_id = stack.pop().unwrap_or(self.root_id);

        let (is_update, new_insert_idx, should_split, is_rightmost_append) = {
            let leaf = self.pages.get_mut(&leaf_id).expect("leaf page must exist");
            let (is_upd, idx, right_edge, count) = {
                let is_rightmost_leaf = leaf.right_sibling == NO_PAGE;
                let PageBody::Leaf(ref mut entries) = leaf.body else {
                    unreachable!("descend always lands on leaf");
                };
                match entries.binary_search_by(|e| bytes::cmp(&e.key, key)) {
                    Ok(idx) => {
                        let old_bytes = entries[idx].cell_bytes();
                        let new_bytes = LEAF_CELL_OVERHEAD + key.len() + value.len();
                        if new_bytes <= old_bytes {
                            leaf.dead_bytes += old_bytes - new_bytes;
                        } else {
                            leaf.dead_bytes += old_bytes;
                        }
                        entries[idx].value.clear();
                        entries[idx].value.extend_from_slice(value);
                        (true, idx, false, entries.len())
                    }
                    Err(idx) => {
                        let right_edge = is_rightmost_leaf && idx == entries.len();
                        entries.insert(
                            idx,
                            LeafEntry {
                                key: key.to_vec(),
                                value: value.to_vec(),
                            },
                        );
                        (false, idx, right_edge, entries.len())
                    }
                }
            };
            let live = leaf.live_bytes();
            if live + leaf.dead_bytes > PAGE_SIZE {
                leaf.compact_in_page();
            }
            // Apply fill_factor ONLY on new-key inserts; updates split only on physical overflow.
            let should_split = if is_upd {
                live > PAGE_SIZE && count >= 2
            } else {
                (live > self.fill_limit || live > PAGE_SIZE) && count >= 2
            };
            (is_upd, idx, should_split, right_edge)
        };
        let _ = (is_update, new_insert_idx);
        self.touch_dirty(leaf_id);

        if should_split {
            self.split_leaf_and_propagate(op_idx, leaf_id, is_rightmost_append, &mut stack);
        }

        self.maybe_checkpoint();
    }

    fn split_leaf_and_propagate(
        &mut self,
        op_idx: u32,
        leaf_id: u32,
        is_rightmost_append: bool,
        ancestors: &mut Vec<u32>,
    ) {
        let right_id = self.alloc_page_id();
        let (sep_key, keys_in, keys_right) = {
            let left = self.pages.get_mut(&leaf_id).expect("leaf exists");
            let PageBody::Leaf(ref mut entries) = left.body else {
                unreachable!();
            };
            let len = entries.len();
            let split_idx = if self.right_edge_split_opt && is_rightmost_append && len >= 3 {
                ((len * 9) / 10).clamp(1, len - 1)
            } else {
                // Byte-balanced 50/50 split.
                let total_bytes: usize = entries.iter().map(LeafEntry::cell_bytes).sum();
                let half = total_bytes / 2;
                let mut acc = 0usize;
                let mut cut = len / 2;
                for (i, e) in entries.iter().enumerate() {
                    acc += e.cell_bytes();
                    if acc >= half {
                        cut = (i + 1).clamp(1, len - 1);
                        break;
                    }
                }
                cut.clamp(1, len - 1)
            };

            let right_entries = entries.split_off(split_idx);
            let sep_key = right_entries[0].key.clone();
            let old_right = left.right_sibling;
            left.right_sibling = right_id;
            left.compact_in_page();
            left.split_count = left.split_count.saturating_add(1);

            let right_len = right_entries.len();
            let mut right_page = SlottedPage::new_leaf(right_id);
            right_page.right_sibling = old_right;
            right_page.body = PageBody::Leaf(right_entries);
            self.pages.insert(right_id, right_page);
            (sep_key, len as u32, right_len as u32)
        };

        self.stats.splits += 1;
        let written_before = self.stats.physical_pages_written;
        self.touch_dirty(leaf_id);
        self.touch_dirty(right_id);
        let written_now = (self.stats.physical_pages_written - written_before) as u32;

        if self.record_events && self.events.len() < 512 {
            self.events.push(StorageEvent {
                op_idx,
                engine: EngineKind::SlottedBtree,
                kind: "leaf_split".to_string(),
                src_level: 0,
                dst_level: 0,
                inputs: 1,
                outputs: 2,
                pages_read: 0,
                pages_written: written_now,
                pages_dirtied: 2,
                keys_in,
                keys_out: keys_in,
                tombstones_dropped: 0,
                detail: format!(
                    "Leaf p{} -> p{} + p{} ({} / {} slots, sep {})",
                    leaf_id,
                    leaf_id,
                    right_id,
                    keys_in.saturating_sub(keys_right),
                    keys_right,
                    String::from_utf8_lossy(&sep_key)
                ),
            });
        }

        self.insert_into_parent(op_idx, leaf_id, sep_key, right_id, ancestors);
    }

    fn insert_into_parent(
        &mut self,
        op_idx: u32,
        left_child_id: u32,
        mut sep_key: Vec<u8>,
        mut right_child_id: u32,
        ancestors: &mut Vec<u32>,
    ) {
        let mut left_id = left_child_id;
        loop {
            let Some(parent_id) = ancestors.pop() else {
                // Root split: allocate new root at level + 1.
                let new_level = self.pages[&left_id].level.saturating_add(1);
                let new_root_id = self.alloc_page_id();
                let mut root = SlottedPage::new_internal(new_root_id, new_level, left_id);
                if let PageBody::Internal {
                    ref mut entries, ..
                } = root.body
                {
                    entries.push(InternalEntry {
                        key: sep_key,
                        right_child: right_child_id,
                    });
                }
                self.pages.insert(new_root_id, root);
                self.root_id = new_root_id;
                self.touch_dirty(new_root_id);
                return;
            };

            let should_split_internal = {
                let parent = self.pages.get_mut(&parent_id).expect("parent exists");
                let count = {
                    let PageBody::Internal {
                        ref mut entries, ..
                    } = parent.body
                    else {
                        unreachable!("ancestor must be internal");
                    };
                    let pos = entries.partition_point(|e| bytes::cmp(&e.key, &sep_key).is_lt());
                    entries.insert(
                        pos,
                        InternalEntry {
                            key: sep_key.clone(),
                            right_child: right_child_id,
                        },
                    );
                    entries.len()
                };
                let live = parent.live_bytes();
                if live + parent.dead_bytes > PAGE_SIZE {
                    parent.compact_in_page();
                }
                (live > self.fill_limit || live > PAGE_SIZE) && count >= 2
            };
            self.touch_dirty(parent_id);

            if !should_split_internal {
                return;
            }

            // Internal push-up split.
            let new_right_id = self.alloc_page_id();
            let (promoted_key, level, old_len) = {
                let parent = self.pages.get_mut(&parent_id).expect("parent exists");
                let level = parent.level;
                let PageBody::Internal {
                    ref mut entries, ..
                } = parent.body
                else {
                    unreachable!();
                };
                let len = entries.len();
                let mid = (len / 2).clamp(1, len - 1);
                let mut right_entries = entries.split_off(mid);
                let promoted = right_entries.remove(0);
                let old_right_sib = parent.right_sibling;
                parent.right_sibling = new_right_id;
                parent.compact_in_page();
                parent.split_count = parent.split_count.saturating_add(1);

                let mut right_internal =
                    SlottedPage::new_internal(new_right_id, level, promoted.right_child);
                right_internal.right_sibling = old_right_sib;
                if let PageBody::Internal {
                    entries: ref mut re,
                    ..
                } = right_internal.body
                {
                    *re = right_entries;
                }
                self.pages.insert(new_right_id, right_internal);
                (promoted.key, level, len as u32)
            };

            self.stats.splits += 1;
            let written_before = self.stats.physical_pages_written;
            self.touch_dirty(parent_id);
            self.touch_dirty(new_right_id);
            let written_now = (self.stats.physical_pages_written - written_before) as u32;

            if self.record_events && self.events.len() < 512 {
                self.events.push(StorageEvent {
                    op_idx,
                    engine: EngineKind::SlottedBtree,
                    kind: "internal_split".to_string(),
                    src_level: level,
                    dst_level: level,
                    inputs: 1,
                    outputs: 2,
                    pages_read: 0,
                    pages_written: written_now,
                    pages_dirtied: 2,
                    keys_in: old_len,
                    keys_out: old_len.saturating_sub(1),
                    tombstones_dropped: 0,
                    detail: format!(
                        "Internal L{} p{} -> p{} + p{} (push-up {})",
                        level,
                        parent_id,
                        parent_id,
                        new_right_id,
                        String::from_utf8_lossy(&promoted_key)
                    ),
                });
            }

            left_id = parent_id;
            sep_key = promoted_key;
            right_child_id = new_right_id;
        }
    }

    /// Foreground point lookup returning a borrowed value.
    pub fn get_ref(&mut self, key: &[u8]) -> Option<&[u8]> {
        self.stats.get_ops += 1;
        let leaf_id = self.descend_leaf(key, ReadBucket::Point);
        let PageBody::Leaf(ref entries) = self.pages[&leaf_id].body else {
            unreachable!();
        };
        entries
            .binary_search_by(|e| bytes::cmp(&e.key, key))
            .ok()
            .map(|idx| entries[idx].value.as_slice())
    }

    pub fn get(&mut self, key: &[u8]) -> Option<Vec<u8>> {
        self.get_ref(key).map(<[u8]>::to_vec)
    }

    pub fn delete(&mut self, op_idx: u32, key: &[u8]) {
        self.stats.delete_ops += 1;
        self.stats.logical_bytes_written += key.len() as u64;
        self.record_wal(key.len());

        let mut stack = self.descend(key, ReadBucket::WritePath);
        let leaf_id = stack.pop().unwrap_or(self.root_id);

        let (removed, live_after) = {
            let leaf = self.pages.get_mut(&leaf_id).expect("leaf exists");
            let PageBody::Leaf(ref mut entries) = leaf.body else {
                unreachable!();
            };
            if let Ok(idx) = entries.binary_search_by(|e| bytes::cmp(&e.key, key)) {
                let removed_entry = entries.remove(idx);
                leaf.dead_bytes += removed_entry.cell_bytes() + SLOT_BYTES;
                (true, leaf.live_bytes())
            } else {
                (false, leaf.live_bytes())
            }
        };

        if removed {
            self.touch_dirty(leaf_id);
            if self.underflow_policy == UnderflowPolicy::EagerMerge && live_after < PAGE_SIZE / 4 {
                if let Some(&parent_id) = stack.last() {
                    self.try_eager_merge_leaf(op_idx, leaf_id, parent_id);
                }
            }
        }

        self.maybe_checkpoint();
    }

    fn try_eager_merge_leaf(&mut self, op_idx: u32, leaf_id: u32, parent_id: u32) {
        let right_pair = {
            let PageBody::Internal {
                leftmost_child,
                ref entries,
            } = self.pages[&parent_id].body
            else {
                return;
            };
            let child_idx = if leftmost_child == leaf_id {
                Some(0usize)
            } else {
                entries
                    .iter()
                    .position(|e| e.right_child == leaf_id)
                    .map(|i| i + 1)
            };
            match child_idx {
                Some(ci) if ci < entries.len() => Some((ci, entries[ci].right_child)),
                _ => None,
            }
        };
        let Some((sep_idx, right_id)) = right_pair else {
            return;
        };
        let read_before = self.stats.write_path_pages_read;
        self.touch_read(right_id, ReadBucket::WritePath);
        let read_now = (self.stats.write_path_pages_read - read_before) as u32;
        let combined = self.pages[&leaf_id].live_bytes() + self.pages[&right_id].payload_bytes();
        if combined > self.fill_limit {
            return;
        }
        let Some(right_page) = self.pages.remove(&right_id) else {
            return;
        };
        let PageBody::Leaf(right_entries) = right_page.body else {
            self.pages.insert(right_id, right_page);
            return;
        };
        let moved_keys = right_entries.len() as u32;
        if let Some(left) = self.pages.get_mut(&leaf_id) {
            if let PageBody::Leaf(ref mut le) = left.body {
                le.extend(right_entries);
            }
            left.right_sibling = right_page.right_sibling;
            left.compact_in_page();
        }
        let collapse_root = {
            let parent = self.pages.get_mut(&parent_id).expect("parent exists");
            let PageBody::Internal {
                leftmost_child,
                ref mut entries,
            } = parent.body
            else {
                return;
            };
            entries.remove(sep_idx);
            if parent_id == self.root_id && entries.is_empty() {
                Some(leftmost_child)
            } else {
                None
            }
        };
        self.pool.invalidate(right_id as u64);
        let written_before = self.stats.physical_pages_written;
        self.touch_dirty(leaf_id);
        self.touch_dirty(parent_id);
        let written_now = (self.stats.physical_pages_written - written_before) as u32;
        self.stats.merges += 1;

        if let Some(new_root) = collapse_root {
            self.pages.remove(&parent_id);
            self.pool.invalidate(parent_id as u64);
            self.root_id = new_root;
        }

        if self.record_events && self.events.len() < 512 {
            self.events.push(StorageEvent {
                op_idx,
                engine: EngineKind::SlottedBtree,
                kind: "leaf_merge".to_string(),
                src_level: 0,
                dst_level: 0,
                inputs: 2,
                outputs: 1,
                pages_read: read_now,
                pages_written: written_now,
                pages_dirtied: 2,
                keys_in: moved_keys,
                keys_out: moved_keys,
                tombstones_dropped: 0,
                detail: format!(
                    "Merged leaf p{} <- p{} ({} keys)",
                    leaf_id, right_id, moved_keys
                ),
            });
        }
    }

    pub fn scan(&mut self, start_key: &[u8], limit: usize) -> Vec<(Vec<u8>, Vec<u8>)> {
        let mut out = Vec::with_capacity(limit.min(256));
        self.scan_visit(start_key, limit, |k, v| out.push((k.to_vec(), v.to_vec())));
        out
    }

    /// `SCAN(start_key, limit)` that hands each emitted pair to `visit` (in key order) instead
    /// of copying it; returns the number of pairs emitted. Charges exactly the same page reads
    /// and counters as [`Self::scan`].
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
        let mut curr_id = self.descend_leaf(start_key, ReadBucket::Scan);
        let mut emitted = 0usize;
        let mut first = true;

        while curr_id != NO_PAGE && emitted < limit {
            if !first {
                self.touch_read(curr_id, ReadBucket::Scan);
            }
            first = false;
            let page = &self.pages[&curr_id];
            let PageBody::Leaf(ref entries) = page.body else {
                break;
            };
            let start_idx = if emitted == 0 {
                entries.partition_point(|e| bytes::cmp(&e.key, start_key).is_lt())
            } else {
                0
            };
            for e in &entries[start_idx..] {
                visit(&e.key, &e.value);
                emitted += 1;
                if emitted >= limit {
                    break;
                }
            }
            curr_id = page.right_sibling;
        }
        emitted
    }

    /// Full ordered key-value dump for end-of-trace oracle verification (does not charge stats).
    pub fn dump_all_live(&self) -> Vec<(Vec<u8>, Vec<u8>)> {
        self.dump_all_live_refs()
            .into_iter()
            .map(|(k, v)| (k.to_vec(), v.to_vec()))
            .collect()
    }

    /// Borrowed variant of [`Self::dump_all_live`] (no key/value copies).
    pub fn dump_all_live_refs(&self) -> Vec<(&[u8], &[u8])> {
        // Walk down leftmost branch to leftmost leaf, then follow right_sibling.
        let mut curr = self.root_id;
        loop {
            match &self.pages[&curr].body {
                PageBody::Leaf(_) => break,
                PageBody::Internal { leftmost_child, .. } => curr = *leftmost_child,
            }
        }
        let mut out = Vec::new();
        while curr != NO_PAGE {
            let page = &self.pages[&curr];
            if let PageBody::Leaf(ref entries) = page.body {
                for e in entries {
                    out.push((e.key.as_slice(), e.value.as_slice()));
                }
            }
            curr = page.right_sibling;
        }
        out
    }

    /// Mandatory end-of-trace durability flush of all dirty pages.
    pub fn flush_all_dirty(&mut self) {
        self.pool.flush_dirty(&mut self.stats);
        self.refresh_space_accounting();
    }

    fn refresh_space_accounting(&mut self) {
        let mut stats = core::mem::take(&mut self.stats);
        self.apply_space_accounting(&mut stats);
        self.stats = stats;
    }

    /// Fill the space-related fields of `stats` from the current page set. These fields are
    /// pure functions of the pages, so they are derived when observed (`stats`, `snapshot`)
    /// instead of after every operation (which was O(entries) per PUT/DELETE).
    fn apply_space_accounting(&self, stats: &mut IoStats) {
        let mut leaf_pages = 0u64;
        let mut internal_pages = 0u64;
        let mut dead_bytes = 0u64;
        let mut live_logical = 0u64;
        let mut live_keys = 0u64;
        for p in self.pages.values() {
            dead_bytes += p.dead_bytes as u64;
            match &p.body {
                PageBody::Leaf(entries) => {
                    leaf_pages += 1;
                    live_keys += entries.len() as u64;
                    for e in entries {
                        live_logical += (e.key.len() + e.value.len()) as u64;
                    }
                }
                PageBody::Internal { .. } => {
                    internal_pages += 1;
                }
            }
        }
        stats.live_logical_bytes = live_logical;
        stats.live_key_count = live_keys;
        stats.data_bytes_total = leaf_pages * (PAGE_SIZE as u64);
        stats.index_bytes_total = internal_pages * (PAGE_SIZE as u64);
        stats.filter_bytes_total = 0;
        stats.disk_bytes_total = (leaf_pages + internal_pages) * (PAGE_SIZE as u64);
        stats.memtable_bytes = 0;
        stats.dead_or_obsolete_bytes = dead_bytes;
        stats.tombstone_bytes = 0;
    }

    /// Current statistics with space accounting derived from the live page set.
    pub fn stats(&self) -> IoStats {
        let mut stats = self.stats.clone();
        self.apply_space_accounting(&mut stats);
        stats
    }

    pub fn tree_height(&self) -> u8 {
        self.pages
            .get(&self.root_id)
            .map(|p| p.level.saturating_add(1))
            .unwrap_or(1)
    }

    pub fn level_pages(&self) -> Vec<u32> {
        let h = self.tree_height() as usize;
        let mut counts = vec![0u32; h.max(1)];
        for p in self.pages.values() {
            let idx = (p.level as usize).min(counts.len() - 1);
            counts[idx] += 1;
        }
        counts
    }

    pub fn take_events(&mut self) -> Vec<StorageEvent> {
        core::mem::take(&mut self.events)
    }

    pub fn snapshot(&self) -> EngineResult {
        let mut page_infos: Vec<BTreePageInfo> =
            self.pages.values().map(SlottedPage::to_info).collect();
        page_infos.sort_by_key(|p| (core::cmp::Reverse(p.level), p.page_id));
        let mut res = self.snapshot_metrics();
        res.btree_pages = page_infos;
        res
    }

    /// [`Self::snapshot`] without the per-page inspector list (`btree_pages` is empty).
    pub fn snapshot_metrics(&self) -> EngineResult {
        let stats = self.stats();
        EngineResult {
            engine: EngineKind::SlottedBtree,
            label: EngineKind::SlottedBtree.label().to_string(),
            waf: stats.waf(self.wal_enabled),
            waf_data: stats.waf_data(),
            waf_with_wal: stats.waf_with_wal(),
            raf: stats.raf(),
            point_raf: stats.point_raf(),
            scan_raf: stats.scan_raf(),
            saf: stats.saf(),
            filter_fpr: None,
            tree_height: self.tree_height(),
            btree_pages: Vec::new(),
            sstables: Vec::new(),
            level_pages: self.level_pages(),
            stats,
        }
    }
}
