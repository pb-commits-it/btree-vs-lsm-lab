#!/usr/bin/env bash
# Build the zero-import wasm32 module, optimise it with wasm-opt, and enforce size/import gates.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

export PATH="${ROOT}/.toolchain/bin:${HOME}/.cargo/bin:${PATH}"

MAX_BYTES=$((320 * 1024))
TOOLCHAIN="${WASM_TOOLCHAIN:-+stable}"
RAW="${ROOT}/target/wasm32-unknown-unknown/release/storage_wasm.wasm"
OUT_DIR="${ROOT}/dist"
OUT="${OUT_DIR}/btree_lsm_lab.wasm"

"${ROOT}/scripts/install_toolchain.sh" wasm
WASM_OPT="${ROOT}/.toolchain/binaryen/bin/wasm-opt"

echo "==> cargo ${TOOLCHAIN} build --release --target wasm32-unknown-unknown -p storage-wasm"
cargo "${TOOLCHAIN}" build --release --locked --target wasm32-unknown-unknown -p storage-wasm

mkdir -p "${OUT_DIR}"
echo "==> wasm-opt -Oz --converge"
# Feature set rustc enables by default for wasm32-unknown-unknown (all supported by Node >= 22).
WASM_FEATURES=(
  --enable-bulk-memory --enable-bulk-memory-opt --enable-mutable-globals --enable-sign-ext
  --enable-nontrapping-float-to-int --enable-multivalue --enable-reference-types
)
"${WASM_OPT}" -Oz --converge "${WASM_FEATURES[@]}" --strip-debug --strip-producers \
  "${RAW}" -o "${OUT}.tmp"
mv -f "${OUT}.tmp" "${OUT}"

RAW_SIZE="$(wc -c < "${RAW}")"
SIZE="$(wc -c < "${OUT}")"
echo "raw cargo output: ${RAW_SIZE} bytes; optimised: ${SIZE} bytes (gate ${MAX_BYTES})"
if [ "${SIZE}" -gt "${MAX_BYTES}" ]; then
  echo "ERROR: ${OUT} is ${SIZE} bytes > ${MAX_BYTES} (320 KiB)" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is required for the import gate" >&2
  exit 1
fi
node --input-type=module - "${OUT}" <<'JS'
import { readFileSync } from "node:fs";
const path = process.argv[2];
const mod = new WebAssembly.Module(readFileSync(path));
const imports = WebAssembly.Module.imports(mod);
const exports = WebAssembly.Module.exports(mod).map((e) => e.name).sort();
console.log(`imports: ${imports.length}; exports: ${exports.join(", ")}`);
if (imports.length !== 0) {
  console.error("ERROR: module has host imports:", JSON.stringify(imports));
  process.exit(1);
}
JS

echo "build_wasm.sh: OK (${SIZE} bytes, 0 imports)"
