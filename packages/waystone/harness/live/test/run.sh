#!/usr/bin/env bash
# agent-resources: cpus=2
#
# The tests of the live harness's own tooling (lib/ and run-live.sh). c8 (pinned) measures every Node process of the
# run through NODE_V8_COVERAGE, also the CLI processes the tests start, and fails below 100 % statements, branches,
# functions and lines of every file in lib/ (--all: a file no test loads counts as uncovered). There is no exclusion.
# Needs Node.js 24, the root `npm ci` of the monorepo and a built @dfx.swiss/waystone (`npx lerna run build --scope
# @dfx.swiss/waystone`); shellcheck when installed. The tests compare run-live.sh with the site it runs, so
# ../waystone-info.sh first fetches the pinned commit of waystoneinfo/waystone.info, or copies WAYSTONE_INFO_DIR.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
CHECKOUT="$(mktemp -d)"
trap 'rm -rf "${CHECKOUT}"' EXIT
bash harness/live/waystone-info.sh "${CHECKOUT}/waystone.info" "${CHECKOUT}/commit"
WAYSTONE_INFO="${CHECKOUT}/waystone.info" npx --yes c8@10.1.3 --all --100 --src harness/live/lib \
  --include 'harness/live/lib/**' --reporter text node --test 'harness/live/test/*.test.mjs'
