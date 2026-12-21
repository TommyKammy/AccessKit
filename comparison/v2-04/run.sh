#!/usr/bin/env bash
set -euo pipefail
# Resolve v2's pinned test loader and packages from its own workspace.
cd "$(dirname "$0")/../../v2"
node --import tsx --input-type=module <<'JS'
import { generateKeyPair } from 'jose';
import { JwtContextFactory } from '@accesskit/contract';
import { ShadowModeWrapper } from '@accesskit/enforce';
import { run } from '../comparison/v2-04/compare.mjs';
await run({ JwtContextFactory, ShadowModeWrapper, keys: await generateKeyPair('EdDSA') });
JS
