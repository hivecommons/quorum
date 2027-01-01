#!/usr/bin/env bash
# Fails when deploy/base/versitygw.yaml no longer matches versitygw's latest upstream release.
# VERSITYGW_LATEST_TAG is a test-only override for the GitHub release lookup.
set -euo pipefail

manifest="${1:-deploy/base/versitygw.yaml}"
latest="${VERSITYGW_LATEST_TAG:-}"
if [ -z "$latest" ]; then
  latest="$(gh api repos/versity/versitygw/releases/latest --jq '.tag_name')"
fi

if [[ ! "$latest" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::versitygw latest release returned an unexpected tag: ${latest:-<empty>}"
  exit 1
fi

mapfile -t images < <(grep -oE 'docker\.io/versity/versitygw:[^[:space:]]+' "$manifest" || true)
if [ "${#images[@]}" -eq 0 ]; then
  echo "::error::No versitygw images found in $manifest"
  exit 1
fi

pinned_tag=""
for image in "${images[@]}"; do
  if [[ ! "$image" =~ ^docker\.io/versity/versitygw:(v[0-9]+\.[0-9]+\.[0-9]+)@sha256:[0-9a-f]{64}$ ]]; then
    echo "::error::versitygw image is not tag-and-digest pinned: $image"
    exit 1
  fi
  if [ -n "$pinned_tag" ] && [ "${BASH_REMATCH[1]}" != "$pinned_tag" ]; then
    echo "::error::versitygw images in $manifest disagree: $pinned_tag and ${BASH_REMATCH[1]}"
    exit 1
  fi
  pinned_tag="${BASH_REMATCH[1]}"
done

if [ "$pinned_tag" != "$latest" ]; then
  echo "::error::versitygw is pinned to $pinned_tag, but upstream's latest release is $latest"
  exit 1
fi

echo "OK versitygw is pinned to upstream's latest release $latest"
