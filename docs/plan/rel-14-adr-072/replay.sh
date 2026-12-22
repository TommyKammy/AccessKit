#!/usr/bin/env bash
# Run in a clean checkout of the fixed product. Write only to a temporary copy.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
[[ $# == 3 && -d $1 && $2 =~ ^[1-9][0-9]*$ && -f $3 ]] || { echo "Usage: bash replay.sh EVIDENCE_DIRECTORY ACTIONS_RUN_ID SHA256_FILE" >&2; exit 2; }
run=$2
manifest=$(cd "$(dirname "$3")" && pwd -P)/$(basename "$3")
evidence=$(cd "$1" && pwd -P)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
bash "$here/verify.sh" --workflow
for file in report.json decision.json samples.log gate.json; do
  cp "$evidence/$file" "$work/$file"
done
(cd "$work" && shasum -a 256 report.json decision.json samples.log gate.json | cmp - "$manifest")
# Recreate all three derived files from the hashed report, never from the ZIP metadata.
for file in decision.json samples.log gate.json; do
  mv "$work/$file" "$work/$file.saved"
done
primary=0
node scripts/check-measurements.mjs --adr-072 "$work/report.json" > "$work/decision.json" || primary=$?
cmp "$work/decision.json.saved" "$work/decision.json"
result=0
python3 -B "$here/../rel-11/check_samples.py" "$work" --workflow-072 \
  "$(git rev-parse HEAD)" "$(git -C "$here" rev-parse HEAD)" "$run" "$primary" \
  > "$work/samples.log" || result=$?
cmp "$work/samples.log.saved" "$work/samples.log"
cmp "$work/gate.json.saved" "$work/gate.json"
bash "$here/verify.sh" --workflow
cat "$work/samples.log"
exit "$result"
