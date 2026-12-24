use storage_core::sha256::sha256_hex;
use storage_core::{
    canonical_run_digest, list_presets, preset_by_slug, run_three_engines,
    run_three_engines_canonical,
};

/// Canonical run digests pinned for all 6 presets. The same values must be printed by the
/// native `lab_hash` binary and produced by the wasm32 module (`tools/test_wasm_headless.mjs`).
const GOLDEN: [(&str, &str); 6] = [
    (
        "random-write-heavy",
        "f4d32c9cedbb73a51ae3e340daef4f142bb24a9740bca755c359487578919730",
    ),
    (
        "zipfian-point-reads",
        "278865d82166fc2d53bb3f2172e5b34dbfe13edb782a70e6424d9f467eba2906",
    ),
    (
        "negative-lookup-storm",
        "c043ca88f8c2d3e0552ea423c1ab8ceec811a1edb1a1a5813d873a4dc77acaf7",
    ),
    (
        "range-scan-analytics",
        "a91bd033135d0d3d2c5e5f7fc533fc5036dfc0e8510e8fdec68fe733611c12fb",
    ),
    (
        "tombstone-delete-churn",
        "f7a3864b5914b78c522a687ad1328bded0a260015e5415656f6257d12cf0ca74",
    ),
    (
        "sequential-bulk-ingest",
        "886ef731c17d55ae64ba10aa7bb91bad868a3a2f306dbe5bb6a8e5809e6517d7",
    ),
];

fn is_lower_hex_64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[test]
fn all_six_presets_match_pinned_canonical_digests() {
    let presets = list_presets();
    assert_eq!(presets.len(), GOLDEN.len());
    for (p, (slug, digest)) in presets.iter().zip(GOLDEN) {
        assert_eq!(p.slug, slug);
        let res = run_three_engines(&p.config).expect("preset runs");
        assert!(is_lower_hex_64(&res.digest_sha256), "{slug}");
        assert_eq!(res.digest_sha256, digest, "digest drift for {slug}");
    }
}

#[test]
fn digest_is_sha256_of_domain_plus_canonical_json_with_empty_digest_field() {
    let cfg = preset_by_slug("zipfian-point-reads").expect("preset");
    let res = run_three_engines(&cfg).expect("run");
    let mut blank = res.clone();
    blank.digest_sha256.clear();
    let mut body = storage_core::sim::RUN_DIGEST_DOMAIN.to_vec();
    body.extend_from_slice(&serde_json::to_vec(&blank).expect("json"));
    assert_eq!(sha256_hex(&body), res.digest_sha256);
    // Recomputing from the sealed result ignores the stored digest field.
    assert_eq!(
        canonical_run_digest(&res).expect("digest"),
        res.digest_sha256
    );
}

#[test]
fn canonical_json_has_fixed_key_order_and_round_trips_floats() {
    let cfg = preset_by_slug("range-scan-analytics").expect("preset");
    let res = run_three_engines(&cfg).expect("run");
    let v = serde_json::to_value(&res).expect("value");
    // Every JSON object must come from a struct: its key set is fixed by the schema, so the
    // same struct type always yields the same key sequence. Spot-check the scrub frames,
    // which are the most numerous objects.
    let frames = v["frames"].as_array().expect("frames");
    let first_keys: Vec<&String> = frames[0]["btree"]
        .as_object()
        .expect("obj")
        .keys()
        .collect();
    for f in frames {
        let keys: Vec<&String> = f["btree"].as_object().expect("obj").keys().collect();
        assert_eq!(keys, first_keys);
    }
    // f64 text is an exact round-trip form (checked with the std correctly-rounded parser).
    for x in [
        res.btree.waf,
        res.leveled.saf.expect("saf"),
        res.tiered.raf.unwrap_or(0.0),
        res.leveled.stats.saf().expect("saf"),
        res.config.zipf_theta,
        0.1 + 0.2,
        1e-300,
    ] {
        let t = serde_json::to_string(&x).expect("json");
        assert_eq!(
            t.parse::<f64>().expect("parse").to_bits(),
            x.to_bits(),
            "{t}"
        );
    }
}

#[test]
fn digest_is_deterministic_and_sensitive_to_config() {
    let cfg = preset_by_slug("random-write-heavy").expect("preset");
    let a = run_three_engines(&cfg).expect("run a");
    let b = run_three_engines(&cfg).expect("run b");
    assert_eq!(a.digest_sha256, b.digest_sha256);
    let mut cfg2 = cfg.clone();
    cfg2.seed += 1;
    let c = run_three_engines(&cfg2).expect("run c");
    assert_ne!(a.digest_sha256, c.digest_sha256);
    let mut tampered = a.clone();
    tampered.btree.waf += 1e-12;
    assert_ne!(
        canonical_run_digest(&tampered).expect("digest"),
        a.digest_sha256
    );
}

#[test]
fn canonical_run_json_matches_serde_and_pinned_digest() {
    for (slug, golden) in GOLDEN {
        let cfg = preset_by_slug(slug).expect("preset");
        let (result, json) = run_three_engines_canonical(&cfg).expect("run");
        assert_eq!(result.digest_sha256, golden, "{slug}");
        assert_eq!(
            json,
            serde_json::to_vec(&result).expect("serialize"),
            "{slug}: canonical JSON must equal the serde encoding"
        );
        assert_eq!(canonical_run_digest(&result).expect("digest"), golden);
    }
}
