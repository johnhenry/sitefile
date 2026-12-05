#!/bin/sh
# Rebuild ../probe.wasm (needs the wasm32-unknown-unknown Rust target).
set -eu
cd "$(dirname "$0")"
cargo build --release --target wasm32-unknown-unknown --offline
cp target/wasm32-unknown-unknown/release/sitefile_attach_probe.wasm ../probe.wasm
echo "wrote ../probe.wasm"
