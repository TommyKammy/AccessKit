#!/usr/bin/env bash
# Run from a clean checkout of the candidate. This script and its records live
# in the later evidence commit. No install, network access or publication.
set -euo pipefail
records=$(cd "$(dirname "$0")/../../measurements" && pwd -P)
commit=f315bf90c02e9fa1f1e99c172379f5e7e466b26f
tree=d45193f67e94ba31685472a7f04a872f35fcba39

stop() { echo "STOP: $1" >&2; exit 1; }
if [[ $# == 1 && $1 == --inputs ]]; then
  mode=inputs
elif [[ $# == 2 && $1 == --artifacts && -d $2 ]]; then
  mode=artifacts
else
  echo 'Usage: bash verify.sh --inputs | --artifacts REL_07_DIRECTORY' >&2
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
  shasum -a 256 -c "$records/REL-14-f315bf9-inputs.sha256" >/dev/null || stop 'input mismatch'
}

check_checkout
[[ $(node -v) == v26.13.0 && $(pnpm --version) == 12.23.0 ]] || stop 'tool version mismatch'
if [[ $mode == artifacts ]]; then
  [[ -f node_modules/typescript/package.json ]] || stop 'install the frozen workspace before checking artifacts'
  cmp -s "$records/REL-14-f315bf9-archives.md" "$2/checked.txt" || stop 'different distribution summary'
  for profile in standard postgres; do
    cmp -s "$records/REL-14-f315bf9-distribution.cdx.json" "$2/$profile/distribution.cdx.json" || stop 'different SBOM'
    cmp -s NOTICE "$2/$profile/NOTICE" || stop 'different NOTICE'
  done
  # Rebuild the summary from both reports and inspect both sets of saved files.
  node scripts/reconcile-preview.mjs "$2" --template >/dev/null
fi
check_checkout
echo "REL-14 $mode verified for $commit"
