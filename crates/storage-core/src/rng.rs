//! Deterministic cross-target PRNG, hashing, and pure-Rust transcendental helpers.
//!
//! Avoids platform `libm` calls and `RandomState` so `x86_64` and `wasm32`
//! execute bit-identical workloads and filter bitmaps.

/// SplitMix64 deterministic PRNG.
#[derive(Debug, Clone)]
pub struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    pub fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Uniform integer in `0..bound` using rejectionless Lemire multiply-high.
    pub fn next_range(&mut self, bound: u64) -> u64 {
        if bound <= 1 {
            return 0;
        }
        let x = self.next_u64() as u128;
        ((x * (bound as u128)) >> 64) as u64
    }

    /// Uniform `f64` in `[0.0, 1.0)` using the top 53 bits.
    pub fn next_f64(&mut self) -> f64 {
        const SCALE: f64 = 1.0 / ((1u64 << 53) as f64);
        ((self.next_u64() >> 11) as f64) * SCALE
    }
}

/// Deterministic 64-bit keyed hash over arbitrary byte slices.
pub fn hash64(seed: u64, bytes: &[u8]) -> u64 {
    let mut h =
        seed ^ 0xA076_1D64_78BD_642F ^ (bytes.len() as u64).wrapping_mul(0xE703_7ED1_A0B4_28DB);
    let mut rem = bytes;
    while let Some((word, rest)) = rem.split_first_chunk::<8>() {
        let v = u64::from_le_bytes(*word);
        h ^= v.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        h = h.rotate_left(27).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        rem = rest;
    }
    if !rem.is_empty() {
        let mut tail = 0u64;
        for (i, &b) in rem.iter().enumerate() {
            tail |= (b as u64) << (i * 8);
        }
        h ^= tail.wrapping_mul(0x94D0_49BB_1331_11EB);
        h = h.rotate_left(31).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }
    h ^= h >> 30;
    h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    h ^= h >> 27;
    h = h.wrapping_mul(0x94D0_49BB_1331_11EB);
    h ^ (h >> 31)
}

/// [`hash64`] under several seeds at once, reading `bytes` a single time.
/// `hash64_multi([s0, s1, ..], bytes)[i] == hash64(s_i, bytes)`.
pub fn hash64_multi<const N: usize>(seeds: [u64; N], bytes: &[u8]) -> [u64; N] {
    let len_mix = (bytes.len() as u64).wrapping_mul(0xE703_7ED1_A0B4_28DB);
    let mut h = seeds.map(|seed| seed ^ 0xA076_1D64_78BD_642F ^ len_mix);
    let mut rem = bytes;
    while let Some((word, rest)) = rem.split_first_chunk::<8>() {
        let v = u64::from_le_bytes(*word).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        for x in &mut h {
            *x = (*x ^ v).rotate_left(27).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        }
        rem = rest;
    }
    if !rem.is_empty() {
        let mut tail = 0u64;
        for (i, &b) in rem.iter().enumerate() {
            tail |= (b as u64) << (i * 8);
        }
        let t = tail.wrapping_mul(0x94D0_49BB_1331_11EB);
        for x in &mut h {
            *x = (*x ^ t).rotate_left(31).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        }
    }
    h.map(|mut x| {
        x ^= x >> 30;
        x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        x ^= x >> 27;
        x = x.wrapping_mul(0x94D0_49BB_1331_11EB);
        x ^ (x >> 31)
    })
}

/// Independent pair of deterministic 64-bit hashes.
pub fn hash128(seed: u64, bytes: &[u8]) -> (u64, u64) {
    let [h1, h2] = hash64_multi([seed, seed ^ HASH128_SECOND_SEED_XOR], bytes);
    (h1, h2)
}

/// Seed tweak for the second half of [`hash128`].
pub const HASH128_SECOND_SEED_XOR: u64 = 0xD6E8_FEB8_6659_FD93;

/// Pure-Rust deterministic natural logarithm for positive finite `x`.
///
/// Uses IEEE-754 exponent extraction + artanh series on `[sqrt(1/2), sqrt(2)]`
/// with basic `+ - * /` operations only for bit-exact `x86_64 == wasm32` parity.
pub fn det_ln(x: f64) -> f64 {
    if x <= 0.0 || !x.is_finite() {
        return 0.0;
    }
    let bits = x.to_bits();
    let mut exp = (((bits >> 52) & 0x7FF) as i32) - 1023;
    let mut mant = f64::from_bits((bits & 0x000F_FFFF_FFFF_FFFF) | (1023u64 << 52));
    if mant > core::f64::consts::SQRT_2 {
        mant *= 0.5;
        exp += 1;
    }
    let y = (mant - 1.0) / (mant + 1.0);
    let y2 = y * y;
    let mut term = y;
    let mut sum = y;
    // 11 odd terms reach < 1e-16 accuracy across [sqrt(1/2), sqrt(2)].
    let mut denom = 3.0;
    for _ in 0..11 {
        term *= y2;
        sum += term / denom;
        denom += 2.0;
    }
    2.0 * sum + (exp as f64) * core::f64::consts::LN_2
}

/// Pure-Rust deterministic `exp(x)` using range reduction by `ln(2)`.
pub fn det_exp(x: f64) -> f64 {
    if !x.is_finite() {
        return if x.is_sign_negative() {
            0.0
        } else {
            f64::INFINITY
        };
    }
    if x < -700.0 {
        return 0.0;
    }
    if x > 700.0 {
        return f64::INFINITY;
    }
    let k_f = (x / core::f64::consts::LN_2).round();
    let k = k_f as i32;
    let r = x - k_f * core::f64::consts::LN_2;
    // Taylor series on |r| <= ln(2)/2 ≈ 0.3466; 16 terms reach full f64 precision.
    let mut sum = 1.0;
    let mut term = 1.0;
    for i in 1..=16 {
        term *= r / (i as f64);
        sum += term;
    }
    let scale_bits = ((k + 1023) as u64) << 52;
    sum * f64::from_bits(scale_bits)
}

/// Pure-Rust deterministic `base.powf(exp)` for `base > 0`.
pub fn det_pow(base: f64, exp: f64) -> f64 {
    if base <= 0.0 {
        return 0.0;
    }
    if exp == 0.0 {
        return 1.0;
    }
    det_exp(exp * det_ln(base))
}

/// Deterministic Zipfian sampler over `0..n` using an integer-scaled CDF table.
#[derive(Debug, Clone)]
pub struct ZipfianSampler {
    cdf: Vec<u64>,
    n: usize,
}

impl ZipfianSampler {
    pub fn new(n: usize, theta: f64) -> Self {
        let n = n.max(1);
        let mut weights = Vec::with_capacity(n);
        let mut total = 0.0;
        for i in 1..=n {
            let w = if theta <= 0.0 {
                1.0
            } else {
                1.0 / det_pow(i as f64, theta)
            };
            total += w;
            weights.push(w);
        }
        let mut cdf = Vec::with_capacity(n);
        let mut acc = 0.0;
        let max_f = (u64::MAX >> 11) as f64;
        for (idx, w) in weights.into_iter().enumerate() {
            acc += w;
            let scaled = if idx + 1 == n {
                u64::MAX
            } else {
                let frac = (acc / total).clamp(0.0, 1.0);
                ((frac * max_f) as u64) << 11
            };
            cdf.push(scaled);
        }
        Self { cdf, n }
    }

    /// Sample rank in `0..n` (rank 0 is hottest).
    pub fn sample(&self, rng: &mut SplitMix64) -> usize {
        if self.n <= 1 {
            return 0;
        }
        let u = rng.next_u64();
        match self.cdf.binary_search(&u) {
            Ok(i) => i.min(self.n - 1),
            Err(i) => i.min(self.n - 1),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash64_multi_matches_single_seed_hash64() {
        let keys: [&[u8]; 6] = [
            b"",
            b"a",
            b"1234567",
            b"12345678",
            b"k000000000000042",
            &[0xff; 23],
        ];
        for key in keys {
            for seed in [0u64, 1, 42, u64::MAX, 0x9E37_79B9_7F4A_7C15] {
                let [a, b, c] = hash64_multi([seed, seed ^ 7, !seed], key);
                assert_eq!(a, hash64(seed, key));
                assert_eq!(b, hash64(seed ^ 7, key));
                assert_eq!(c, hash64(!seed, key));
                let (h1, h2) = hash128(seed, key);
                assert_eq!(h1, hash64(seed, key));
                assert_eq!(h2, hash64(seed ^ 0xD6E8_FEB8_6659_FD93, key));
            }
        }
    }

    #[test]
    fn det_math_matches_std_within_tight_tolerance() {
        for &v in &[0.1, 0.5, 1.0, 2.0, 10.0, 1000.0, 65536.0] {
            let err_ln = (det_ln(v) - v.ln()).abs();
            assert!(err_ln < 1e-12, "ln({v}) err={err_ln}");
        }
        for &v in &[-10.0, -1.0, -0.3, 0.0, 0.3, 1.0, 5.0] {
            let rel = (det_exp(v) - v.exp()).abs() / v.exp().max(1e-15);
            assert!(rel < 1e-12, "exp({v}) rel={rel}");
        }
        let p = det_pow(17.0, 0.99);
        assert!((p - 17.0_f64.powf(0.99)).abs() < 1e-11);
    }

    #[test]
    fn zipfian_concentrates_on_low_ranks() {
        let z = ZipfianSampler::new(1024, 0.99);
        let mut rng = SplitMix64::new(42);
        let mut top16 = 0usize;
        for _ in 0..4000 {
            if z.sample(&mut rng) < 16 {
                top16 += 1;
            }
        }
        assert!(
            top16 > 1200,
            "expected strong Zipfian skew, got {top16}/4000 in top-16"
        );
    }
}
