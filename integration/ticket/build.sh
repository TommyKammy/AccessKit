#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../v2"
node --input-type=module - "$@" <<'JS'
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract, stripAkMeta } from '@accesskit/contract';
import { build } from '../integration/ticket/build.mjs';
build({ Type, akField, defineResourceContract, stripAkMeta });
JS
