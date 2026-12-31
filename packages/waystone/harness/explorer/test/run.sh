#!/usr/bin/env bash
# agent-resources: cpus=2
#
# The regression tests of the explorer patch on the patched upstream source itself: clone mempool at the pinned tag,
# check the commit, apply waystone-branding-v3.3.2.patch, bundle the patched frontend/src/app/shared/transaction.utils.ts
# with the esbuild and @noble/secp256k1 versions of the frontend's own package-lock.json, and run test/*.test.mjs on the
# bundle and on the patched component sources. Reads only the public upstream repository and the npm registry; runs no
# explorer and touches no chain. Needs Node.js 22 or later and git.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXPLORER_DIR="$(cd "${HERE}/.." && pwd)"
MEMPOOL_TAG=v3.3.2
MEMPOOL_COMMIT=9b75f724f8002fdb78d6e6e5ba004cc75b06bf51
PATCH="${EXPLORER_DIR}/waystone-branding-${MEMPOOL_TAG}.patch"

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
SRC="${WORK}/mempool"

git -c advice.detachedHead=false clone -q --depth 1 --branch "${MEMPOOL_TAG}" https://github.com/mempool/mempool.git "${SRC}"
if [[ "$(git -C "${SRC}" rev-parse HEAD)" != "${MEMPOOL_COMMIT}" ]]; then
  echo "mempool ${MEMPOOL_TAG} is not commit ${MEMPOOL_COMMIT}" >&2
  exit 1
fi
git -C "${SRC}" apply --check "${PATCH}"
git -C "${SRC}" apply "${PATCH}"
echo "patch applies: $(sha256sum "${PATCH}" | cut -d' ' -f1)"

lock="${SRC}/frontend/package-lock.json"
locked() { node -e 'console.log(require(process.argv[1]).packages["node_modules/" + process.argv[2]].version)' "${lock}" "$1"; }
npm install --prefix "${WORK}/deps" --no-save --no-audit --no-fund --ignore-scripts --loglevel=error \
  "@noble/secp256k1@$(locked @noble/secp256k1)" "rxjs@$(locked rxjs)" "esbuild@$(locked esbuild)" >/dev/null

app="${SRC}/frontend/src/app"
# The browser globals the module reads when it loads: an empty `window` (no __env, so no optional flags) and a
# `$localize` that returns the English text without its message id (in place of @angular/localize/init).
echo 'export {};' >"${WORK}/empty.mjs"
# shellcheck disable=SC2016 # JavaScript, not shell: $localize and the template are literal
globals='globalThis.window = {}; globalThis.$localize = (s, ...v) => String.raw({ raw: s.map((p) => p.replace(/^:[^:]*:/, "")) }, ...v);'
cat >"${app}/shared/waystone-test.ts" <<'EXPORTS'
export * from './transaction.utils';
export * from './waystone/model';
export * from './waystone/wayscript';
export * from './waystone/search';
export { firstValueFrom, of, throwError } from 'rxjs';
EXPORTS
NODE_PATH="${WORK}/deps/node_modules" node "${WORK}/deps/node_modules/esbuild/bin/esbuild" \
  "${app}/shared/waystone-test.ts" --bundle --platform=node --format=esm --log-level=warning \
  --banner:js="${globals}" \
  --alias:@app="${app}" --alias:@interfaces="${app}/interfaces" --alias:@angular/localize/init="${WORK}/empty.mjs" \
  --outfile="${WORK}/transaction.utils.mjs"

WAYSTONE_EXPLORER_UTILS="${WORK}/transaction.utils.mjs" WAYSTONE_EXPLORER_SRC="${SRC}" node --test "${HERE}"/*.test.mjs
