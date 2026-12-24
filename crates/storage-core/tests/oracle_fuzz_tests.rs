use storage_core::model::{FilterKind, KeyDistribution, LabConfig, UnderflowPolicy};
use storage_core::rng::SplitMix64;
use storage_core::run_three_engines;

#[test]
fn claim_c1_hundred_seed_fuzz_over_200k_ops_zero_mismatches() {
    let mut total_ops = 0u64;
    let mut total_checks = 0u64;

    for seed in 1u64..=100u64 {
        let mut rng = SplitMix64::new(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let dist = match seed % 4 {
            0 => KeyDistribution::Uniform,
            1 => KeyDistribution::Zipfian,
            2 => KeyDistribution::Sequential,
            _ => KeyDistribution::RollingQueue,
        };
        let filter_kind = match seed % 3 {
            0 => FilterKind::None,
            1 => FilterKind::Bloom,
            _ => FilterKind::Ribbon,
        };
        let underflow_policy = if seed % 2 == 0 {
            UnderflowPolicy::LazyRetention
        } else {
            UnderflowPolicy::EagerMerge
        };

        let cfg = LabConfig {
            preset_slug: format!("fuzz-{seed}"),
            seed,
            ops: 2050,
            key_space: (128 + rng.next_range(1024)) as u32,
            key_bytes: (12 + rng.next_range(13)) as u16,
            value_bytes: (48 + rng.next_range(240)) as u16,
            distribution: dist,
            zipf_theta: 0.7 + (rng.next_f64() * 0.5),
            put_weight: 0.35 + rng.next_f64() * 0.25,
            get_weight: 0.20 + rng.next_f64() * 0.20,
            scan_weight: 0.15 + rng.next_f64() * 0.15,
            delete_weight: 0.20 + rng.next_f64() * 0.25,
            missing_get_ratio: rng.next_f64() * 0.5,
            scan_limit: (8 + rng.next_range(32)) as u16,
            warmup_puts: (100 + rng.next_range(400)) as u32,
            fill_factor: (60 + rng.next_range(41)) as u8,
            right_edge_split_opt: seed % 3 != 0,
            underflow_policy,
            buffer_pool_pages: match seed % 4 {
                0 => 0,
                1 => 8,
                2 => 24,
                _ => 64,
            },
            checkpoint_interval: (64 + rng.next_range(256)) as u16,
            memtable_pages: (4 + rng.next_range(8)) as u16,
            l0_trigger: (2 + rng.next_range(3)) as u8,
            l1_budget_pages: (12 + rng.next_range(24)) as u16,
            target_sstable_pages: (4 + rng.next_range(8)) as u16,
            size_ratio: (2 + rng.next_range(4)) as u8,
            filter_kind,
            bits_per_key: if filter_kind == FilterKind::None {
                0
            } else {
                (6 + rng.next_range(7)) as u8
            },
            wal_enabled: seed % 2 == 0,
        };

        let res = run_three_engines(&cfg).expect("fuzz config must run cleanly");
        assert_eq!(
            res.oracle_mismatches, 0,
            "fuzz seed {seed} (dist={dist:?}, filter={filter_kind:?}, underflow={underflow_policy:?}) had {} mismatches: {:?}",
            res.oracle_mismatches, res.oracle_first_mismatch
        );
        assert_eq!(
            res.leveled.stats.ribbon_fallbacks, 0,
            "seed {seed} leveled ribbon fallback"
        );
        assert_eq!(
            res.tiered.stats.ribbon_fallbacks, 0,
            "seed {seed} tiered ribbon fallback"
        );
        total_ops += res.ops_executed as u64;
        total_checks += res.oracle_checks as u64;
    }
    println!("C1 fuzz: 100 seeds x 3 engines, {total_ops} ops, {total_checks} oracle checks, 0 mismatches");

    assert!(
        total_ops >= 200_000,
        "expected >= 200,000 fuzz ops, ran {total_ops}"
    );
    assert!(
        total_checks >= 50_000,
        "expected >= 50,000 oracle checks, ran {total_checks}"
    );
}
