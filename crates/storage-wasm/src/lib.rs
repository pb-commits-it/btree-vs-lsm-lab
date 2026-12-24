#![deny(unsafe_code)]

//! Zero-import WebAssembly C-ABI bridge for `storage-core`.

// SAFETY: `lab_page_size` is a pure symbol export with a unique `lab_` prefix
// compiled as a standalone cdylib for wasm32-unknown-unknown.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn lab_page_size() -> u32 {
    storage_core::PAGE_SIZE as u32
}
