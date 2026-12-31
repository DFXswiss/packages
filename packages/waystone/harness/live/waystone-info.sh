#!/usr/bin/env bash
# The network's own code for the live harness: the node patch, the explorer and the site of waystoneinfo/waystone.info.
# This repository holds no copy of it. The script puts the commit that
# src/__tests__/fixtures/waystone.info/manifest.json names into DIRECTORY, the same commit as the pinned definition of the
# standard, and installs the packages the site's programs run with.
#
#   bash waystone-info.sh DIRECTORY COMMIT_FILE
#
# DIRECTORY is replaced as a whole. COMMIT_FILE gets the commit, for the evidence. WAYSTONE_INFO_DIR names a local checkout
# to copy instead of fetching the commit; COMMIT_FILE then says so. Needs git, tar, Node.js and npm, and the internet.
set -euo pipefail

if (($# != 2)); then
  echo "usage: waystone-info.sh DIRECTORY COMMIT_FILE" >&2
  exit 2
fi
DIRECTORY="$1"
COMMIT_FILE="$2"
MANIFEST="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/src/__tests__/fixtures/waystone.info/manifest.json"

rm -rf "${DIRECTORY}"
mkdir -p "${DIRECTORY}"
if [[ -n "${WAYSTONE_INFO_DIR:-}" ]]; then
  tar -C "${WAYSTONE_INFO_DIR}" --exclude=./node_modules --exclude=./.git -cf - . | tar -C "${DIRECTORY}" -xf -
  commit="local copy of ${WAYSTONE_INFO_DIR}"
else
  commit="$(node -p 'JSON.parse(fs.readFileSync(process.argv[1], "utf8")).commit' "${MANIFEST}")"
  [[ "${commit}" =~ ^[0-9a-f]{40}$ ]] || {
    echo "waystone-info.sh: no commit in ${MANIFEST}" >&2
    exit 1
  }
  git -C "${DIRECTORY}" init -q
  git -C "${DIRECTORY}" fetch -q --depth 1 https://github.com/waystoneinfo/waystone.info.git "${commit}"
  git -C "${DIRECTORY}" checkout -q --detach "${commit}"
fi
(cd "${DIRECTORY}" && npm ci --omit=dev --no-audit --no-fund >/dev/null)
echo "${commit}" >"${COMMIT_FILE}"
echo "== waystoneinfo/waystone.info: ${commit}"
