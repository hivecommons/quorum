#!/usr/bin/env bash
# Deterministic tests for the raw-manifest pin freshness check; no network access and no
# GitHub API calls: every lookup the script performs is fed through its test-only env
# overrides with fixture data. The `current` fixture deliberately includes 17.9-alpine and
# 8.2.0-alpine upstream tags, so a lexical (instead of version) sort or a series regex that
# leaked the pinned major would fail it.
#
# Each case sets the PIN_* / LOOKUP_* globals it wants to differ from the all-current
# fixture and calls scenario; scenario clears them again so no case inherits another's
# fixture (a stray inheritance would make the expect-zero cases fail, not pass vacuously).
set -uo pipefail

script="$(cd "$(dirname "$0")" && pwd)/image-pin-freshness-check.sh"
work="$(mktemp -d /var/tmp/image-pin-freshness-check.XXXXXX)"
trap 'rm -rf "$work"' EXIT
failures=0

d() { # a 64-hex sha256 with every byte set to the hex digit <n>
  local i out=""
  for ((i = 0; i < 64; i++)); do out+="$1"; done
  printf 'sha256:%s' "$out"
}
D_VERSITYGW="$(d 1)"
D_KOKORO_GPU="$(d 2)"
D_KOKORO_CPU="$(d 3)"
D_SEARXNG="$(d 4)"
D_SLIM="$(d 5)"
D_ALPINE="$(d 6)"
D_POSTGRES="$(d 7)"
D_VALKEY="$(d 8)"

# The tags page the searxng check consumes: the pinned build sits 12 days behind the newest.
SEARXNG_JSON='{"results":[
  {"name":"latest","tag_last_pushed":"2027-01-01T16:46:57Z"},
  {"name":"2027.1.1-d2cb973ba","tag_last_pushed":"2026-12-20T00:00:00Z"}
]}'
# A tags page whose newest entry is 27 days ahead of the pinned build.
SEARXNG_JSON_OLD='{"results":[
  {"name":"latest","tag_last_pushed":"2027-01-01T16:46:57Z"},
  {"name":"2026.12.05-abcdef123","tag_last_pushed":"2026-12-05T00:00:00Z"}
]}'
# A tags page whose timestamps are garbage: the lag arithmetic must fail closed on them,
# not parse the empty epoch as a unary minus and pass the window.
SEARXNG_JSON_GARBAGE='{"results":[
  {"name":"latest","tag_last_pushed":"not-a-timestamp"},
  {"name":"2027.1.1-d2cb973ba","tag_last_pushed":"2026-12-20T00:00:00Z"}
]}'
# Hub timestamps may carry fractional seconds; the shape check must accept them.
SEARXNG_JSON_FRACTIONAL='{"results":[
  {"name":"latest","tag_last_pushed":"2027-01-01T16:46:57.694827Z"},
  {"name":"2027.1.1-d2cb973ba","tag_last_pushed":"2026-12-20T00:00:00.123456Z"}
]}'
POSTGRES_LIST="$(printf '%s\n' 17.6-alpine 17.9-alpine 17.10-alpine 17.11-alpine 17.12-alpine 18.1-alpine)"
VALKEY_LIST="$(printf '%s\n' 8.1.9-alpine 8.1.12-alpine 8.1.13-alpine 8.2.0-alpine)"

write_tree() { # the all-current pin tree, with PIN_* overrides where a case set them
  mkdir -p "$work/deploy/base" "$work/deploy/hive-oke" "$work/deploy/selfhost" "$work/deploy/lke"
  # versitygw.yaml pins the image at two sites, like the real manifest, so a case can
  # unpin one site beside a pinned one.
  printf 'image: %s\nimage: %s\n' \
    "${PIN_VERSITYGW:-docker.io/versity/versitygw:v1.12.0@${D_VERSITYGW}}" \
    "${PIN_VERSITYGW_SITE2:-${PIN_VERSITYGW:-docker.io/versity/versitygw:v1.12.0@${D_VERSITYGW}}}" \
    >"$work/deploy/base/versitygw.yaml"
  printf 'image: %s\n' "${PIN_KOKORO_GPU:-ghcr.io/remsky/kokoro-fastapi-gpu:v0.12.0@${D_KOKORO_GPU}}" \
    >"$work/deploy/base/tts.yaml"
  printf 'image: %s\n' "${PIN_KOKORO_CPU:-ghcr.io/remsky/kokoro-fastapi-cpu:v0.12.0@${D_KOKORO_CPU}}" \
    >"$work/deploy/hive-oke/tts-cpu.yaml"
  printf 'image: %s\n' "${PIN_COMPOSE:-ghcr.io/remsky/kokoro-fastapi-cpu:v0.12.0@${D_KOKORO_CPU}}" \
    >"$work/deploy/selfhost/docker-compose.yml"
  printf 'image: %s\n' "${PIN_SEARXNG:-docker.io/searxng/searxng:2027.1.1-d2cb973ba@${D_SEARXNG}}" \
    >"$work/deploy/base/searxng.yaml"
  printf 'PY_IMAGE=docker.io/library/python:3.12-slim@%s\n' "${PIN_SLIM:-$D_SLIM}" \
    >"$work/deploy/base/smoke.sh"
  printf 'image: docker.io/python:3.12-alpine@%s\n' "${PIN_ALPINE:-$D_ALPINE}" \
    >"$work/deploy/lke/retention.yaml"
  printf 'image: %s\nimage: %s\n' \
    "${PIN_POSTGRES:-docker.io/library/postgres:17.12-alpine@${D_POSTGRES}}" \
    "${PIN_VALKEY:-docker.io/valkey/valkey:8.1.13-alpine@${D_VALKEY}}" \
    >"$work/deploy/base/values.yaml"
}

scenario() { # <name> <expected exit>: rebuild the tree, run the check, compare, reset
  local name="$1" want="$2" got=0
  rm -rf "$work"
  write_tree
  env \
    VERSITYGW_LATEST_TAG="${LOOKUP_VERSITYGW:-v1.12.0}" \
    KOKORO_LATEST_TAG="${LOOKUP_KOKORO:-v0.12.0}" \
    SEARXNG_TAGS_JSON="${LOOKUP_SEARXNG_JSON:-$SEARXNG_JSON}" \
    SEARXNG_MAX_LAG_DAYS="${LOOKUP_SEARXNG_MAX_LAG:-14}" \
    PYTHON_SLIM_INDEX_DIGEST="${LOOKUP_SLIM_DIGEST:-$D_SLIM}" \
    PYTHON_ALPINE_INDEX_DIGEST="${LOOKUP_ALPINE_DIGEST:-$D_ALPINE}" \
    POSTGRES_TAGS="${LOOKUP_POSTGRES_TAGS:-$POSTGRES_LIST}" \
    VALKEY_TAGS="${LOOKUP_VALKEY_TAGS:-$VALKEY_LIST}" \
    bash "$script" "$work" >"$work/out.log" 2>&1 || got=$?
  if [ "$got" -eq "$want" ]; then
    echo "pass $name"
  else
    echo "FAIL $name: expected exit $want, got $got"
    sed 's/^/    /' "$work/out.log"
    failures=$((failures + 1))
  fi
  unset PIN_VERSITYGW PIN_VERSITYGW_SITE2 PIN_KOKORO_GPU PIN_KOKORO_CPU PIN_COMPOSE \
    PIN_SEARXNG PIN_SLIM PIN_ALPINE PIN_POSTGRES PIN_VALKEY
  unset LOOKUP_VERSITYGW LOOKUP_KOKORO LOOKUP_SEARXNG_JSON LOOKUP_SEARXNG_MAX_LAG \
    LOOKUP_SLIM_DIGEST LOOKUP_ALPINE_DIGEST LOOKUP_POSTGRES_TAGS LOOKUP_VALKEY_TAGS
}

# Every pin current (searxng 12 days behind the newest build, within the 14-day window).
scenario current 0

# versitygw: behind, unpinned, one unpinned site beside a pinned one, and a garbage
# latest-release lookup.
PIN_VERSITYGW="docker.io/versity/versitygw:v1.11.0@$D_VERSITYGW" scenario versitygw-behind 1
PIN_VERSITYGW="docker.io/versity/versitygw:v1.12.0" scenario versitygw-undigested 1
PIN_VERSITYGW_SITE2="docker.io/versity/versitygw:v1.12.0" scenario versitygw-one-site-unpinned 1
LOOKUP_VERSITYGW="not-a-tag" scenario versitygw-lookup-garbage 1

# kokoro-fastapi: behind on both tiers, the self-host compose file disagreeing with
# the cluster tier, and one of the CPU sites losing its digest.
PIN_KOKORO_GPU="ghcr.io/remsky/kokoro-fastapi-gpu:v0.11.1@$D_KOKORO_GPU" \
PIN_KOKORO_CPU="ghcr.io/remsky/kokoro-fastapi-cpu:v0.11.1@$D_KOKORO_CPU" \
PIN_COMPOSE="ghcr.io/remsky/kokoro-fastapi-cpu:v0.11.1@$D_KOKORO_CPU" \
  scenario kokoro-behind 1
PIN_COMPOSE="ghcr.io/remsky/kokoro-fastapi-cpu:v0.11.0@$D_KOKORO_CPU" scenario kokoro-sites-disagree 1
PIN_COMPOSE="ghcr.io/remsky/kokoro-fastapi-cpu:v0.12.0" scenario kokoro-one-site-unpinned 1

# searxng: past the lag window, a pinned build missing from the tags page, garbage
# push timestamps failing closed, and fractional-second timestamps passing.
PIN_SEARXNG="docker.io/searxng/searxng:2026.12.05-abcdef123@$D_SEARXNG" \
LOOKUP_SEARXNG_JSON="$SEARXNG_JSON_OLD" \
  scenario searxng-beyond-lag 1
PIN_SEARXNG="docker.io/searxng/searxng:2026.11.15-2d500cb6b@$D_SEARXNG" \
  scenario searxng-missing-from-tags-page 1
LOOKUP_SEARXNG_JSON="$SEARXNG_JSON_GARBAGE" scenario searxng-garbage-timestamp 1
LOOKUP_SEARXNG_JSON="$SEARXNG_JSON_FRACTIONAL" scenario searxng-fractional-timestamps 0

# python bases: a stale digest on either side.
LOOKUP_SLIM_DIGEST="$(d 9)" scenario python-slim-stale 1
PIN_ALPINE="$(d 9)" scenario python-alpine-stale 1

# postgres and valkey: behind their series, and a pin whose series cannot be derived.
PIN_POSTGRES="docker.io/library/postgres:17.11-alpine@$D_POSTGRES" scenario postgres-behind 1
PIN_VALKEY="docker.io/valkey/valkey:8.1.12-alpine@$D_VALKEY" scenario valkey-behind 1
PIN_POSTGRES="docker.io/library/postgres:17-alpine@$D_POSTGRES" scenario postgres-series-underivable 1

if [ "$failures" -ne 0 ]; then
  echo "$failures case(s) failed" >&2
  exit 1
fi
echo "all cases passed"
