#!/usr/bin/env bash
# agent-resources: cpus=1
#
# The tests of the snapshot tooling (capture.mjs, view.mjs). c8 (pinned) measures every Node process of the run, also
# the capture.mjs processes the tests start, and fails below 100 % statements, branches, functions and lines of both
# files. There is no exclusion.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
npx --yes c8@10.1.3 --all --100 --src harness/explorer-snapshot --include 'harness/explorer-snapshot/*.mjs' \
  --reporter text node --test 'harness/explorer-snapshot/test/*.test.mjs'
