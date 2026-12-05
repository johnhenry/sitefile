#!/bin/sh
# Rebuild ../csp.wasm (needs the wasm32-unknown-unknown Rust target).
set -eu
cd "$(dirname "$0")"
cargo build --release --target wasm32-unknown-unknown --offline
cp target/wasm32-unknown-unknown/release/sitefile_attach_csp.wasm ../csp.wasm
echo "wrote ../csp.wasm"
