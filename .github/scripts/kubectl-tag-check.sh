#!/usr/bin/env bash
# Fails when the alpine/kubectl pin in deploy/hive-oke/mail/tls-sync.yaml no longer matches the
# newest tag alpine/kubectl publishes within one minor of the hive-oke cluster's Kubernetes
# version. kubectl is supported within ±1 minor of the API server; hive-oke runs Kubernetes 1.36
# or 1.37 (hivecommons/hive src/deploy/substrate.md), so 1.37.x is the highest line in skew for
# both — the same basis on which hivecommons/hive pinned its own hub kubectl. Raise
# KUBECTL_MAX_MINOR when the cluster's Kubernetes minor moves. Dependabot cannot watch image
# pins embedded in raw YAML manifests, so the failed scheduled run is the alert.
# KUBECTL_TAGS is a test-only override for the Docker Hub tag lookup.
set -euo pipefail

manifest="${1:-deploy/hive-oke/mail/tls-sync.yaml}"
max_minor="${KUBECTL_MAX_MINOR:-37}"

mapfile -t images < <(grep -oE 'docker\.io/alpine/kubectl:[^[:space:]]+' "$manifest" || true)
if [ "${#images[@]}" -eq 0 ]; then
  echo "::error::No alpine/kubectl images found in $manifest"
  exit 1
fi

pinned_tag=""
for image in "${images[@]}"; do
  if [[ ! "$image" =~ ^docker\.io/alpine/kubectl:([0-9]+\.[0-9]+\.[0-9]+)@sha256:[0-9a-f]{64}$ ]]; then
    echo "::error::alpine/kubectl image is not tag-and-digest pinned: $image"
    exit 1
  fi
  if [ -n "$pinned_tag" ] && [ "${BASH_REMATCH[1]}" != "$pinned_tag" ]; then
    echo "::error::alpine/kubectl images in $manifest disagree: $pinned_tag and ${BASH_REMATCH[1]}"
    exit 1
  fi
  pinned_tag="${BASH_REMATCH[1]}"
done

if [ -n "${KUBECTL_TAGS:-}" ]; then
  tag_list="$KUBECTL_TAGS"
else
  # An anonymous pull token for the public repository lists its tags; jq ships on the runner.
  token="$(curl -fsSL "https://auth.docker.io/token?service=registry.docker.io&scope=repository:alpine/kubectl:pull" | jq -r .token)"
  tag_list="$(curl -fsSL -H "Authorization: Bearer $token" \
    "https://registry-1.docker.io/v2/alpine/kubectl/tags/list?n=1000" | jq -r '.tags[]')"
fi

newest="$(grep -xE '[0-9]+\.[0-9]+\.[0-9]+' <<<"$tag_list" | sort -uV |
  awk -F. -v max="$max_minor" '$2 <= max' | tail -n 1)"
if [ -z "$newest" ]; then
  echo "::error::No alpine/kubectl version tags found with minor <= $max_minor"
  exit 1
fi

if [ "$pinned_tag" != "$newest" ]; then
  echo "::error::alpine/kubectl is pinned to $pinned_tag, but the newest tag within one minor of the cluster (minor <= $max_minor) is $newest"
  exit 1
fi

echo "OK alpine/kubectl is pinned to $newest, the newest tag within one minor of the cluster (minor <= $max_minor)"
