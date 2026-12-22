#!/usr/bin/env bash
# Run from a clean checkout of the candidate. This script and its records live
# in the later evidence commit. No install, network access or publication.
set -euo pipefail
harness=$(cd "$(dirname "$0")/../../.." && pwd -P)
pin=docs/measurements/REL-14-adr-072
records="$harness/$pin"
commit=$(git rev-parse HEAD)
tree=$(git rev-parse 'HEAD^{tree}')

stop() { echo "STOP: $1" >&2; exit 1; }
if [[ $# == 1 && ( $1 == --inputs || $1 == --workflow ) ]]; then
  mode=${1#--}
elif [[ $# == 2 && $1 == --artifacts && -d $2 ]]; then
  mode=artifacts
else
  echo 'Usage: bash verify.sh --workflow | --inputs | --artifacts DIRECTORY' >&2
  exit 2
fi

check_checkout() {
  local prefix status
  prefix=$(git rev-parse --show-prefix)
  [[ -z $prefix ]] || stop 'run from the candidate root'
  [[ $(git rev-parse HEAD) == "$commit" && $(git rev-parse 'HEAD^{tree}') == "$tree" ]] ||
    stop 'different commit or tree'
  status=$(git status --porcelain --untracked-files=all)
  [[ -z $status ]] || stop 'working tree has changes'
  printf 'ADR-072-HTTP-1 %s %s\n' "$commit" "$tree" | cmp -s - "$records/candidate.txt" ||
    stop 'different candidate or protocol'
  shasum -a 256 .github/workflows/ci.yml .npmrc package.json pnpm-workspace.yaml pnpm-lock.yaml \
    release/preview.json test/consumer/locks/*.json test/consumer/locks/*.yaml \
    test/consumer/public-surface.json NOTICE | cmp -s - "$records/inputs.sha256" || stop 'input mismatch'
}

check_checkout
[[ $(node -v) == v26.13.0 && $(pnpm --version) == 12.23.0 ]] || stop 'tool version mismatch'
if [[ $mode == workflow ]]; then
  # Only the five records may be added to the already frozen candidate.
  revision=$(git -C "$harness" rev-parse HEAD)
  [[ $(git -C "$harness" rev-list --parents -n1 HEAD) == "$revision $commit" ]] || stop 'wrong parent'
  changes=$(git -C "$harness" status --porcelain --untracked-files=all)
  [[ -z $changes ]] || stop 'dirty harness'
  pins=("$pin"/{archives.md,candidate.txt,distribution.cdx.json,inputs.sha256,peers.json})
  changes=$(git -C "$harness" diff --no-renames --name-status HEAD^ HEAD)
  [[ $changes == "$(printf 'A\t%s\n' "${pins[@]}")" ]] || stop 'unexpected harness changes'
  for path in "${pins[@]}"; do
    file=$harness/$path
    [[ -s $file && ! -L $file ]] || stop 'invalid pin'
  done
elif [[ $mode == artifacts ]]; then
  [[ -f node_modules/typescript/package.json ]] || stop 'install the frozen workspace before checking artifacts'
  cmp -s "$records/archives.md" "$2/checked.txt" || stop 'different distribution summary'
  for profile in standard postgres; do
    cmp -s "$records/distribution.cdx.json" "$2/$profile/distribution.cdx.json" || stop 'different SBOM'
    cmp -s NOTICE "$2/$profile/NOTICE" || stop 'different NOTICE'
  done
  # Rebuild the summary from both reports and inspect both sets of saved files.
  node scripts/reconcile-preview.mjs "$2" --template >/dev/null
fi
check_checkout
echo "REL-14 $mode verified for $commit"
