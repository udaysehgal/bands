#!/usr/bin/env bash
# Local validator: pm-AMM + Metaplex cloned from devnet, bands-margin preloaded.
set -euo pipefail
cd "$(dirname "$0")/.."
PID=$(solana-keygen pubkey programs/bands-margin/target/deploy/bands_margin-keypair.json)
exec solana-test-validator --reset --quiet --ledger .ledger --url https://api.devnet.solana.com \
  --clone-upgradeable-program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y \
  --clone-upgradeable-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s \
  --bpf-program "$PID" programs/bands-margin/target/deploy/bands_margin.so
