#![forbid(unsafe_code)]

//! Page-accurate B+Tree vs Leveled/Tiered LSM storage amplification micro-kernels.

/// Physical page and SSTable data-block size in bytes.
pub const PAGE_SIZE: usize = 4096;

/// Crate API version string.
pub fn crate_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_size_is_4096() {
        assert_eq!(PAGE_SIZE, 4096);
        assert_eq!(crate_version(), "0.1.0");
    }
}
