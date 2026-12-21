#!/usr/bin/env bash
# Recover the original Option D baseline and its decision tests from the merged snapshot.
# Offline only. No host, container, benchmark, or publication. Requires local Git history.
set -euo pipefail
cd "$(dirname "$0")/../../.."
rev=e35bfe8eca8f51d578731d7ff16960611267d0d8
workflow=.github/workflows/accesskit-v2.yml
test "$(git rev-parse "$rev:v2")" = f3effb2afb53fb8b5b4fbfd26b78392bfaff5a25
test "$(git rev-parse "$rev:$workflow")" = 96497de17592897f169b5e02574ac0467ddd5457
test "$(node -v)" = v22.12.0
test "$(pnpm -v)" = 12.23.0
unset DATABASE_URL RUN_LIVE_PRESIDIO
restore=$(mktemp -d)
trap 'rm -rf -- "$restore"' EXIT
git archive "$rev" -- v2 "$workflow" | tar -xf - -C "$restore"
cd "$restore/v2"
pnpm install --offline --frozen-lockfile --ignore-scripts
node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { identifyCandidate } from './scripts/candidate.ts';
assert.deepEqual(identifyCandidate(), {
  source: '16eb5bf6429bba45c7cdd56e71fc093f181a7f210f2c08a63d4bd3ec6e896662',
  lock: '5c8d9b779c58109d21d112cfdeb68fd72d4d9418c4b9cd27cc0fdd2b4d6485ad',
});
assert.equal(createHash('sha256').update(readFileSync('test/consumer/consumer-lock.yaml')).digest('hex'),
  '903e2aaf0a4733389249cf3dac9211fd3a534ab6db92ee2ea1dfad297d9767a8');
JS
pnpm run typecheck
node --import tsx --test test/scripts/*.test.ts
