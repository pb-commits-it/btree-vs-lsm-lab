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

/// Even-numbered keys only, so every odd key falls in a gap between stored keys.
fn even_table_engine(cfg: &LabConfig) -> LsmEngine {
    let mut eng = LsmEngine::new(CompactionStrategy::Leveled, cfg, false);
    let value = vec![b'v'; VALUE_BYTES];
    for i in 0..N_KEYS {
        eng.put(i, &key(2 * i), &value);
    }
    eng.flush_final(N_KEYS);
    eng
}

/// The same table built directly, to locate its block and index-page boundaries.
fn even_table() -> Sstable {
    let entries: Vec<InternalEntry> = (0..N_KEYS)
        .map(|i| InternalEntry {
            key: key(2 * i),
            seq: u64::from(i) + 1,
            value: Some(vec![b'v'; VALUE_BYTES]),
        })
        .collect();
    Sstable::build(1, 0, entries, FilterKind::Ribbon, 16, 7).0
}

/// Pages a single one-row scan from `start` reads with no cache.
fn one_row_scan_pages(eng: &mut LsmEngine, start: &[u8]) -> (u64, Vec<Vec<u8>>) {
    let before = eng.stats().scan_pages_read;
    let got = eng.scan(start, 1);
    (
        eng.stats().scan_pages_read - before,
        got.into_iter().map(|(k, _)| k).collect(),
    )
}

#[test]
fn scan_starting_in_the_gap_after_an_index_page_reads_both_index_pages() {
    // Only the first key of each index page is resident. A scan whose start key lies after the
    // last block of index page p and before the first block of page p + 1 is directed to page
    // p, finds no block there that reaches the start key, and must read page p + 1 for the
    // answer: two index pages plus the answer's data block.
    let sst = even_table();
    assert!(sst.index_pages >= 2);
    let b = sst
        .fence_index_page
        .windows(2)
        .position(|w| w[0] != w[1])
        .expect("an index-page boundary");
    assert_eq!(sst.fence_index_page[b], 0);
    assert_eq!(sst.fence_index_page[b + 1], 1);
    let last_on_p0 = sst.fence_pointers[b].max_key.clone();
    let first_on_p1 = sst.fence_pointers[b + 1].min_key.clone();
    let gap_at_boundary = |k: &[u8]| -> Vec<u8> {
        // The odd key between two consecutive even keys.
        let s = std::str::from_utf8(&k[1..]).unwrap();
        key(s.parse::<u32>().unwrap() + 1)
    };
    let boundary_gap = gap_at_boundary(&last_on_p0);
    assert!(boundary_gap > last_on_p0 && boundary_gap < first_on_p1);
    // A gap between two blocks of the same index page (page 0, blocks 0 and 1).
    assert_eq!(sst.fence_index_page[1], 0);
    let inner_gap = gap_at_boundary(&sst.fence_pointers[0].max_key);

    let cfg = big_meta_config(FilterKind::Ribbon, 0);
    let mut eng = even_table_engine(&cfg);
    let t = eng.snapshot().sstables[0].clone();
    assert_eq!(
        (t.data_pages, t.index_pages),
        (sst.data_pages(), sst.index_pages)
    );

    // Gap at the index-page boundary: index pages 0 and 1, then block b + 1.
    let (read, keys) = one_row_scan_pages(&mut eng, &boundary_gap);
    assert_eq!(keys, vec![first_on_p1.clone()]);
    assert_eq!(read, 3, "two index pages + one data page");
    // Starting exactly at the first key of page 1: page 1 alone, then block b + 1.
    let (read, keys) = one_row_scan_pages(&mut eng, &first_on_p1);
    assert_eq!(keys, vec![first_on_p1]);
    assert_eq!(read, 2);
    // Starting in the last block of page 0 (its first key, so the one-row scan does not run
    // on into block b + 1): page 0 alone, then block b.
    let in_last_on_p0 = sst.fence_pointers[b].min_key.clone();
    assert!(in_last_on_p0 < last_on_p0);
    let (read, keys) = one_row_scan_pages(&mut eng, &in_last_on_p0);
    assert_eq!(keys, vec![in_last_on_p0]);
    assert_eq!(read, 2);
    // Gap between two blocks on the same index page: that page alone, then block 1.
    let (read, keys) = one_row_scan_pages(&mut eng, &inner_gap);
    assert_eq!(keys, vec![sst.fence_pointers[1].min_key.clone()]);
    assert_eq!(read, 2);
    // Before every key: page 0 and block 0. After every key: the resident table bounds rule
    // the table out, so nothing is read.
    let (read, _) = one_row_scan_pages(&mut eng, b"a");
    assert_eq!(read, 2);
    let (read, keys) = one_row_scan_pages(&mut eng, b"z");
    assert!(keys.is_empty());
    assert_eq!(read, 0);
    // Direct lookups report the same pages.
    assert_eq!(sst.find_first_block_ge(&boundary_gap).2, 0);
    assert_eq!(sst.find_first_block_ge(&boundary_gap).3, Some(1));
    assert_eq!(sst.find_first_block_ge(&inner_gap).3, None);
    let (none, _, last_page, next) = sst.find_first_block_ge(b"z");
    assert_eq!((none, last_page, next), (None, sst.index_pages - 1, None));
}
