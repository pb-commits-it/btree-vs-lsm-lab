//! SSTable membership filters: None, Standard Bloom (Kirsch-Mitzenmacher),
//! and Standard Banded GF(2) Ribbon (Dillinger & Walzer, SEA 2021).
//!
//! Pure safe Rust (`#![forbid(unsafe_code)]`) with Smash-clamped balanced starts
//! and exact serialized byte budgets.

use crate::model::{FilterKind, PAGE_SIZE};
use crate::rng::{det_exp, hash128, hash64_multi, HASH128_SECOND_SEED_XOR};

/// Fixed serialized filter metadata header in bytes.
pub const FILTER_HEADER_BYTES: usize = 16;

/// The distinct 4 KiB filter pages (0-based within one SSTable's filter) a probe reads.
///
/// The serialized filter is a 16-byte header followed by the bit array (Bloom) or the
/// row-major packed `r`-bit solution rows (Ribbon). The header fields are kept in the table
/// handle, so a probe reads only the pages holding the bits it inspects.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FilterPages {
    pages: [u32; 16],
    len: u8,
}

impl FilterPages {
    fn insert(&mut self, page: u32) {
        if self.as_slice().contains(&page) {
            return;
        }
        if (self.len as usize) < self.pages.len() {
            self.pages[self.len as usize] = page;
            self.len += 1;
        }
    }

    /// Pages in first-touch order.
    pub fn as_slice(&self) -> &[u32] {
        &self.pages[..self.len as usize]
    }
}

/// Page of the filter's serialized form holding payload byte `byte_idx`.
fn page_of_payload_byte(byte_idx: usize) -> u32 {
    ((FILTER_HEADER_BYTES + byte_idx) / PAGE_SIZE) as u32
}

/// Standard Kirsch-Mitzenmacher double-hashed Bloom filter.
#[derive(Debug, Clone)]
pub struct BloomFilter {
    bits: Vec<u8>,
    num_bits: usize,
    num_hashes: u32,
    seed: u64,
    num_keys: usize,
}

impl BloomFilter {
    pub fn build(keys: &[&[u8]], bits_per_key: u8, seed: u64) -> Self {
        let n = keys.len();
        if n == 0 || bits_per_key == 0 {
            return Self {
                bits: Vec::new(),
                num_bits: 0,
                num_hashes: 0,
                seed,
                num_keys: n,
            };
        }
        let num_bits = (n * (bits_per_key as usize)).max(64);
        let num_bytes = num_bits.div_ceil(8);
        // Align num_bits to full allocated bytes so zero bits are wasted.
        let aligned_bits = num_bytes * 8;
        let k = (((bits_per_key as f64) * core::f64::consts::LN_2).round() as u32).clamp(1, 16);
        let mut bits = vec![0u8; num_bytes];
        for &key in keys {
            let (h1, h2_raw) = hash128(seed, key);
            let h2 = h2_raw | 1;
            for i in 0..k {
                let idx =
                    (h1.wrapping_add((i as u64).wrapping_mul(h2)) % (aligned_bits as u64)) as usize;
                bits[idx >> 3] |= 1u8 << (idx & 7);
            }
        }
        Self {
            bits,
            num_bits: aligned_bits,
            num_hashes: k,
            seed,
            num_keys: n,
        }
    }

    pub fn contains(&self, key: &[u8]) -> bool {
        self.probe(key).0
    }

    /// Membership test plus the filter pages it reads: the probe inspects bits in hash order
    /// and stops at the first zero bit, so only the pages of the inspected bits are read.
    pub fn probe(&self, key: &[u8]) -> (bool, FilterPages) {
        let mut pages = FilterPages::default();
        if self.num_bits == 0 {
            return (false, pages);
        }
        let (h1, h2_raw) = hash128(self.seed, key);
        let h2 = h2_raw | 1;
        for i in 0..self.num_hashes {
            let idx =
                (h1.wrapping_add((i as u64).wrapping_mul(h2)) % (self.num_bits as u64)) as usize;
            pages.insert(page_of_payload_byte(idx >> 3));
            if (self.bits[idx >> 3] & (1u8 << (idx & 7))) == 0 {
                return (false, pages);
            }
        }
        (true, pages)
    }

    pub fn serialized_bytes(&self) -> usize {
        if self.num_bits == 0 {
            0
        } else {
            FILTER_HEADER_BYTES + self.bits.len()
        }
    }

    pub fn theoretical_fpr(&self) -> f64 {
        if self.num_bits == 0 || self.num_keys == 0 {
            return 0.0;
        }
        let exponent =
            -((self.num_hashes as f64) * (self.num_keys as f64)) / (self.num_bits as f64);
        let p_one = 1.0 - det_exp(exponent);
        let mut res = 1.0;
        for _ in 0..self.num_hashes {
            res *= p_one;
        }
        res
    }
}

/// Standard Banded GF(2) Ribbon filter (`w = 16 / 32 / 64`, Smash-clamped starts).
#[derive(Debug, Clone)]
pub struct RibbonFilter {
    solution: Vec<u16>,
    num_rows: usize,
    width: usize,
    r_bits: u8,
    seed: u64,
    num_keys: usize,
}

impl RibbonFilter {
    /// Attempt to build a Banded GF(2) Ribbon filter within `<=` Bloom's serialized byte budget.
    pub fn try_build(keys: &[&[u8]], bits_per_key: u8, base_seed: u64) -> Option<Self> {
        let n = keys.len();
        if n == 0 || bits_per_key == 0 {
            return Some(Self {
                solution: Vec::new(),
                num_rows: 0,
                width: 0,
                r_bits: 0,
                seed: base_seed,
                num_keys: n,
            });
        }

        // Exact Bloom payload bit budget so Ribbon serialized bytes <= Bloom serialized bytes.
        let bloom_bits = (n * (bits_per_key as usize)).max(64).div_ceil(8) * 8;

        let (width, min_ratio) = if n < 128 {
            (16usize, 1.24_f64)
        } else if n < 512 {
            (32usize, 1.13_f64)
        } else {
            (64usize, 1.07_f64)
        };

        // Pick largest r in 1..=16 whose row count M = floor(bloom_bits / r) fits target load.
        let mut chosen_r = 1u8;
        for cand_r in (1u8..=16u8).rev() {
            let m = bloom_bits / (cand_r as usize);
            if m >= width && (m as f64) >= (n as f64) * min_ratio {
                chosen_r = cand_r;
                break;
            }
        }

        // Try chosen_r first, then step down by 1 bit if a rare pathological keyset needs slack.
        for r in (1..=chosen_r).rev() {
            let num_rows = (bloom_bits / (r as usize)).max(width);
            if (num_rows * (r as usize)).div_ceil(8) > bloom_bits / 8 {
                continue;
            }
            for attempt in 0u64..16u64 {
                let seed = base_seed.wrapping_add(attempt.wrapping_mul(0x9E37_79B9_7F4A_7C15));
                if let Some(solution) = solve_banded_gf2(keys, num_rows, width, r, seed) {
                    return Some(Self {
                        solution,
                        num_rows,
                        width,
                        r_bits: r,
                        seed,
                        num_keys: n,
                    });
                }
            }
        }
        None
    }

    pub fn contains(&self, key: &[u8]) -> bool {
        self.probe(key).0
    }

    /// Membership test plus the filter pages it reads. A query XORs the solution rows
    /// `start + i` for every set coefficient bit `i`; the lowest (`start`) and highest rows are
    /// always read, and the band is at most `64 * 16` bits wide, so the pages holding the first
    /// and last row cover exactly the pages read (one, or two when the band straddles a page).
    pub fn probe(&self, key: &[u8]) -> (bool, FilterPages) {
        let mut pages = FilterPages::default();
        if self.num_rows == 0 || self.r_bits == 0 {
            return (false, pages);
        }
        let (start, coeff, rhs) =
            ribbon_row(key, self.num_rows, self.width, self.r_bits, self.seed);
        let r = self.r_bits as usize;
        let last_row = start + (63 - coeff.leading_zeros() as usize);
        let first_page = page_of_payload_byte(start * r / 8);
        let last_page = page_of_payload_byte(((last_row + 1) * r - 1) / 8);
        for p in first_page..=last_page {
            pages.insert(p);
        }
        let mut acc = 0u16;
        let mut rem = coeff;
        while rem != 0 {
            let tz = rem.trailing_zeros() as usize;
            acc ^= self.solution[start + tz];
            rem &= rem - 1;
        }
        (acc == rhs, pages)
    }

    pub fn serialized_bytes(&self) -> usize {
        if self.num_rows == 0 || self.r_bits == 0 {
            0
        } else {
            FILTER_HEADER_BYTES + (self.num_rows * (self.r_bits as usize)).div_ceil(8)
        }
    }

    pub fn theoretical_fpr(&self) -> f64 {
        if self.num_rows == 0 || self.r_bits == 0 {
            return 0.0;
        }
        1.0 / ((1u32 << self.r_bits) as f64)
    }

    pub fn r_bits(&self) -> u8 {
        self.r_bits
    }

    pub fn width(&self) -> usize {
        self.width
    }

    pub fn num_rows(&self) -> usize {
        self.num_rows
    }

    pub fn num_keys(&self) -> usize {
        self.num_keys
    }
}

/// Generate Smash-clamped balanced start row, `w`-bit non-zero coefficient mask, and `r`-bit RHS.
fn ribbon_row(
    key: &[u8],
    num_rows: usize,
    width: usize,
    r_bits: u8,
    seed: u64,
) -> (usize, u64, u16) {
    // Same values as `hash128(seed, key)` and `hash64(seed ^ 0x517C_C1B7_2722_0A95, key)`,
    // computed in one pass over the key.
    let [h1, h2, h_rhs] = hash64_multi(
        [
            seed,
            seed ^ HASH128_SECOND_SEED_XOR,
            seed ^ 0x517C_C1B7_2722_0A95,
        ],
        key,
    );
    let num_starts = (num_rows - width + 1) as i64;
    let s_pad = (width / 4) as i64;
    let range = (num_starts + 2 * s_pad).max(1) as u64;
    let raw = ((h1 % range) as i64) - s_pad;
    let start = raw.clamp(0, (num_starts - 1).max(0)) as usize;

    let width_mask: u64 = if width >= 64 {
        u64::MAX
    } else {
        (1u64 << width) - 1
    };
    let coeff = (h2 & width_mask) | 1u64;

    let r_mask: u16 = ((1u32 << r_bits) - 1) as u16;
    let rhs = (h_rhs as u16) & r_mask;
    (start, coeff, rhs)
}

/// Solve the `n x num_rows` banded GF(2) linear system by Gaussian elimination + back-substitution.
fn solve_banded_gf2(
    keys: &[&[u8]],
    num_rows: usize,
    width: usize,
    r_bits: u8,
    seed: u64,
) -> Option<Vec<u16>> {
    let mut pivots_coeff = vec![0u64; num_rows];
    let mut pivots_rhs = vec![0u16; num_rows];

    for &key in keys {
        let (mut s, mut c, mut r_val) = ribbon_row(key, num_rows, width, r_bits, seed);
        loop {
            let existing = pivots_coeff[s];
            if existing == 0 {
                pivots_coeff[s] = c;
                pivots_rhs[s] = r_val;
                break;
            }
            c ^= existing;
            r_val ^= pivots_rhs[s];
            if c == 0 {
                if r_val == 0 {
                    // Linearly dependent but consistent equation.
                    break;
                }
                // Inconsistent equation -> rank deficiency for this seed.
                return None;
            }
            let tz = c.trailing_zeros() as usize;
            s += tz;
            c >>= tz;
        }
    }

    // Back-substitution from bottom row to top row.
    let mut solution = vec![0u16; num_rows];
    for i in (0..num_rows).rev() {
        let coeff = pivots_coeff[i];
        if coeff == 0 {
            continue;
        }
        let mut acc = pivots_rhs[i];
        let mut rem = coeff >> 1;
        while rem != 0 {
            let tz = rem.trailing_zeros() as usize;
            acc ^= solution[i + 1 + tz];
            rem &= rem - 1;
        }
        solution[i] = acc;
    }
    Some(solution)
}

/// Unified SSTable filter wrapper with explicit fallback accounting.
#[derive(Debug, Clone)]
pub enum SstFilter {
    None,
    Bloom(BloomFilter),
    Ribbon(RibbonFilter),
}

impl SstFilter {
    /// Build requested filter. Returns `(filter, did_fallback_from_ribbon)`.
    pub fn build(kind: FilterKind, keys: &[&[u8]], bits_per_key: u8, seed: u64) -> (Self, bool) {
        if bits_per_key == 0 || keys.is_empty() {
            return (Self::None, false);
        }
        match kind {
            FilterKind::None => (Self::None, false),
            FilterKind::Bloom => (
                Self::Bloom(BloomFilter::build(keys, bits_per_key, seed)),
                false,
            ),
            FilterKind::Ribbon => match RibbonFilter::try_build(keys, bits_per_key, seed) {
                Some(r) => (Self::Ribbon(r), false),
                None => (
                    Self::Bloom(BloomFilter::build(keys, bits_per_key, seed)),
                    true,
                ),
            },
        }
    }

    pub fn is_active(&self) -> bool {
        !matches!(self, Self::None)
    }

    pub fn kind(&self) -> FilterKind {
        match self {
            Self::None => FilterKind::None,
            Self::Bloom(_) => FilterKind::Bloom,
            Self::Ribbon(_) => FilterKind::Ribbon,
        }
    }

    pub fn contains(&self, key: &[u8]) -> bool {
        match self {
            Self::None => true,
            Self::Bloom(b) => b.contains(key),
            Self::Ribbon(r) => r.contains(key),
        }
    }

    /// Membership test plus the distinct filter pages the probe reads (none for `None`).
    pub fn probe(&self, key: &[u8]) -> (bool, FilterPages) {
        match self {
            Self::None => (true, FilterPages::default()),
            Self::Bloom(b) => b.probe(key),
            Self::Ribbon(r) => r.probe(key),
        }
    }

    pub fn serialized_bytes(&self) -> usize {
        match self {
            Self::None => 0,
            Self::Bloom(b) => b.serialized_bytes(),
            Self::Ribbon(r) => r.serialized_bytes(),
        }
    }

    pub fn theoretical_fpr(&self) -> f64 {
        match self {
            Self::None => 1.0,
            Self::Bloom(b) => b.theoretical_fpr(),
            Self::Ribbon(r) => r.theoretical_fpr(),
        }
    }
}
