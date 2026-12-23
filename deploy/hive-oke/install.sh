#!/usr/bin/env bash
# Install or upgrade the shared Vexa service for Quorum on hive-oke: renders this overlay over
# ../base and applies it. See ../base/install.sh (the shared installer) and README.md.
# Usage: KUBE_CONTEXT=hive-oke VEXA_CHART=/path/to/hivecommons-vexa/deploy/helm/charts/vexa ./install.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
export KUBE_CONTEXT="${KUBE_CONTEXT:-hive-oke}"
exec bash "$HERE/../base/install.sh" "$HERE"
