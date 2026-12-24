#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

export PATH="${ROOT}/.toolchain/bin:${HOME}/.cargo/bin:${PATH}"

if [ -d "${ROOT}/.github/workflows" ]; then
  echo "ERROR: .github/workflows must not exist" >&2
  exit 1
fi

echo "==> Hygiene checks: forbid unsafe in storage-core"
if ! grep -q '^#!\[forbid(unsafe_code)\]' "${ROOT}/crates/storage-core/src/lib.rs"; then
  echo "ERROR: crates/storage-core/src/lib.rs must declare #![forbid(unsafe_code)]" >&2
  exit 1
fi
if grep -rnE '\bunsafe\s*(\{|fn\b|impl\b|trait\b|extern\b)' "${ROOT}/crates/storage-core/src"; then
  echo "ERROR: unsafe code found in crates/storage-core/src" >&2
  exit 1
fi
if grep -rnE '\b(HashMap|HashSet)\b' "${ROOT}/crates/storage-core/src" "${ROOT}/crates/storage-wasm/src"; then
  echo "ERROR: HashMap/HashSet disallowed; use BTreeMap/BTreeSet for cross-target determinism" >&2
  exit 1
fi

if [ -d "${ROOT}/web/src" ]; then
  echo "==> Hygiene checks: no forbidden DOM sinks in web/src"
  if grep -rnE '\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval|Function)\b' "${ROOT}/web/src"; then
    echo "ERROR: forbidden DOM/eval sink found in web/src" >&2
    exit 1
  fi
fi

run_rust_checks() {
  local tc="$1"
  echo "==> Rust format check (${tc})"
  cargo "${tc}" fmt --all -- --check

  echo "==> Rust clippy (${tc})"
  cargo "${tc}" clippy --workspace --all-targets --locked -- -D warnings

  echo "==> Rust workspace tests (${tc})"
  cargo "${tc}" test --workspace --locked

  echo "==> Rust wasm32-unknown-unknown release build (${tc})"
  cargo "${tc}" build -p storage-wasm --target wasm32-unknown-unknown --release --locked
}

if ! command -v rustup >/dev/null 2>&1; then
  echo "ERROR: rustup is required for MSRV 1.85.0 + stable verification" >&2
  exit 1
fi

if ! rustup toolchain list | grep -q '^1\.85\.0'; then
  echo "ERROR: pinned MSRV toolchain 1.85.0 is not installed" >&2
  exit 1
fi

if ! rustup toolchain list | grep -q '^stable'; then
  echo "ERROR: stable Rust toolchain is not installed" >&2
  exit 1
fi

run_rust_checks "+1.85.0"
run_rust_checks "+stable"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node >= 22 is required for the wasm32 parity harness" >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "ERROR: node >= 22 is required (found $(node --version))" >&2
  exit 1
fi

echo "==> wasm32 build + wasm-opt + size/import gates"
"${ROOT}/scripts/build_wasm.sh"

echo "==> README plates are up to date with the module (tools/generate_plates.mjs --check)"
node "${ROOT}/tools/generate_plates.mjs" --check

echo "==> wasm32 headless parity, fuzzing and memory stress"
node "${ROOT}/tools/test_wasm_headless.mjs"

# Same discovery as the browser tests (tools/cdp_helper.mjs findChrome): CHROME_BIN, then the
# standard google-chrome / chromium install paths.
if ! CHROME_PATH="$(node "${ROOT}/tools/cdp_helper.mjs" --chrome-path)"; then
  echo "ERROR: Chrome or Chromium is required for the UI gate (install it or set CHROME_BIN)" >&2
  exit 1
fi
echo "==> UI browser: ${CHROME_PATH}"
export CHROME_BIN="${CHROME_PATH}"

echo "==> UI: npm ci (web/, pinned devDependencies, no install scripts)"
env -u NODE_ENV npm --prefix "${ROOT}/web" ci --include=dev --ignore-scripts --no-audit --no-fund

echo "==> UI: engine client worker lifecycle (tools/test_lab_client.mjs)"
node "${ROOT}/tools/test_lab_client.mjs"

echo "==> UI: TypeScript strict type check"
env -u NODE_ENV npm --prefix "${ROOT}/web" run typecheck

echo "==> UI: build web/dist (WASM embedded in lab_worker.js and lab_page.js, not app.js)"
env -u NODE_ENV npm --prefix "${ROOT}/web" run build

echo "==> Reports name the artifacts this build produces (tools/check_artifacts.mjs)"
node "${ROOT}/tools/check_artifacts.mjs"
echo "==> The artifact check validates each recorded served file (tools/test_check_artifacts.mjs)"
node "${ROOT}/tools/test_check_artifacts.mjs"

echo "==> UI: headless Chrome DOM, CSP, layout, keyboard and axe-core gate"
node "${ROOT}/tools/test_wasm_dom.mjs" "${ROOT}/web/dist"

echo "==> UI: user scenarios (workloads, inspectors, mixer, seed URL, ledger export, method drawer)"
node "${ROOT}/tools/test_ui_scenarios.mjs" "${ROOT}/web/dist"

echo "==> UI: 12 states (6 sizes x 2 themes) and the README plates (fonts, >= 8% text headroom)"
node "${ROOT}/tools/verify_ui_cdp.mjs" "${ROOT}/target/ui-verify" "${ROOT}/web/dist"

echo "verify.sh: ALL CHECKS PASSED"
