#!/usr/bin/env bash
# agent-resources: cpus=2
#
# The tests of the live harness's own tooling (lib/ and run-live.sh), with Node's coverage gate at 100 % over lib/.
# Needs Node.js 24, the root `npm ci` of the monorepo and a built @dfx.swiss/waystone (`npx lerna run build --scope
# @dfx.swiss/waystone`); shellcheck when installed.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
node --test --experimental-test-coverage \
  --test-coverage-include='harness/live/lib/**' \
  --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 \
  'harness/live/test/*.test.mjs'
