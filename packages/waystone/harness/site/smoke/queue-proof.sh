#!/usr/bin/env bash
# agent-resources: cpus=2
#
# EXPERIMENTAL, LOCALHOST ONLY: the proof of the producer's private submission queue on a real patched regtest node
# (queue-proof.mjs). Builds the patched node like ../../regtest-node/run.sh (cached in WAYSTONE_CORE_DIR), starts its own
# isolated node and producer, deletes their state at the end; evidence in WAYSTONE_QUEUE_EVIDENCE (JSON). Needs the
# root `npm ci` and a built @dfx.swiss/waystone (`npx lerna run build --scope @dfx.swiss/waystone`). Run it on purpose:
#
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/site/smoke/queue-proof.sh
set -euo pipefail

if [[ "${WAYSTONE_HARNESS:-}" != "1" ]]; then
  echo "Refusing to run: set WAYSTONE_HARNESS=1 to start the experimental queue proof." >&2
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_DIR="${WAYSTONE_CORE_DIR:-${HOME}/.cache/dfx-waystone-core}"
WAYSTONE_CORE_DIR="${CORE_DIR}" bash "${HERE}/../../regtest-node/run.sh" build
echo "== patch sha256 $(sha256sum "${HERE}/../../regtest-node/waystone-experimental-v31.3.patch" | cut -d' ' -f1)"
CORE_BIN="${CORE_DIR}/bitcoin-31.3/build/bin" EVIDENCE="${WAYSTONE_QUEUE_EVIDENCE:-/tmp/waystone-queue-proof.json}" \
  node "${HERE}/queue-proof.mjs"
