#!/usr/bin/env bash
# agent-resources: cpus=2
#
# EXPERIMENTAL, LOCALHOST ONLY: the explorer of waystone.info is now one part of the network site in ../site
# (explorer, Esplora API, docs, block producer, status, P2P for compatible nodes; no public funding endpoint). This script stays for the
# callers that know it and runs ../site/run-site.sh with the same command:
#
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/explorer/run-explorer.sh up|status|down
#
# The branding patch (waystone-branding-v3.3.2.patch) and the frontend configuration (mempool-frontend-config.json)
# stay in this directory; run-site.sh applies them.
set -euo pipefail

if [[ "${WAYSTONE_HARNESS:-}" != "1" ]]; then
  echo "Refusing to run: set WAYSTONE_HARNESS=1 to start the experimental local explorer." >&2
  exit 2
fi

case "${1:-}" in
  up | status | down) exec bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../site/run-site.sh" "$1" ;;
  *)
    echo "usage: run-explorer.sh up|status|down" >&2
    exit 2
    ;;
esac
