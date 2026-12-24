#![forbid(unsafe_code)]

//! Native parity oracle: prints `<slug> <digest_sha256>` for every production preset.

use std::process::ExitCode;

fn main() -> ExitCode {
    let mut failed = false;
    for preset in storage_core::list_presets() {
        match storage_core::run_three_engines(&preset.config) {
            Ok(result) => println!("{} {}", preset.slug, result.digest_sha256),
            Err(e) => {
                eprintln!("{}: {e}", preset.slug);
                failed = true;
            }
        }
    }
    if failed {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}
