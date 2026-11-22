#!/bin/sh
# Development loop for Lain I/O Desktop: web export → embed in the Tauri binary → run.
# lain-server runs from source (npx tsx server/index.ts) in debug builds, so server changes need
# only a restart. Output (lain-server and the window's console) goes to /tmp/lainapp.log.
set -e
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
pkill -f "target/debug/lain-io-desktop" 2>/dev/null || true
pkill -f "tsx server/index.ts" 2>/dev/null || true
npx expo export -p web --output-dir desktop/web-dist > /tmp/lainweb.log 2>&1 || { tail -20 /tmp/lainweb.log; exit 1; }
touch desktop/src-tauri/src/lib.rs
(cd desktop/src-tauri && cargo build 2>&1 | grep -E "^error|error\[|warning: unused" -A5 || true)
(cd desktop/src-tauri && LAIN_DEV_SERVER=1 nohup ./target/debug/lain-io-desktop > /tmp/lainapp.log 2>&1 &)
echo "started; log: /tmp/lainapp.log"
