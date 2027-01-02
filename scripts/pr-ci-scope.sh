#!/bin/bash
# The scope of a PR CI run (.github/workflows/pr.yaml), shared by its parts: writes `mode=full` or `mode=changed` to
# $GITHUB_OUTPUT. Full: every push and dispatch, a pull request with the label ci:full, one that changes a path outside
# the safe character set, infrastructure, or deletes a file under packages/. Changed: Lerna tasks only for the packages
# changed since the merge base with the pull request's base. Reads EVENT_NAME, BASE (the base branch of a pull
# request), GITHUB_EVENT_PATH and GITHUB_OUTPUT; needs the full history (checkout with fetch-depth 0).
set -euo pipefail

finish() { echo "mode=$1" >> "$GITHUB_OUTPUT"; exit 0; }

if [[ "$EVENT_NAME" != 'pull_request' ]]; then
  echo 'Full run: not a pull request.'
  finish full
fi

# Exact ci:full via jq on GITHUB_EVENT_PATH (not GitHub contains()).
# rc 0 = full, 1 = no label, >=2 = fail the step.
rc=0
jq -e 'any(.pull_request.labels[]?; .name == "ci:full")' "$GITHUB_EVENT_PATH" >/dev/null || rc=$?
if (( rc >= 2 )); then
  echo "::error::jq failed while reading pull request labels (exit $rc)."
  exit 1
fi
if (( rc == 0 )); then
  echo 'Full run: pull request has the ci:full label.'
  finish full
fi

git fetch --quiet origin "$BASE"
diff_all=$(git diff --no-renames --name-only "origin/$BASE...HEAD")

# Unsafe paths → full. grep rc 0/1/>=2 like api-pr.yaml.
# Use a herestring, not a pipe (pipefail + grep -q early-exit can SIGPIPE).
rc=0
grep -qv '^[A-Za-z0-9._/-]*$' <<< "$diff_all" || rc=$?
if (( rc >= 2 )); then
  echo "::error::grep failed while validating changed paths (exit $rc)."
  exit 1
fi
if (( rc == 0 )); then
  echo 'Full run: a changed path contains characters outside the safe set A-Za-z0-9._/-.'
  finish full
fi

# Infrastructure → full. Root-level only:
#   lerna.json, package.json, package-lock.json, tsconfig*.json (root),
#   .eslintrc.json, .prettierrc, any path under .github/workflows/, this script, scripts/pr-ci-selected.sh,
#   scripts/ci-install-key.mjs (the key of the installed packages), scripts/check-react-19.sh (a reduced run may skip it),
#   scripts/coverage-exemptions-processor.js (part of the Jest config of core, react and wallet) and the scripts of the
#   release path (version-commit.mjs, shared-version.mjs, release-ancestry.sh, record-staging-in-develop.sh), which the
#   wallet tests run
# Do NOT treat packages/*/package.json as infrastructure.
rc=0
infra=$(grep -E '^(lerna\.json|package\.json|package-lock\.json|tsconfig[^/]*\.json|\.eslintrc\.json|\.prettierrc|\.github/workflows/.+|scripts/pr-ci-scope\.sh|scripts/pr-ci-selected\.sh|scripts/ci-install-key\.mjs|scripts/check-react-19\.sh|scripts/coverage-exemptions-processor\.js|scripts/version-commit\.mjs|scripts/shared-version\.mjs|scripts/release-ancestry\.sh|scripts/record-staging-in-develop\.sh)$' <<< "$diff_all") || rc=$?
if (( rc >= 2 )); then
  echo "::error::grep failed while matching infrastructure paths (exit $rc)."
  exit 1
fi
if (( rc == 0 )); then
  echo 'Full run: the PR touches infrastructure:'
  echo "$infra"
  finish full
fi

# Any deleted path under packages/ → full (--diff-filter=D).
# --no-renames is already used above, so a rename is delete+add and hits this too.
rc=0
deleted=$(git diff --no-renames --name-only --diff-filter=D "origin/$BASE...HEAD")
deleted_pkg=$(grep -E '^packages/' <<< "$deleted") || rc=$?
if (( rc >= 2 )); then
  echo "::error::grep failed while matching deleted files under packages/ (exit $rc)."
  exit 1
fi
if (( rc == 0 )); then
  echo 'Full run: the PR deletes files under packages/:'
  echo "$deleted_pkg"
  finish full
fi

echo 'Reduced run: Lerna tasks for packages changed since the merge base.'
finish changed
