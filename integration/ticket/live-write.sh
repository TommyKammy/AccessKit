#!/usr/bin/env bash
# Compatibility entry point until V2-25 moves the comparison workflow.
set -euo pipefail
exec bash "$(dirname "$0")/../../test/integration/live-write.sh" "$@"
