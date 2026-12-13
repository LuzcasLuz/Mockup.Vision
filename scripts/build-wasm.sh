#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CRATE_DIR="$ROOT_DIR/crates/mockup-core"
OUT_DIR="$ROOT_DIR/public/wasm"

mkdir -p "$OUT_DIR"

echo "Building Rust mockup-core (wasm32-unknown-unknown, SIMD128)..."
RUSTFLAGS="-C target-feature=+simd128" cargo build \
  --manifest-path "$CRATE_DIR/Cargo.toml" \
  --target wasm32-unknown-unknown \
  --release

RAW_WASM="$CRATE_DIR/target/wasm32-unknown-unknown/release/mockup_core.wasm"
FINAL_WASM="$OUT_DIR/mockup_core.wasm"

if command -v wasm-opt >/dev/null 2>&1; then
  echo "Optimizing with wasm-opt -O3 (SIMD + bulk-memory)..."
  wasm-opt -O3 --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --strip-debug "$RAW_WASM" -o "$FINAL_WASM"
else
  cp "$RAW_WASM" "$FINAL_WASM"
fi

ls -lh "$FINAL_WASM"
echo "Done: $FINAL_WASM"
