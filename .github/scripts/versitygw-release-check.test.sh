#!/usr/bin/env bash
# Deterministic tests for the upstream-release check; no GitHub API access is required.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/versitygw-release-check.sh"
work="$(mktemp -d /var/tmp/versitygw-release-check.XXXXXX)"
trap 'rm -rf "$work"' EXIT
failures=0

run_case() {
  local name="$1" want="$2" body="$3" latest="$4"
  local manifest="${work}/${name}.yaml"
  local got=0
  printf '%s\n' "$body" > "$manifest"
  VERSITYGW_LATEST_TAG="$latest" bash "$script" "$manifest" >/dev/null 2>&1 || got=$?
  if [ "$got" -eq "$want" ]; then
    echo "pass $name"
  else
    echo "FAIL $name: expected exit $want, got $got"
    failures=$((failures + 1))
  fi
}

digest1="sha256:1111111111111111111111111111111111111111111111111111111111111111"
digest2="sha256:2222222222222222222222222222222222222222222222222222222222222222"

run_case current 0 \
  "image: docker.io/versity/versitygw:v1.12.0@$digest1"$'\n'"image: docker.io/versity/versitygw:v1.12.0@$digest2" \
  v1.12.0
run_case behind 1 \
  "image: docker.io/versity/versitygw:v1.11.0@$digest1"$'\n'"image: docker.io/versity/versitygw:v1.11.0@$digest1" \
  v1.12.0
run_case inconsistent 1 \
  "image: docker.io/versity/versitygw:v1.12.0@$digest1"$'\n'"image: docker.io/versity/versitygw:v1.11.0@$digest2" \
  v1.12.0
run_case undigested 1 \
  "image: docker.io/versity/versitygw:v1.12.0" \
  v1.12.0

if [ "$failures" -ne 0 ]; then
  echo "$failures case(s) failed" >&2
  exit 1
fi
echo "all cases passed"
