use storage_core::list_presets;
use storage_core::model::{FilterKind, KeyDistribution, LabConfig, UnderflowPolicy};
use storage_core::rng::SplitMix64;
use storage_core::url_codec::{decode, encode, FIELD_KEYS, MAX_URL_BYTES};

fn same(a: &LabConfig, b: &LabConfig) -> bool {
    serde_json::to_string(a).expect("json") == serde_json::to_string(b).expect("json")
}

fn code(q: &str) -> String {
    decode(q).expect_err("must reject").code
}

#[test]
fn all_presets_round_trip_exactly_and_deterministically() {
    for p in list_presets() {
        let url = encode(&p.config).expect("encode");
        assert!(url.len() <= MAX_URL_BYTES);
        assert!(url.starts_with("v=1&p="));
        assert_eq!(encode(&p.config).expect("again"), url);
        let back = decode(&url).expect("decode");
        assert!(same(&back, &p.config), "{}", p.slug);
        assert_eq!(encode(&back).expect("re-encode"), url);
        // Leading '?' accepted.
        assert!(same(
            &decode(&format!("?{url}")).expect("decode ?"),
            &p.config
        ));
    }
}

#[test]
fn encoding_uses_fixed_key_order() {
    let url = encode(&LabConfig::default()).expect("encode");
    let keys: Vec<&str> = url
        .split('&')
        .map(|s| s.split('=').next().unwrap_or(""))
        .collect();
    assert_eq!(keys[0], "v");
    assert_eq!(&keys[1..], &FIELD_KEYS[..]);
}

fn random_valid_config(rng: &mut SplitMix64) -> LabConfig {
    let r = |rng: &mut SplitMix64, lo: u64, hi: u64| lo + rng.next_range(hi - lo + 1);
    let dists = [
        KeyDistribution::Uniform,
        KeyDistribution::Zipfian,
        KeyDistribution::Sequential,
        KeyDistribution::RollingQueue,
    ];
    let filters = [FilterKind::None, FilterKind::Bloom, FilterKind::Ribbon];
    let key_bytes = r(rng, 8, 64) as u16;
    let value_bytes = r(rng, 16, 1024) as u16;
    let ops = r(rng, 100, 2000) as u32;
    LabConfig {
        preset_slug: ["custom", "custom mix/é+&=", "random-write-heavy"]
            [rng.next_range(3) as usize]
            .to_string(),
        seed: rng.next_u64() & storage_core::model::MAX_SEED,
        ops,
        key_space: r(rng, 16, 65_536) as u32,
        key_bytes,
        value_bytes,
        distribution: dists[rng.next_range(4) as usize],
        zipf_theta: rng.next_f64() * 1.5,
        put_weight: rng.next_f64(),
        get_weight: rng.next_f64(),
        scan_weight: rng.next_f64() / 3.0,
        delete_weight: 0.1 + rng.next_f64(),
        missing_get_ratio: rng.next_f64(),
        scan_limit: r(rng, 1, 256) as u16,
        warmup_puts: r(rng, 0, ops as u64) as u32,
        fill_factor: r(rng, 50, 100) as u8,
        right_edge_split_opt: rng.next_range(2) == 1,
        underflow_policy: if rng.next_range(2) == 1 {
            UnderflowPolicy::EagerMerge
        } else {
            UnderflowPolicy::LazyRetention
        },
        buffer_pool_pages: r(rng, 0, 512) as u16,
        checkpoint_interval: r(rng, 16, 4096) as u16,
        memtable_pages: r(rng, 4, 64) as u16,
        l0_trigger: r(rng, 2, 16) as u8,
        l1_budget_pages: r(rng, 8, 256) as u16,
        target_sstable_pages: r(rng, 4, 64) as u16,
        size_ratio: r(rng, 2, 12) as u8,
        filter_kind: filters[rng.next_range(3) as usize],
        bits_per_key: r(rng, 0, 16) as u8,
        wal_enabled: rng.next_range(2) == 1,
    }
}

#[test]
fn randomized_valid_configs_round_trip_bit_exactly() {
    let mut rng = SplitMix64::new(0x5EED_0001);
    for i in 0..500 {
        let cfg = random_valid_config(&mut rng);
        cfg.validate().expect("generator yields valid configs");
        let url = encode(&cfg).expect("encode");
        assert!(url.len() <= MAX_URL_BYTES);
        let back = decode(&url).unwrap_or_else(|e| panic!("case {i}: {e} for {url}"));
        assert!(same(&back, &cfg), "case {i}: {url}");
        assert_eq!(back.zipf_theta.to_bits(), cfg.zipf_theta.to_bits());
        assert_eq!(back.put_weight.to_bits(), cfg.put_weight.to_bits());
    }
}

#[test]
fn missing_fields_take_defaults_but_still_validate() {
    let cfg = decode("v=1&n=500&wu=10").expect("partial");
    assert_eq!(cfg.ops, 500);
    assert_eq!(cfg.warmup_puts, 10);
    assert_eq!(cfg.key_bytes, LabConfig::default().key_bytes);
    assert_eq!(code("v=1&n=500&wu=600"), "INVALID_WARMUP");
}

#[test]
fn rejects_unknown_duplicate_and_structural_errors() {
    assert_eq!(code("v=1&zz=1"), "URL_UNKNOWN_KEY");
    assert_eq!(code("v=1&__proto__=1"), "URL_UNKNOWN_KEY");
    assert_eq!(code("v=1&n=500&n=600"), "URL_DUPLICATE_KEY");
    assert_eq!(code("v=1&v=1"), "URL_DUPLICATE_KEY");
    assert_eq!(code(""), "URL_VERSION");
    assert_eq!(code("?"), "URL_VERSION");
    assert_eq!(code("n=500"), "URL_VERSION");
    assert_eq!(code("v=2&n=500"), "URL_VERSION");
    assert_eq!(code("v=1&&n=500"), "URL_EMPTY_SEGMENT");
    assert_eq!(code("v=1&n=500&"), "URL_EMPTY_SEGMENT");
    assert_eq!(code("v=1&n"), "URL_MISSING_VALUE");
    assert_eq!(code("v=1&p=%G1"), "URL_BAD_ESCAPE");
    assert_eq!(code("v=1&p=%4"), "URL_BAD_ESCAPE");
    assert_eq!(code("v=1&p=%FF%FE"), "URL_BAD_UTF8");
    assert_eq!(code("v=1&d=x"), "URL_BAD_VALUE");
    assert_eq!(code("v=1&f=ribbon"), "URL_BAD_VALUE");
    assert_eq!(code("v=1&re=true"), "URL_BAD_VALUE");
}

#[test]
fn rejects_out_of_range_values_via_type_and_validate() {
    assert_eq!(code("v=1&n=12001"), "INVALID_OPS");
    assert_eq!(code("v=1&n=99"), "INVALID_OPS");
    assert_eq!(code("v=1&ff=101"), "INVALID_FILL_FACTOR");
    assert_eq!(code("v=1&ff=300"), "URL_BAD_VALUE"); // overflows u8
    assert_eq!(code("v=1&s=18446744073709551616"), "URL_BAD_VALUE");
    assert_eq!(code("v=1&n=-5"), "URL_BAD_VALUE");
    assert_eq!(code("v=1&n=+5"), "URL_BAD_VALUE");
    assert_eq!(code("v=1&n=1e3"), "URL_BAD_VALUE");
    assert_eq!(code("v=1&t=13"), "INVALID_SIZE_RATIO");
    assert_eq!(code("v=1&bk=17"), "INVALID_BPK");
    assert_eq!(code("v=1&ks=65537"), "INVALID_KEY_SPACE");
    assert_eq!(code("v=1&zt=1.6"), "INVALID_ZIPF");
    assert_eq!(code("v=1&pw=-0.5"), "INVALID_WEIGHT");
    assert_eq!(code("v=1&pw=0&gw=0&sw=0&dw=0"), "INVALID_WEIGHT_SUM");
    assert_eq!(code("v=1&n=12000&vb=1024"), "INVALID_TRACE_BUDGET");
    let long_slug = "a".repeat(65);
    assert_eq!(code(&format!("v=1&p={long_slug}")), "INVALID_SLUG");
}

#[test]
fn rejects_non_finite_and_malformed_floats() {
    for bad in [
        "inf", "-inf", "NaN", "nan", "infinity", "1e999", "-1e999", "", "0x10", "1.0.0", "1,5",
    ] {
        assert_eq!(code(&format!("v=1&zt={bad}")), "URL_BAD_FLOAT", "zt={bad}");
    }
    assert_eq!(code("v=1&mr=%6E%61%4E"), "URL_BAD_FLOAT"); // percent-encoded "naN"
}

#[test]
fn enforces_2048_byte_cap_on_decode_and_encode() {
    let base = encode(&LabConfig::default()).expect("encode");
    let pad = MAX_URL_BYTES - base.len();
    // Exactly at the cap is fine (leading zeros in the seed keep the value identical).
    let at_cap = base.replacen("&s=42", &format!("&s={}42", "0".repeat(pad)), 1);
    assert_eq!(at_cap.len(), MAX_URL_BYTES);
    assert!(decode(&at_cap).is_ok());
    let over = base.replacen("&s=42", &format!("&s={}42", "0".repeat(pad + 1)), 1);
    assert_eq!(over.len(), MAX_URL_BYTES + 1);
    assert_eq!(code(&over), "URL_TOO_LONG");
    assert_eq!(code(&"x".repeat(1 << 20)), "URL_TOO_LONG");

    // Subnormal floats print as long plain decimals; six of them overflow the cap on encode.
    let tiny = f64::from_bits(1);
    let cfg = LabConfig {
        zipf_theta: tiny,
        put_weight: tiny,
        get_weight: tiny,
        scan_weight: tiny,
        delete_weight: tiny,
        missing_get_ratio: tiny,
        ..LabConfig::default()
    };
    cfg.validate().expect("valid");
    assert_eq!(encode(&cfg).expect_err("too long").code, "URL_TOO_LONG");
}

#[test]
fn encode_rejects_invalid_configs() {
    let cfg = LabConfig {
        ops: 50,
        ..LabConfig::default()
    };
    assert_eq!(encode(&cfg).expect_err("invalid").code, "INVALID_OPS");
    let cfg = LabConfig {
        zipf_theta: f64::NAN,
        ..LabConfig::default()
    };
    assert_eq!(encode(&cfg).expect_err("invalid").code, "INVALID_ZIPF");
}
