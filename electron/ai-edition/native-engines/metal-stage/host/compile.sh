#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_BIN="${1:-$SCRIPT_DIR/metal-stage-render}"
mkdir -p "$(dirname "$OUT_BIN")"
clang++ -std=c++17 -ObjC++ -O2 -fobjc-arc \
  "$SCRIPT_DIR/render.mm" \
  -framework Metal \
  -framework Foundation \
  -framework CoreGraphics \
  -framework ImageIO \
  -o "$OUT_BIN"
echo "$OUT_BIN"
