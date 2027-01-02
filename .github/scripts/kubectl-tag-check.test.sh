#!/usr/bin/env bash
# Deterministic tests for the alpine/kubectl tag check; no Docker Hub access is required.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/kubectl-tag-check.sh"
work="$(mktemp -d /var/tmp/kubectl-tag-check.XXXXXX)"
trap 'rm -rf "$work"' EXIT
failures=0

run_case() {
  local name="$1" want="$2" body="$3" tags="$4" max_minor="${5:-37}"
  local manifest="${work}/${name}.yaml"
  local got=0
  printf '%s\n' "$body" > "$manifest"
  KUBECTL_TAGS="$tags" KUBECTL_MAX_MINOR="$max_minor" bash "$script" "$manifest" >/dev/null 2>&1 || got=$?
  if [ "$got" -eq "$want" ]; then
    echo "pass $name"
  else
    echo "FAIL $name: expected exit $want, got $got"
    failures=$((failures + 1))
  fi
}

digest1="sha256:1111111111111111111111111111111111111111111111111111111111111111"
digest2="sha256:2222222222222222222222222222222222222222222222222222222222222222"

# Current: pinned to the newest tag of the newest in-skew line; 1.38.0 is out of skew.
run_case current 0 \
  "image: docker.io/alpine/kubectl:1.37.4@$digest1" \
  $'1.36.4\n1.37.0\n1.37.4\n1.38.0\nlatest'
# A newer patch of the pinned line exists.
run_case behind-in-line 1 \
  "image: docker.io/alpine/kubectl:1.37.3@$digest1" \
  $'1.37.3\n1.37.4'
# A newer line became available inside the skew window.
run_case newer-in-skew-line 1 \
  "image: docker.io/alpine/kubectl:1.36.4@$digest1" \
  $'1.36.4\n1.37.0'
# The skew ceiling rose (cluster moved a minor) and the pin has not followed.
run_case max-minor-raised 1 \
  "image: docker.io/alpine/kubectl:1.37.4@$digest1" \
  $'1.37.4\n1.38.0' \
  38
run_case inconsistent 1 \
  "image: docker.io/alpine/kubectl:1.37.4@$digest1"$'\n'"image: docker.io/alpine/kubectl:1.36.4@$digest2" \
  $'1.36.4\n1.37.4'
run_case undigested 1 \
  "image: docker.io/alpine/kubectl:1.37.4" \
  $'1.37.4'
run_case unpinned-tag 1 \
  "image: docker.io/alpine/kubectl:latest" \
  $'1.37.4'

if [ "$failures" -ne 0 ]; then
  echo "$failures case(s) failed" >&2
  exit 1
fi
echo "all cases passed"
