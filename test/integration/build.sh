#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
pnpm exec tsc -b packages/contract
node examples/reference-host/build-ticket.mjs "$@"
