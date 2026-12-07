#!/usr/bin/env bash
set -euo pipefail

base=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
cd -- "$base/services"
[[ -x "$base/runtime/bin/codex" ]] || { echo 'Run ./install.sh first.' >&2; exit 1; }
export PATH="$base/runtime/bin:$PATH:/usr/local/bin"
export ADAPTATION_CODEX_COMMAND="$base/runtime/bin/codex"
export FOREXPLORE_EMBEDDING_TOOLS="$base/runtime/inference"
export FOREXPLORE_MODEL_CACHE="$base/models"
export FOREXPLORE_MODEL_OFFLINE=1
export FOREXPLORE_EMBEDDING_SKIP_INSTALL=1
export FOREXPLORE_EMBEDDING_DEVICE=cpu
export FOREXPLORE_EMBEDDING_DTYPE=q8
export RECAST_SERVICES_LOG_DIR="${RECAST_SERVICES_LOG_DIR:-$base/logs}"
export RECAST_SERVICES_WAIT_MS="${RECAST_SERVICES_WAIT_MS:-300000}"
export SEEKDB_IMAGE=recast-offline/seekdb:1.3.0-kylin
export SEEKDB_PULL_POLICY=never

source scripts/kylin-ports.sh

if ! docker info >/dev/null 2>&1; then
  echo 'Docker is unavailable for this account. Check the engine and Docker socket access.' >&2
  exit 1
fi
if ! image_id=$(docker image inspect --format '{{.Id}}' "$SEEKDB_IMAGE" 2>/dev/null); then
  docker load --input "$base/payload/seekdb.tar"
  image_id=$(docker image inspect --format '{{.Id}}' "$SEEKDB_IMAGE")
fi
if ! grep -Fxq -- "$image_id" "$base/payload/seekdb-image-ids.txt"; then
  echo "Unexpected image ID for $SEEKDB_IMAGE: $image_id" >&2
  exit 1
fi

node scripts/start-recast-services.mjs
node scripts/write-kylin-runtime-config.mjs
