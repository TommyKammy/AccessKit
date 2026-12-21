#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
pnpm exec tsc -b packages/contract
node integration/ticket/build.mjs "$@"
