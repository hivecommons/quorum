#!/usr/bin/env bash
# image-pin-freshness-check: fails when a digest-pinned image outside a Dockerfile — a raw
# YAML manifest, a Helm values file or a shell heredoc, none of which Dependabot watches —
# lags its upstream, so the failed scheduled run is the alert. Generalizes the versitygw-only
# release check (#573): the same silent drift needed manual catches for versitygw (#570) and
# postgres (#562) before any check existed.
#
# Pin sites and their upstream oracle:
#   versitygw           deploy/base/versitygw.yaml                GitHub latest release
#   kokoro-fastapi      deploy/base/tts.yaml (GPU),               GitHub latest release
#                       deploy/hive-oke/tts-cpu.yaml (CPU),
#                       deploy/selfhost/docker-compose.yml (CPU)
#   searxng             deploy/base/searxng.yaml                  Docker Hub newest build
#   python:3.12-slim    deploy/base/smoke.sh                      Docker Hub tag's index digest
#   python:3.12-alpine  deploy/lke/retention.yaml                 Docker Hub tag's index digest
#   postgres, valkey    deploy/base/values.yaml                   newest tag of the pinned series
#
# The python base tags are stable names whose digest moves with every OS-layer security
# rebuild, so those pins must carry the tag's current index digest. postgres and valkey
# must sit on the newest tag of the pinned major/minor series (17.12-alpine tracks
# 17.x-alpine, 8.1.13-alpine tracks 8.1.x-alpine): a major bump stays a human decision.
# searxng publishes near-daily builds, so demanding the exact newest build would keep the
# check permanently red; it fails once the pin is more than SEARXNG_MAX_LAG_DAYS (default
# 14) behind the newest build.
#
# Usage: image-pin-freshness-check.sh [repo root, default .]
# Test-only overrides (see image-pin-freshness-check.test.sh): VERSITYGW_LATEST_TAG,
# KOKORO_LATEST_TAG, SEARXNG_TAGS_JSON, SEARXNG_MAX_LAG_DAYS, PYTHON_SLIM_INDEX_DIGEST,
# PYTHON_ALPINE_INDEX_DIGEST, POSTGRES_TAGS, VALKEY_TAGS.
set -uo pipefail

root="${1:-.}"
failed=0
# The tag the last successful pinned_tag call found; a global because the result must
# survive the call itself (command substitutions would swallow the failure bookkeeping).
PIN_TAG=""

ok() {
  printf 'OK %s\n' "$*"
}
stale() {
  printf 'STALE %s\n' "$*"
  failed=1
}

# ── registry and Hub lookups (each with a test-only env override at the call site) ──

github_latest() { # <owner/repo>: the latest release's tag name
  gh api "repos/$1/releases/latest" --jq .tag_name 2>/dev/null || true
}

docker_hub_index_digest() { # <repo> <tag>: the index digest the tag resolves to today
  local token
  token="$(curl -sS -m 30 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:${1}:pull" |
    jq -r .token)"
  curl -sS -m 30 -o /dev/null -D - -H "Authorization: Bearer ${token}" \
    -H "Accept: application/vnd.oci.image.index.v1+json" \
    -H "Accept: application/vnd.docker.distribution.manifest.list.v2+json" \
    "https://registry-1.docker.io/v2/${1}/manifests/${2}" |
    tr -d '\r' | awk 'tolower($1)=="docker-content-digest:"{print $2}'
}

docker_hub_newest_tags() { # <repo>: the Hub API's newest tags page, with push timestamps
  curl -sS -m 30 "https://hub.docker.com/v2/repositories/${1}/tags?page_size=100"
}

docker_hub_tag_names() { # <repo>: every tag name the registry holds, one per line
  local token
  token="$(curl -sS -m 30 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:${1}:pull" |
    jq -r .token)"
  curl -sS -m 60 -H "Authorization: Bearer ${token}" "https://registry-1.docker.io/v2/${1}/tags/list" |
    jq -r '.tags[]?'
}

# ── pin extraction ──────────────────────────────────────────────────────────────────

regex_escape() { # a literal string as an ERE
  printf '%s' "$1" | sed 's/[][\.|$(){}?+*^\\]/\\&/g'
}

image_refs() { # <image> <file>: every `image: <ref>` mention of the image, pinned or not
  local pattern
  pattern="$(regex_escape "$1")"
  grep -ohE "${pattern}:[^[:space:]\"']+" "$2" 2>/dev/null || true
}

tag_digests() { # <tag> <file>: the distinct digests the file pins for <tag>
  local pattern
  pattern="$(regex_escape "$1")"
  grep -ohE "${pattern}@sha256:[0-9a-f]{64}" "$2" 2>/dev/null | sed 's/^.*@//' | sort -u || true
}

# pinned_tag <label> <image> <file>...: succeeds and sets PIN_TAG to the one tag every
# site agrees on; fails (after a STALE line) when a site is unpinned or the sites disagree.
# Every mention is validated individually, the way the versitygw-only check did: a grep
# for already-pinned refs alone would let one unpinned site float silently beside a
# pinned one.
pinned_tag() {
  local label="$1" image="$2"
  shift 2
  local refs unpinned tags pattern
  refs="$(for f in "$@"; do image_refs "$image" "$root/$f"; done)"
  if [ -z "$refs" ]; then
    stale "$label: no mention of $image found in $*"
    return 1
  fi
  pattern="$(regex_escape "$image")"
  unpinned="$(printf '%s\n' "$refs" | grep -vE "^${pattern}:[^:@]+@sha256:[0-9a-f]{64}$" || true)"
  if [ -n "$unpinned" ]; then
    stale "$label: $image is not tag-and-digest pinned at every site: $(printf '%s' "$unpinned" | tr '\n' ' ')"
    return 1
  fi
  tags="$(printf '%s\n' "$refs" | sed -E 's/^.*:([^:@]+)@sha256:[0-9a-f]{64}$/\1/' | sort -u)"
  if [ "$(printf '%s\n' "$tags" | wc -l)" -gt 1 ]; then
    stale "$label: $image pins disagree across $*: $(printf '%s ' "$tags")"
    return 1
  fi
  PIN_TAG="$tags"
}

# ── checks ──────────────────────────────────────────────────────────────────────────

# check_release <label> <image> <latest> <file>...: every pinned tag equals the latest
# upstream release. Ported from the versitygw-only check that shipped with #571.
check_release() {
  local label="$1" image="$2" latest="$3"
  shift 3
  if ! pinned_tag "$label" "$image" "$@"; then
    return
  fi
  if [ "$PIN_TAG" = "$latest" ]; then
    ok "$label: pinned to $PIN_TAG, upstream's latest release"
  else
    stale "$label: pinned to $PIN_TAG, but upstream's latest release is $latest"
  fi
}

# check_release_tag_shape <label> <latest>: a release lookup that returned garbage fails
# the run rather than silently passing the check it feeds.
check_release_tag_shape() {
  if [[ ! "$2" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    stale "$1: latest-release lookup returned an unexpected tag: ${2:-<empty>}"
    return 1
  fi
}

# check_timestamp <label> <value>: a Docker Hub push time that is not an ISO-8601 UTC
# timestamp fails the run rather than feeding the lag arithmetic, where an unparseable
# time yields an empty epoch that parses as a unary minus and would pass the freshness
# window (fail-open).
check_timestamp() {
  local iso8601_utc='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
  if [[ ! "$2" =~ $iso8601_utc ]]; then
    stale "$1: not an ISO-8601 UTC timestamp: ${2:-<empty>}"
    return 1
  fi
}

# check_digest <label> <tag> <current digest> <file>: the file pins the tag's current
# index digest, so OS-layer security rebuilds of a stable tag cannot be missed.
check_digest() {
  local label="$1" tag="$2" current="$3" file="$4"
  local digests
  if [[ ! "$current" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    stale "$label: could not resolve the current index digest for $tag (got ${current:-<empty>})"
    return
  fi
  digests="$(tag_digests "$tag" "$root/$file")"
  if [ -z "$digests" ]; then
    stale "$label: no digest-pinned $tag found in $file"
    return
  fi
  if [ "$digests" = "$current" ]; then
    ok "$label: $file pins the current $tag index digest"
  else
    stale "$label: $file pins $digests, but $tag's current index digest is $current"
  fi
}

# series_regex <pinned tag>: the update series of a pinned tag — its version with the
# final numeric component widened (17.12-alpine -> ^17\.[0-9]+-alpine$,
# 8.1.13-alpine -> ^8\.1\.[0-9]+-alpine$), so a patch/security release of the pinned
# series alerts while a major bump stays a human decision.
series_regex() {
  local version="${1%%-*}" variant IFS='.'
  read -ra parts <<<"$version"
  if [ "${#parts[@]}" -lt 2 ]; then
    return 1
  fi
  local prefix="" part i
  for part in "${parts[@]}"; do
    [[ "$part" =~ ^[0-9]+$ ]] || return 1
  done
  for ((i = 0; i < ${#parts[@]} - 1; i++)); do
    prefix+="${parts[i]}\\."
  done
  variant="$(regex_escape "${1#*-}")"
  printf '^%s[0-9]+-%s$\n' "$prefix" "$variant"
}

# check_series <label> <image> <file> <tag list>: the pinned tag is the newest tag of
# its series (version-sorted: 17.12 must outrank 17.9, which a lexical sort would not).
check_series() {
  local label="$1" image="$2" file="$3" tags="$4"
  local series latest
  if ! pinned_tag "$label" "$image" "$file"; then
    return
  fi
  if ! series="$(series_regex "$PIN_TAG")"; then
    stale "$label: cannot derive the update series of the pinned tag $PIN_TAG"
    return
  fi
  if [ -z "$tags" ]; then
    stale "$label: the upstream tag listing came back empty"
    return
  fi
  latest="$(printf '%s\n' "$tags" | grep -E "$series" | sort -V | tail -1)"
  if [ -z "$latest" ]; then
    stale "$label: no upstream tag matches the pinned series $series"
    return
  fi
  if [ "$PIN_TAG" = "$latest" ]; then
    ok "$label: pinned to $latest, the newest tag of its series"
  else
    stale "$label: pinned to $PIN_TAG, but $latest is the newest tag of its series"
  fi
}

# versitygw — GitHub latest release.
versitygw_latest="${VERSITYGW_LATEST_TAG:-$(github_latest versity/versitygw)}"
if check_release_tag_shape versitygw "$versitygw_latest"; then
  check_release versitygw "docker.io/versity/versitygw" "$versitygw_latest" deploy/base/versitygw.yaml
fi

# kokoro-fastapi — GitHub latest release, GPU and CPU tiers (the CPU pin is shared by the
# hive-oke overlay and the self-host compose file; deploy-pins.test.ts also keeps them equal).
kokoro_latest="${KOKORO_LATEST_TAG:-$(github_latest remsky/kokoro-fastapi)}"
if check_release_tag_shape kokoro-fastapi "$kokoro_latest"; then
  check_release "kokoro-fastapi GPU" "ghcr.io/remsky/kokoro-fastapi-gpu" "$kokoro_latest" deploy/base/tts.yaml
  check_release "kokoro-fastapi CPU" "ghcr.io/remsky/kokoro-fastapi-cpu" "$kokoro_latest" \
    deploy/hive-oke/tts-cpu.yaml deploy/selfhost/docker-compose.yml
fi

# searxng — within SEARXNG_MAX_LAG_DAYS (default 14) of the newest Docker Hub build.
# Near-daily builds make exact-newest a permanently red check; the lag bound keeps the
# drift the issue measured (7 weeks) impossible without an alert.
searxng_max_lag="${SEARXNG_MAX_LAG_DAYS:-14}"
searxng_tags="${SEARXNG_TAGS_JSON:-$(docker_hub_newest_tags searxng/searxng)}"
if pinned_tag searxng "docker.io/searxng/searxng" deploy/base/searxng.yaml; then
  searxng_pinned="$PIN_TAG"
  searxng_newest="$(printf '%s' "$searxng_tags" | jq -r '.results[].tag_last_pushed' 2>/dev/null | sort -r | head -1)"
  searxng_pinned_time="$(
    printf '%s' "$searxng_tags" | jq -r --arg t "$searxng_pinned" \
      '.results[] | select(.name == $t) | .tag_last_pushed' 2>/dev/null | head -1
  )"
  if [ -z "$searxng_newest" ]; then
    stale "searxng: the Docker Hub tags lookup came back unusable"
  elif [ -z "$searxng_pinned_time" ]; then
    stale "searxng: pinned build $searxng_pinned is not among the newest 100 Docker Hub builds, so it is older than the ${searxng_max_lag}-day freshness window"
  elif ! check_timestamp "searxng: newest build's push time" "$searxng_newest" \
    || ! check_timestamp "searxng: pinned build's push time" "$searxng_pinned_time"; then
    # check_timestamp already recorded the STALE line; skipping the arithmetic keeps the
    # check fail-closed instead of dating an unparseable timestamp.
    :
  else
    searxng_lag=$(( ($(date -ud "$searxng_newest" +%s) - $(date -ud "$searxng_pinned_time" +%s)) / 86400 ))
    if [ "$searxng_lag" -le "$searxng_max_lag" ]; then
      ok "searxng: pinned build $searxng_pinned is $searxng_lag day(s) behind the newest build (max $searxng_max_lag)"
    else
      stale "searxng: pinned build $searxng_pinned is $searxng_lag day(s) behind the newest build (max $searxng_max_lag)"
    fi
  fi
fi

# python:3.12-slim — the smoke test's base; Dependabot refreshes the same digest in
# tools/smart-turn/Dockerfile, and this check keeps the raw-YAML copy from lagging it.
check_digest "python:3.12-slim (smoke)" "python:3.12-slim" \
  "${PYTHON_SLIM_INDEX_DIGEST:-$(docker_hub_index_digest library/python 3.12-slim)}" \
  deploy/base/smoke.sh

# python:3.12-alpine — the retention sweeper's base (deploy/lke/README.md documents the
# digest-resolution procedure; test/deploy-retention-pin.test.ts pins it offline).
check_digest "python:3.12-alpine (retention)" "python:3.12-alpine" \
  "${PYTHON_ALPINE_INDEX_DIGEST:-$(docker_hub_index_digest library/python 3.12-alpine)}" \
  deploy/lke/retention.yaml

# postgres and valkey — newest tag of the pinned series.
check_series postgres "docker.io/library/postgres" deploy/base/values.yaml \
  "${POSTGRES_TAGS:-$(docker_hub_tag_names library/postgres)}"
check_series valkey "docker.io/valkey/valkey" deploy/base/values.yaml \
  "${VALKEY_TAGS:-$(docker_hub_tag_names valkey/valkey)}"

if [ "$failed" -ne 0 ]; then
  echo "::error::One or more raw-manifest image pins lag their upstream; re-pin them (the STALE lines above)"
fi
exit "$failed"
