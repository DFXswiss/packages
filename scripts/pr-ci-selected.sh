#!/bin/bash
# Whether a reduced PR CI run (.github/workflows/pr.yaml, mode changed) selects one package: the package itself changed
# since <ref>, or a package it depends on did (Lerna's --since adds the dependents of every changed package). Decided on
# the whole workspace, without --scope: Lerna applies --since only to the packages a --scope leaves, so
# `lerna run --scope <package> --since <ref>` never selects a package for a change in a package it depends on.
# --all: `lerna ls` leaves private packages out by default, `lerna run` selects them; with it both select the same.
#
# Usage: pr-ci-selected.sh <package> <ref>. Exit 0: selected; 1: not selected; 2: Lerna or jq failed (never read as
# "not selected").
set -euo pipefail

if (( $# != 2 )); then
  echo '::error::usage: pr-ci-selected.sh <package> <ref>'
  exit 2
fi
package=$1
ref=$2

rc=0
selection=$(npx lerna ls --all --since "$ref" --json --loglevel silent) || rc=$?
if (( rc != 0 )); then
  echo "::error::lerna ls --all --since $ref failed (exit $rc)."
  exit 2
fi

# rc 0 = selected, 1 = not selected, >=2 = jq failed (no JSON array of packages).
rc=0
jq -e --arg name "$package" 'if type == "array" then any(.[]; .name == $name) else error("not a list") end' \
  <<< "$selection" > /dev/null || rc=$?
if (( rc >= 2 )); then
  echo "::error::jq failed while reading the selection of lerna ls (exit $rc)."
  exit 2
fi
if (( rc == 0 )); then
  echo "$package is selected: it or a package it depends on changed since $ref."
  exit 0
fi
echo "$package is not selected: neither it nor a package it depends on changed since $ref."
exit 1
