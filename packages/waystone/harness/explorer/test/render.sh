#!/usr/bin/env bash
# agent-resources: cpus=4
#
# The rendering test of the explorer patch: builds the patched frontend the way ../../site/run-site.sh build_explorer
# does (pinned commit, waystone-branding-v3.3.2.patch, mempool-frontend-config.json, waystone-customize.json, assets,
# branded index) and runs render.e2e.mjs, which renders the transactions of spends.mjs in Chromium at 390 and 1280 px, in
# the default signature mode and with ?sigs=all, and the panel of the revealed leaves. The test answers every API request
# itself; the build reads the public upstream repository and the npm registry. Needs Node.js 26 (the pinned
# frontend's .nvmrc), git, the root `npm ci` of this repository (for site.mjs brand), about 8 GiB of RAM for the Angular
# build, and the system libraries of Chromium (`npx playwright install-deps chromium`). WAYSTONE_EXPLORER_DIST names an
# existing build of the same patch instead (its dist/mempool/browser directory).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXPLORER_DIR="$(cd "${HERE}/.." && pwd)"
SITE_DIR="$(cd "${EXPLORER_DIR}/../site" && pwd)"
MEMPOOL_TAG=v3.3.2
MEMPOOL_COMMIT=9b75f724f8002fdb78d6e6e5ba004cc75b06bf51
PLAYWRIGHT_VERSION=1.65.1
PATCH="${EXPLORER_DIR}/waystone-branding-${MEMPOOL_TAG}.patch"

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

dist="${WAYSTONE_EXPLORER_DIST:-}"
if [[ -z "${dist}" ]]; then
  src="${WORK}/mempool"
  git -c advice.detachedHead=false clone -q --depth 1 --branch "${MEMPOOL_TAG}" https://github.com/mempool/mempool.git "${src}"
  if [[ "$(git -C "${src}" rev-parse HEAD)" != "${MEMPOOL_COMMIT}" ]]; then
    echo "mempool ${MEMPOOL_TAG} is not commit ${MEMPOOL_COMMIT}" >&2
    exit 1
  fi
  git -C "${src}" apply "${PATCH}"
  cp "${EXPLORER_DIR}/mempool-frontend-config.json" "${EXPLORER_DIR}/waystone-customize.json" "${src}/frontend/"
  cp "${EXPLORER_DIR}/assets/waystone-icon.svg" "${EXPLORER_DIR}/assets/waystone-logo.svg" "${src}/frontend/src/resources/"
  cp "${EXPLORER_DIR}/assets/waystone-network.css" "${src}/frontend/src/resources/"
  cp "${src}/frontend/src/index.mempool.html" "${src}/frontend/src/index.mempool.waystone.html"
  WAYSTONE_SITE_URL=http://127.0.0.1/ node "${SITE_DIR}/bin/site.mjs" brand "${src}/frontend/src/index.mempool.waystone.html"
  (
    cd "${src}/frontend"
    export NG_BUILD_MAX_WORKERS=1
    CYPRESS_INSTALL_BINARY=0 npm ci --no-audit --no-fund --loglevel=error
    npm run generate-themes && npm run generate-config
    npx ng build --configuration production
    npm run copy-themes && cp -r ./src/resources ./dist/mempool/browser/
  ) >"${WORK}/build.log" 2>&1 || {
    tail -50 "${WORK}/build.log" >&2
    exit 1
  }
  dist="${src}/frontend/dist/mempool/browser"
fi

npm install --prefix "${WORK}/playwright" --no-save --no-audit --no-fund --loglevel=error \
  "playwright@${PLAYWRIGHT_VERSION}" >/dev/null
(cd "${WORK}/playwright" && npx --no-install playwright install chromium >/dev/null)

WAYSTONE_EXPLORER_DIST="${dist}" WAYSTONE_PLAYWRIGHT="${WORK}/playwright" node --test "${HERE}/render.e2e.mjs"
