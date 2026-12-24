#![forbid(unsafe_code)]

//! Page-accurate B+Tree vs Leveled/Tiered LSM storage amplification micro-kernels.

pub mod btree;
pub mod buffer_pool;
pub mod filter;
pub mod lsm;
pub mod model;
pub mod rng;
pub mod sim;
pub mod sstable;
pub mod workload;

pub use model::{
    EngineKind, FilterKind, IoStats, KeyDistribution, LabConfig, LabError, LabRunResult,
    PresetMeta, UnderflowPolicy, PAGE_SIZE,
};
pub use sim::{run_single_engine_fast, run_three_engines, run_three_engines_on_ops};
pub use workload::{generate_workload, list_presets, preset_by_slug};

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
