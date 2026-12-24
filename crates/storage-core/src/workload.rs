//! Deterministic workload trace generator and 6 production storage presets.

use crate::model::{FilterKind, KeyDistribution, LabConfig, LabError, PresetMeta, WorkloadOp};
use crate::rng::{SplitMix64, ZipfianSampler};

/// Format a human-readable, lexicographically ordered key of exact length `key_bytes`.
pub fn format_key(prefix: u8, id: u32, key_bytes: usize) -> Vec<u8> {
    let mut out = vec![b'0'; key_bytes];
    out[0] = prefix;
    // Same bytes as `format!("{id:015}")` (a `u32` never exceeds 10 digits), without the
    // formatting machinery.
    let mut digits = [b'0'; 15];
    let mut rest = id;
    for slot in digits.iter_mut().rev() {
        *slot = b'0' + (rest % 10) as u8;
        rest /= 10;
        if rest == 0 {
            break;
        }
    }
    let d_bytes = &digits[..];
    let copy_len = d_bytes.len().min(key_bytes.saturating_sub(1));
    let dst_start = key_bytes - copy_len;
    let src_start = d_bytes.len() - copy_len;
    out[dst_start..].copy_from_slice(&d_bytes[src_start..]);
    out
}

/// Key that no generator ever inserts: [`format_key`] with its last byte replaced by `b'~'`.
///
/// Inserted keys are a prefix byte followed only by ASCII digits, so this key is absent from
/// every trace, yet it sorts between the keys around `id` (inside SSTable key ranges, so LSM
/// filters are genuinely probed).
pub fn format_absent_key(prefix: u8, id: u32, key_bytes: usize) -> Vec<u8> {
    let mut out = format_key(prefix, id, key_bytes);
    if let Some(last) = out.last_mut() {
        *last = b'~';
    }
    out
}

/// Operation type drawn from the configured weights.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpKind {
    Put,
    Get,
    Scan,
    Delete,
}

/// Cumulative operation-weight thresholds. Only types with a positive weight can be drawn.
struct OpMix {
    /// `(upper_threshold, kind)` for each positively weighted type, in `order`.
    steps: Vec<(f64, OpKind)>,
}

impl OpMix {
    fn new(cfg: &LabConfig, order: [OpKind; 4]) -> Self {
        let w_sum = cfg.put_weight + cfg.get_weight + cfg.scan_weight + cfg.delete_weight;
        let mut acc = 0.0;
        let mut steps = Vec::with_capacity(4);
        for kind in order {
            let w = match kind {
                OpKind::Put => cfg.put_weight,
                OpKind::Get => cfg.get_weight,
                OpKind::Scan => cfg.scan_weight,
                OpKind::Delete => cfg.delete_weight,
            };
            acc += w / w_sum;
            if w > 0.0 {
                steps.push((acc, kind));
            }
        }
        Self { steps }
    }

    /// Type for a uniform draw `u` in `[0, 1)`. A draw at or above the last threshold (possible
    /// only through floating-point rounding) goes to the last positively weighted type.
    fn pick(&self, u: f64) -> OpKind {
        self.steps
            .iter()
            .find(|&&(t, _)| u < t)
            .or(self.steps.last())
            .map_or(OpKind::Put, |&(_, k)| k)
    }
}

/// `b'a' + (i % 26)` for every byte value `i` (table lookup instead of a per-byte division).
const LOWERCASE_OF_BYTE: [u8; 256] = {
    let mut table = [0u8; 256];
    let mut i = 0;
    while i < 256 {
        table[i] = b'a' + (i % 26) as u8;
        i += 1;
    }
    table
};

fn make_value(rng: &mut SplitMix64, op_idx: u32, value_bytes: usize) -> Vec<u8> {
    let mut buf = vec![0u8; value_bytes];
    let mut s = rng.next_u64() ^ ((op_idx as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15));
    for chunk in buf.chunks_mut(8) {
        s = s.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = s;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        for (slot, byte) in chunk.iter_mut().zip(z.to_le_bytes()) {
            // Printable ASCII payload bytes for safe inspection: `b'a' + byte % 26`.
            *slot = LOWERCASE_OF_BYTE[byte as usize];
        }
    }
    buf
}

/// Return all 6 curated production storage presets.
pub fn list_presets() -> Vec<PresetMeta> {
    vec![
        PresetMeta {
            slug: "random-write-heavy".to_string(),
            name: "Random Write Storm".to_string(),
            summary: "80% uniform random PUT / 20% point GET — exposes B+Tree 4 KiB dirty-page writeback & sibling-split WAF vs Tiered & Leveled LSM.".to_string(),
            config: LabConfig {
                preset_slug: "random-write-heavy".to_string(),
                seed: 42,
                ops: 4000,
                key_space: 4096,
                key_bytes: 16,
                value_bytes: 256,
                distribution: KeyDistribution::Uniform,
                put_weight: 0.80,
                get_weight: 0.20,
                scan_weight: 0.0,
                delete_weight: 0.0,
                missing_get_ratio: 0.0,
                warmup_puts: 400,
                filter_kind: FilterKind::Ribbon,
                bits_per_key: 10,
                ..LabConfig::default()
            },
        },
        PresetMeta {
            slug: "zipfian-point-reads".to_string(),
            name: "Zipfian Skewed Mixed (YCSB-B)".to_string(),
            summary: "Zipfian theta=0.99 hot-key reads + 25% absent lookups — compares LRU locality, fence pointers, and Ribbon vs Bloom pruning.".to_string(),
            config: LabConfig {
                preset_slug: "zipfian-point-reads".to_string(),
                seed: 107,
                ops: 4000,
                key_space: 4096,
                key_bytes: 16,
                value_bytes: 256,
                distribution: KeyDistribution::Zipfian,
                zipf_theta: 0.99,
                put_weight: 0.30,
                get_weight: 0.70,
                scan_weight: 0.0,
                delete_weight: 0.0,
                missing_get_ratio: 0.25,
                warmup_puts: 1200,
                filter_kind: FilterKind::Ribbon,
                bits_per_key: 10,
                ..LabConfig::default()
            },
        },
        PresetMeta {
            slug: "negative-lookup-storm".to_string(),
            name: "Negative-Lookup Filter Stress".to_string(),
            summary: "40% PUT / 60% guaranteed-absent GET — isolates Ribbon vs Bloom vs Off false-positive 4 KiB data-block reads.".to_string(),
            config: LabConfig {
                preset_slug: "negative-lookup-storm".to_string(),
                seed: 313,
                ops: 4000,
                key_space: 4096,
                key_bytes: 16,
                value_bytes: 256,
                distribution: KeyDistribution::Uniform,
                put_weight: 0.40,
                get_weight: 0.60,
                scan_weight: 0.0,
                delete_weight: 0.0,
                missing_get_ratio: 1.0,
                warmup_puts: 1200,
                filter_kind: FilterKind::Ribbon,
                bits_per_key: 10,
                ..LabConfig::default()
            },
        },
        PresetMeta {
            slug: "range-scan-analytics".to_string(),
            name: "Range-Scan Analytics".to_string(),
            summary: "55% PUT / 45% SCAN(limit=32) — contrasts B+Tree leaf-sibling traversal against multi-run LSM k-way merge iterators.".to_string(),
            config: LabConfig {
                preset_slug: "range-scan-analytics".to_string(),
                seed: 519,
                ops: 4000,
                key_space: 3000,
                key_bytes: 16,
                value_bytes: 256,
                distribution: KeyDistribution::Uniform,
                put_weight: 0.55,
                get_weight: 0.0,
                scan_weight: 0.45,
                delete_weight: 0.0,
                missing_get_ratio: 0.0,
                scan_limit: 32,
                warmup_puts: 1400,
                filter_kind: FilterKind::Ribbon,
                bits_per_key: 10,
                ..LabConfig::default()
            },
        },
        PresetMeta {
            slug: "tombstone-delete-churn".to_string(),
            name: "Tombstone Queue & Delete Churn".to_string(),
            summary: "Rolling-queue ingest + head deletes + prefix scans — exposes LSM tombstone-scan RAF cliffs, bottommost reclamation, and B+Tree leaf fragmentation.".to_string(),
            config: LabConfig {
                preset_slug: "tombstone-delete-churn".to_string(),
                seed: 709,
                ops: 4000,
                key_space: 3000,
                key_bytes: 16,
                value_bytes: 256,
                distribution: KeyDistribution::RollingQueue,
                put_weight: 0.42,
                get_weight: 0.0,
                scan_weight: 0.16,
                delete_weight: 0.42,
                missing_get_ratio: 0.0,
                scan_limit: 24,
                warmup_puts: 1400,
                filter_kind: FilterKind::Ribbon,
                bits_per_key: 10,
                ..LabConfig::default()
            },
        },
        PresetMeta {
            slug: "sequential-bulk-ingest".to_string(),
            name: "Sequential Monotonic Ingest".to_string(),
            summary: "90% sequential PUT / 10% GET — reveals the B+Tree 90/10 right-edge split crossover where B+Tree WAF undercuts Leveled LSM.".to_string(),
            config: LabConfig {
                preset_slug: "sequential-bulk-ingest".to_string(),
                seed: 907,
                ops: 4000,
                key_space: 4096,
                key_bytes: 16,
                value_bytes: 256,
                distribution: KeyDistribution::Sequential,
                put_weight: 0.90,
                get_weight: 0.10,
                scan_weight: 0.0,
                delete_weight: 0.0,
                missing_get_ratio: 0.0,
                warmup_puts: 0,
                filter_kind: FilterKind::Ribbon,
                bits_per_key: 10,
                ..LabConfig::default()
            },
        },
    ]
}

pub fn preset_by_slug(slug: &str) -> Option<LabConfig> {
    list_presets()
        .into_iter()
        .find(|p| p.slug == slug)
        .map(|p| p.config)
}

/// Generate the exact deterministic operation trace for a validated `LabConfig`.
pub fn generate_workload(cfg: &LabConfig) -> Result<Vec<WorkloadOp>, LabError> {
    cfg.validate()?;
    let mut rng = SplitMix64::new(cfg.seed);
    let key_bytes = cfg.key_bytes as usize;
    let val_bytes = cfg.value_bytes as usize;
    let total_ops = cfg.ops as usize;
    let key_space = cfg.key_space;

    let mut ops = Vec::with_capacity(total_ops);

    if cfg.distribution == KeyDistribution::RollingQueue {
        // Rolling queue: ids are PUT at the tail (`next_put_id`) and DELETEd from the head
        // (`next_del_id`); the live queue is `[next_del_id, next_put_id)`.
        //
        // * Phase 1 issues exactly `warmup_puts` tail PUTs (validated `<= ops`).
        // * Phase 2 draws each op type with the configured weights; an op type with weight 0
        //   is never issued.
        // * A "missing" GET reads `format_absent_key` (never inserted), so it always misses.
        //   A present GET reads a uniformly chosen live queue id; when the queue is empty it
        //   also reads an absent key.
        // * A DELETE removes the queue head. When the queue is empty it is still a DELETE, of
        //   an absent key (a blind delete: no contents change, LSMs still write a tombstone).
        // * A SCAN starts up to 180 ids before the head, inside the deleted prefix, so LSM
        //   iterators step over tombstones.
        let warmup = cfg.warmup_puts as usize;
        let mut next_put_id = 0u32;
        let mut next_del_id = 0u32;

        for i in 0..warmup {
            let key = format_key(b'k', next_put_id, key_bytes);
            let value = make_value(&mut rng, i as u32, val_bytes);
            next_put_id += 1;
            ops.push(WorkloadOp::Put { key, value });
        }

        let mix = OpMix::new(
            cfg,
            [OpKind::Put, OpKind::Get, OpKind::Delete, OpKind::Scan],
        );
        for i in warmup..total_ops {
            let live_span = next_put_id - next_del_id;
            match mix.pick(rng.next_f64()) {
                OpKind::Put => {
                    let key = format_key(b'k', next_put_id, key_bytes);
                    let value = make_value(&mut rng, i as u32, val_bytes);
                    next_put_id += 1;
                    ops.push(WorkloadOp::Put { key, value });
                }
                OpKind::Get => {
                    let is_missing = rng.next_f64() < cfg.missing_get_ratio;
                    let id = next_del_id + (rng.next_range(u64::from(live_span.max(1))) as u32);
                    let key = if is_missing || live_span == 0 {
                        format_absent_key(b'k', id, key_bytes)
                    } else {
                        format_key(b'k', id, key_bytes)
                    };
                    ops.push(WorkloadOp::Get { key });
                }
                OpKind::Delete => {
                    let key = if live_span > 0 {
                        next_del_id += 1;
                        format_key(b'k', next_del_id - 1, key_bytes)
                    } else {
                        format_absent_key(b'k', next_del_id, key_bytes)
                    };
                    ops.push(WorkloadOp::Delete { key });
                }
                OpKind::Scan => {
                    let start_id = next_del_id.saturating_sub(next_del_id.min(180));
                    ops.push(WorkloadOp::Scan {
                        start_key: format_key(b'k', start_id, key_bytes),
                        limit: cfg.scan_limit as usize,
                    });
                }
            }
        }
        return Ok(ops);
    }

    let zipf = if cfg.distribution == KeyDistribution::Zipfian {
        Some(ZipfianSampler::new(key_space as usize, cfg.zipf_theta))
    } else {
        None
    };

    // Pre-build a deterministic permutation so Zipfian rank 0..key_space maps across the key range.
    let mut seq_put_cursor = 0u32;
    let mut inserted_ids: Vec<u32> = Vec::with_capacity(total_ops);

    let pick_existing_or_key = |rng: &mut SplitMix64,
                                dist: KeyDistribution,
                                zipf_opt: &Option<ZipfianSampler>,
                                ks: u32,
                                inserted: &[u32]|
     -> u32 {
        match dist {
            KeyDistribution::Zipfian => {
                let rank = zipf_opt.as_ref().map_or(0, |z| z.sample(rng)) as u32;
                // Deterministic bijective scatter into even key IDs so absent odd keys sit INSIDE SSTable min..max ranges!
                let mixed = ((rank.wrapping_mul(2654435761)) ^ (rank >> 13)) % ks;
                mixed * 2
            }
            KeyDistribution::Sequential => {
                if inserted.is_empty() {
                    0
                } else {
                    inserted[rng.next_range(inserted.len() as u64) as usize]
                }
            }
            KeyDistribution::Uniform | KeyDistribution::RollingQueue => {
                (rng.next_range(ks as u64) as u32) * 2
            }
        }
    };

    // Warmup phase (populates disk structures before measuring reads/scans/deletes).
    let warmup = (cfg.warmup_puts as usize).min(total_ops);
    for i in 0..warmup {
        let id = match cfg.distribution {
            KeyDistribution::Sequential => {
                let v = seq_put_cursor * 2;
                seq_put_cursor += 1;
                v
            }
            KeyDistribution::Zipfian | KeyDistribution::Uniform | KeyDistribution::RollingQueue => {
                (rng.next_range(key_space as u64) as u32) * 2
            }
        };
        inserted_ids.push(id);
        ops.push(WorkloadOp::Put {
            key: format_key(b'k', id, key_bytes),
            value: make_value(&mut rng, i as u32, val_bytes),
        });
    }

    let mix = OpMix::new(
        cfg,
        [OpKind::Put, OpKind::Get, OpKind::Scan, OpKind::Delete],
    );
    for i in warmup..total_ops {
        match mix.pick(rng.next_f64()) {
            OpKind::Put => {
                let id = match cfg.distribution {
                    KeyDistribution::Sequential => {
                        let v = seq_put_cursor * 2;
                        seq_put_cursor += 1;
                        v
                    }
                    _ => pick_existing_or_key(
                        &mut rng,
                        cfg.distribution,
                        &zipf,
                        key_space,
                        &inserted_ids,
                    ),
                };
                inserted_ids.push(id);
                ops.push(WorkloadOp::Put {
                    key: format_key(b'k', id, key_bytes),
                    value: make_value(&mut rng, i as u32, val_bytes),
                });
            }
            OpKind::Get => {
                let is_missing = rng.next_f64() < cfg.missing_get_ratio;
                let id = if is_missing {
                    // Odd IDs are never inserted, yet lie inside the SSTables' key ranges, so
                    // every SSTable's filter is genuinely probed on negative lookups.
                    (rng.next_range(key_space as u64) as u32) * 2 + 1
                } else {
                    pick_existing_or_key(
                        &mut rng,
                        cfg.distribution,
                        &zipf,
                        key_space,
                        &inserted_ids,
                    )
                };
                ops.push(WorkloadOp::Get {
                    key: format_key(b'k', id, key_bytes),
                });
            }
            OpKind::Scan => {
                let start_id = (rng.next_range(key_space as u64) as u32) * 2;
                ops.push(WorkloadOp::Scan {
                    start_key: format_key(b'k', start_id, key_bytes),
                    limit: cfg.scan_limit as usize,
                });
            }
            OpKind::Delete => {
                // Before any PUT there is nothing to delete: a blind DELETE of an absent
                // (odd) key, which keeps the op type the weights asked for.
                let id = if inserted_ids.is_empty() {
                    (rng.next_range(key_space as u64) as u32) * 2 + 1
                } else {
                    inserted_ids[rng.next_range(inserted_ids.len() as u64) as usize]
                };
                ops.push(WorkloadOp::Delete {
                    key: format_key(b'k', id, key_bytes),
                });
            }
        }
    }

    Ok(ops)
}

#[cfg(test)]
mod tests {
    use super::format_key;

    /// Reference layout: `prefix` followed by the zero-padded 15-digit id, right-aligned.
    fn reference_key(prefix: u8, id: u32, key_bytes: usize) -> Vec<u8> {
        let mut out = vec![b'0'; key_bytes];
        out[0] = prefix;
        let digits = format!("{id:015}");
        let d_bytes = digits.as_bytes();
        let copy_len = d_bytes.len().min(key_bytes.saturating_sub(1));
        out[key_bytes - copy_len..].copy_from_slice(&d_bytes[d_bytes.len() - copy_len..]);
        out
    }

    #[test]
    fn format_key_matches_reference_layout() {
        let ids = [
            0,
            1,
            9,
            10,
            99,
            4095,
            8191,
            65_535,
            1_000_000,
            999_999_999,
            u32::MAX,
        ];
        for key_bytes in [8usize, 9, 12, 15, 16, 17, 24, 64] {
            for &id in &ids {
                assert_eq!(
                    format_key(b'k', id, key_bytes),
                    reference_key(b'k', id, key_bytes)
                );
            }
        }
    }
}
