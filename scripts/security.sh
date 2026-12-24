#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

export PATH="${ROOT}/.toolchain/bin:${HOME}/.cargo/bin:${PATH}"

"${ROOT}/scripts/install_toolchain.sh" security

echo "==> gitleaks dir"
gitleaks dir --config "${ROOT}/.gitleaks.toml" --redact --exit-code 1 --no-banner "${ROOT}"

echo "==> gitleaks git"
gitleaks git --config "${ROOT}/.gitleaks.toml" --redact --exit-code 1 --no-banner "${ROOT}"

echo "==> cargo-audit"
cargo-audit audit --deny warnings

if [ -f "${ROOT}/web/package-lock.json" ]; then
  echo "==> npm audit (production dependencies)"
  npm audit --prefix "${ROOT}/web" --omit=dev --audit-level=high
  echo "==> npm audit (all dependencies)"
  npm audit --prefix "${ROOT}/web" --audit-level=high
fi

echo "security.sh: ALL CHECKS PASSED"
