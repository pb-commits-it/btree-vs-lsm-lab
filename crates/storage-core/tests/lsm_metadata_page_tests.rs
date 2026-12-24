//! LSM reads charge every index and filter page they consult, including SSTables whose index
//! or filter spans more than one 4 KiB page.

use storage_core::lsm::{CompactionStrategy, LsmEngine};
use storage_core::model::{FilterKind, LabConfig};
use storage_core::sstable::{InternalEntry, Sstable};

const KEY_BYTES: usize = 64;
const VALUE_BYTES: usize = 16;
/// Fits one 64-page MemTable (entry = 13 + 64 + 16 bytes): exactly one L0 SSTable.
const N_KEYS: u32 = 2_800;

fn key(i: u32) -> Vec<u8> {
    format!("k{i:063}").into_bytes()
}

fn big_meta_config(filter: FilterKind, buffer_pool_pages: u16) -> LabConfig {
    LabConfig {
        key_bytes: KEY_BYTES as u16,
        value_bytes: VALUE_BYTES as u16,
        memtable_pages: 64,
        l0_trigger: 16,
        buffer_pool_pages,
        filter_kind: filter,
        bits_per_key: 16,
        ..LabConfig::default()
    }
}

/// One engine holding a single L0 SSTable of `N_KEYS` keys and an empty MemTable.
fn one_table_engine(strategy: CompactionStrategy, cfg: &LabConfig) -> LsmEngine {
    let mut eng = LsmEngine::new(strategy, cfg, false);
    let value = vec![b'v'; VALUE_BYTES];
    for i in 0..N_KEYS {
        eng.put(i, &key(i), &value);
    }
    eng.flush_final(N_KEYS);
    eng
}

#[test]
fn sstable_with_large_metadata_spans_several_index_and_filter_pages() {
    let entries: Vec<InternalEntry> = (0..N_KEYS)
        .map(|i| InternalEntry {
            key: key(i),
            seq: u64::from(i) + 1,
            value: Some(vec![b'v'; VALUE_BYTES]),
        })
        .collect();
    for kind in [FilterKind::Bloom, FilterKind::Ribbon] {
        let (sst, fallback) = Sstable::build(1, 0, entries.clone(), kind, 16, 7);
        assert!(!fallback);
        assert!(sst.index_pages >= 2, "index pages {}", sst.index_pages);
        assert!(sst.filter_pages >= 2, "filter pages {}", sst.filter_pages);
        // Fence entries are packed in order, never straddle a page, and cover every index page.
        assert_eq!(sst.fence_index_page.len(), sst.fence_pointers.len());
        assert!(sst
            .fence_index_page
            .windows(2)
            .all(|w| w[1] == w[0] || w[1] == w[0] + 1));
        assert_eq!(
            sst.fence_index_page.last().copied(),
            Some(sst.index_pages - 1)
        );
        // A key in the last data block is found through the last index page.
        let (blk, _, ipage) = sst.find_block_for_key(&key(N_KEYS - 1));
        assert_eq!(blk, Some(sst.fence_pointers.len() - 1));
        assert_eq!(ipage, sst.index_pages - 1);
        let (blk0, _, ipage0) = sst.find_block_for_key(&key(0));
        assert_eq!((blk0, ipage0), (Some(0), 0));
        // Probes of present keys together touch every filter page; each page index is in range.
        let mut seen = vec![false; sst.filter_pages as usize];
        for i in 0..N_KEYS {
            let (hit, pages) = sst.filter.probe(&key(i));
            assert!(hit, "no false negatives");
            assert!(!pages.as_slice().is_empty());
            for &p in pages.as_slice() {
                seen[p as usize] = true;
            }
        }
        assert!(
            seen.iter().all(|&s| s),
            "{kind:?}: every filter page is read by some probe"
        );
    }
}

#[test]
fn point_lookups_through_a_large_cache_read_every_metadata_page_once() {
    // A cache larger than the table: GETs of every key read each distinct page exactly once,
    // so the physical point reads equal the table's data + index + filter pages.
    for kind in [FilterKind::Bloom, FilterKind::Ribbon] {
        for strategy in [CompactionStrategy::Leveled, CompactionStrategy::SizeTiered] {
            let cfg = big_meta_config(kind, 512);
            let mut eng = one_table_engine(strategy, &cfg);
            let snap = eng.snapshot();
            assert_eq!(snap.sstables.len(), 1);
            let t = &snap.sstables[0];
            assert!(t.index_pages >= 2 && t.filter_pages >= 2, "{t:?}");
            let before = eng.stats().point_pages_read;
            for i in 0..N_KEYS {
                assert!(eng.get(&key(i)).is_some());
            }
            let read = eng.stats().point_pages_read - before;
            assert_eq!(
                read,
                u64::from(t.data_pages + t.index_pages + t.filter_pages),
                "{kind:?} {strategy:?}: {t:?}"
            );
        }
    }
}

#[test]
fn point_lookups_without_a_cache_charge_extra_filter_pages() {
    // Zero cache: every GET pays its filter page(s), one index page and one data page.
    // A Bloom probe of a present key inspects all k = 11 bits, which land on more than one
    // page of a multi-page filter for most keys; charging only page 0 would give exactly 3.
    let cfg = big_meta_config(FilterKind::Bloom, 0);
    let mut eng = one_table_engine(CompactionStrategy::Leveled, &cfg);
    let before = eng.stats().point_pages_read;
    for i in 0..N_KEYS {
        assert!(eng.get(&key(i)).is_some());
    }
    let read = eng.stats().point_pages_read - before;
    let gets = u64::from(N_KEYS);
    assert!(
        read > 3 * gets + gets / 2,
        "read {read} pages for {gets} GETs"
    );
}

#[test]
fn full_scan_reads_every_index_page() {
    // Scanning the whole table in chunks through a large cache reads every data page and
    // every index page (each fence page as the iterator crosses into it) exactly once.
    let cfg = big_meta_config(FilterKind::Ribbon, 512);
    let mut eng = one_table_engine(CompactionStrategy::SizeTiered, &cfg);
    let t = eng.snapshot().sstables[0].clone();
    assert!(t.index_pages >= 2);
    let before = eng.stats().scan_pages_read;
    let mut next = 0u32;
    while next < N_KEYS {
        let got = eng.scan(&key(next), 256);
        assert!(!got.is_empty());
        next += got.len() as u32;
    }
    let read = eng.stats().scan_pages_read - before;
    assert_eq!(read, u64::from(t.data_pages + t.index_pages), "{t:?}");
}
