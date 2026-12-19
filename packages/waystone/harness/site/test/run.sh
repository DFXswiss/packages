#!/usr/bin/env bash
# agent-resources: cpus=2
#
# The tests of the network site's own code (lib/ and bin/) and the static checks of run-site.sh, nginx.conf.in and
# run-explorer.sh. c8 (pinned) measures every Node process of the run through NODE_V8_COVERAGE, also the CLI processes
# the tests start, and fails below 100 % statements, branches, functions and lines of every file in lib/ and bin/
# (--all: a file no test loads counts as uncovered). There is no exclusion. Needs Node.js 22 or later, the root
# `npm ci` of the monorepo and a built @dfx.swiss/waystone (`npx lerna run build --scope @dfx.swiss/waystone`, for the
# cross-check of the signature hash); shellcheck when installed.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
npx --yes c8@10.1.3 --all --100 --src harness/site --include 'harness/site/lib/**' --include 'harness/site/bin/**' \
  --reporter text node --test 'harness/site/test/*.test.mjs'
