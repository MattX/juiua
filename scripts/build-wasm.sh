#!/usr/bin/env bash
# Build the wasm engine into web/src/wasm.
# Requires: rustup target add wasm32-unknown-unknown
#           cargo install wasm-bindgen-cli --version 0.2.108   (must match Cargo.lock)
# Optional: wasm-opt (binaryen) on PATH to shrink the output.
set -euo pipefail
cd "$(dirname "$0")/.."
profile="${PROFILE:-release}"
cargo build -p notebook-wasm --target wasm32-unknown-unknown --profile "$profile"
out=web/src/wasm
rm -rf "$out"
wasm-bindgen --target web --out-dir "$out" \
  "target/wasm32-unknown-unknown/$profile/notebook_wasm.wasm"
if command -v wasm-opt >/dev/null; then
  wasm-opt -O2 --enable-bulk-memory --enable-nontrapping-float-to-int \
    "$out/notebook_wasm_bg.wasm" -o "$out/notebook_wasm_bg.wasm"
fi
ls -lh "$out"
