#!/usr/bin/env bash
# agent-resources: cpus=1
#
# The tests of the snapshot tooling (capture.mjs, view.mjs) with Node's coverage gate at 100 % over both.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
node --test --experimental-test-coverage \
  --test-coverage-include='harness/explorer-snapshot/*.mjs' \
  --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 \
  'harness/explorer-snapshot/test/*.test.mjs'
