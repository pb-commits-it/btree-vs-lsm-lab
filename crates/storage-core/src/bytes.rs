//! Word-at-a-time byte-slice comparison helpers.
//!
//! `wasm32` lowers slice comparisons to a byte-by-byte `memcmp` loop; these helpers compare
//! eight bytes per step instead while producing exactly the same results as the standard
//! lexicographic `Ord` / `PartialEq` implementations for `[u8]`.

use core::cmp::Ordering;

/// Lexicographic comparison identical to `<[u8] as Ord>::cmp`.
pub fn cmp(a: &[u8], b: &[u8]) -> Ordering {
    let (mut x, mut y) = (a, b);
    while let (Some((xw, xr)), Some((yw, yr))) =
        (x.split_first_chunk::<8>(), y.split_first_chunk::<8>())
    {
        let (wx, wy) = (u64::from_le_bytes(*xw), u64::from_le_bytes(*yw));
        if wx != wy {
            // Little-endian load: the lowest set bit of the XOR marks the first differing byte.
            let i = ((wx ^ wy).trailing_zeros() / 8) as usize;
            return xw[i].cmp(&yw[i]);
        }
        x = xr;
        y = yr;
    }
    for (p, q) in x.iter().zip(y) {
        if p != q {
            return p.cmp(q);
        }
    }
    x.len().cmp(&y.len())
}

/// Equality identical to `<[u8] as PartialEq>::eq`.
pub fn eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let (mut x, mut y) = (a, b);
    while let (Some((xw, xr)), Some((yw, yr))) =
        (x.split_first_chunk::<8>(), y.split_first_chunk::<8>())
    {
        if u64::from_le_bytes(*xw) != u64::from_le_bytes(*yw) {
            return false;
        }
        x = xr;
        y = yr;
    }
    x.iter().zip(y).all(|(p, q)| p == q)
}

/// Big-endian, zero-padded first 16 bytes of `key` as an integer.
///
/// Ordering by this prefix is consistent with lexicographic slice order: if
/// `prefix16(a) < prefix16(b)` then `a < b`; equal prefixes need a full comparison.
pub fn prefix16(key: &[u8]) -> u128 {
    if let Some(head) = key.first_chunk::<16>() {
        return u128::from_be_bytes(*head);
    }
    let mut buf = [0u8; 16];
    for (dst, src) in buf.iter_mut().zip(key) {
        *dst = *src;
    }
    u128::from_be_bytes(buf)
}

/// First 16 bytes of `key` (zero-padded) as two little-endian words.
#[inline(always)]
pub fn head_words(key: &[u8]) -> [u64; 2] {
    if let Some((w0, rest)) = key.split_first_chunk::<8>() {
        if let Some(w1) = rest.first_chunk::<8>() {
            return [u64::from_le_bytes(*w0), u64::from_le_bytes(*w1)];
        }
    }
    let mut buf = [0u8; 16];
    for (dst, src) in buf.iter_mut().zip(key) {
        *dst = *src;
    }
    let w = u128::from_le_bytes(buf);
    [w as u64, (w >> 64) as u64]
}

/// Equality of optional slices (as `Option<&[u8]>::eq`).
#[inline]
pub fn eq_opt(a: Option<&[u8]>, b: Option<&[u8]>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => eq(x, y),
        (None, None) => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_std_ordering_and_equality() {
        let samples: [&[u8]; 12] = [
            b"",
            b"a",
            b"ab",
            b"abcdefg",
            b"abcdefgh",
            b"abcdefgh\0",
            b"abcdefghi",
            b"abcdefgz",
            b"k000000000000042",
            b"k000000000000043",
            b"k0000000000000420",
            &[0xff, 0, 0, 0, 0, 0, 0, 0, 1],
        ];
        for a in samples {
            for b in samples {
                assert_eq!(cmp(a, b), a.cmp(b), "{a:?} vs {b:?}");
                assert_eq!(eq(a, b), a == b, "{a:?} vs {b:?}");
            }
        }
        for a in samples {
            for b in samples {
                if prefix16(a) != prefix16(b) {
                    assert_eq!(prefix16(a).cmp(&prefix16(b)), a.cmp(b), "{a:?} vs {b:?}");
                }
            }
        }
        assert!(eq_opt(None, None));
        assert!(!eq_opt(Some(b"x"), None));
        assert!(eq_opt(Some(b"x"), Some(b"x")));
    }
}
