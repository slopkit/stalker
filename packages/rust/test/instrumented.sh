#!/usr/bin/env bash
# The tests of packages/rust in an Instrumented Build, where the Sensor is on. `cargo test` alone
# skips those that need counters. Run inside `devenv shell`, which has llvm-profdata and llvm-cov:
#   packages/rust/test/instrumented.sh [cargo test args...]
set -euo pipefail
cd "$(dirname "$0")/.."
for tool in "${LLVM_PROFDATA:-llvm-profdata}" "${LLVM_COV:-llvm-cov}"; do
  command -v "$tool" >/dev/null || { echo "$tool is missing: run this inside \`devenv shell\`" >&2; exit 1; }
done
export RUSTFLAGS="${RUSTFLAGS:-} -C instrument-coverage"
# Build scripts and the test programs are instrumented too, and would write default_*.profraw files.
LLVM_PROFILE_FILE=/dev/null cargo test --target-dir target/coverage "$@"
