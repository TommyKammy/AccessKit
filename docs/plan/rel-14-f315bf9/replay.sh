#!/usr/bin/env bash
# Run in a clean checkout of the fixed product. Write only to a temporary copy.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
[[ $# == 1 && -d $1 ]] || { echo "Usage: bash replay.sh EVIDENCE_DIRECTORY" >&2; exit 2; }
evidence=$(cd "$1" && pwd -P)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
bash "$here/verify.sh" --inputs
for file in report.json decision.json samples.log gate.json; do
  cp "$evidence/$file" "$work/$file"
done
(cd "$work" && shasum -a 256 -c "$here/../../measurements/REL-14-f315bf9-evidence.sha256")
# Recreate all three derived files from the hashed report, never from the ZIP metadata.
for file in decision.json samples.log gate.json; do
  mv "$work/$file" "$work/$file.saved"
done
primary=0
node scripts/check-measurements.mjs "$work/report.json" > "$work/decision.json" || primary=$?
cmp "$work/decision.json.saved" "$work/decision.json"
result=0
python3 -B "$here/../rel-11/check_samples.py" "$work" --workflow \
  "$(git rev-parse HEAD)" 01ced957472e07a71d675008754bc460a90b16e8 51027282039 "$primary" \
  > "$work/samples.log" || result=$?
cmp "$work/samples.log.saved" "$work/samples.log"
cmp "$work/gate.json.saved" "$work/gate.json"
bash "$here/verify.sh" --inputs
cat "$work/samples.log"
exit "$result"
