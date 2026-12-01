#!/usr/bin/env bash
# Release by hand: does what .github/workflows/publish.yaml does, for when the workflow cannot run.
# See "When the workflow cannot run at all" in CONTRIBUTING.md.
#
#   bash scripts/release-by-hand.sh build main|develop     # version, lint, build, test and pack; publishes nothing
#   bash "$OUT/tools/release-by-hand.sh" publish           # npm owner confirms the printed links; ends with npm logout
#
# OUT is the output directory outside the checkout (default: $HOME/dfx-release-out).
# build:   copies these scripts to $OUT/tools (main may not contain them yet), checks out origin/<branch> in a
#          clean tree, npm ci, lerna version (graduate on main, beta prerelease on develop) without commit,
#          tag or push, lerna run lint/format:check/build/test, npm pack for every package whose version
#          changed. Tarballs, SHA256SUMS, the dist-tag, the source commit and the release diff land in $OUT.
# publish: checks SHA256SUMS, npm login --auth-type=web, then $OUT/tools/release-publish.mjs (core first,
#          each package only after the previous one is visible on the registry), then npm logout.
set -euo pipefail

cmd=${1:-}
OUT=${OUT:-$HOME/dfx-release-out}
# absolute and without symlinks or .., so that the checks below compare real paths (portable, no realpath -m)
case "$(basename "$OUT")" in /|.|..) echo "OUT must name a directory: $OUT" >&2; exit 1 ;; esac
mkdir -p "$(dirname "$OUT")"
parent=$(cd "$(dirname "$OUT")" && pwd -P)
OUT="${parent%/}/$(basename "$OUT")"
export OUT
here=$(cd "$(dirname "$0")" && pwd -P)
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

case "$cmd" in
  build)
    branch=${2:?branch main or develop}
    node -v | grep -q '^v24' || { echo "use Node 24 (see .github/workflows/publish.yaml)" >&2; exit 1; }
    cd "$(git rev-parse --show-toplevel)"
    top=$(pwd -P)
    # OUT is deleted and recreated: it must neither lie inside the checkout nor contain it
    case "$OUT/" in "$top"/*) echo "OUT must be outside the checkout: $OUT" >&2; exit 1 ;; esac
    case "$top/" in "$OUT"/*) echo "OUT must not contain the checkout: $OUT" >&2; exit 1 ;; esac
    # only an empty directory or the output of an earlier build is replaced
    if [ -n "$(ls -A "$OUT" 2>/dev/null)" ] && [ ! -f "$OUT/tools/release-by-hand.sh" ]; then
      echo "OUT exists and is not the output of an earlier build: $OUT" >&2; exit 1
    fi
    test -z "$(git status --porcelain)" || { echo "working tree not clean" >&2; exit 1; }
    rm -rf "$OUT" && mkdir -p "$OUT/tools"
    cp "$here/release-by-hand.sh" "$here/release-publish.mjs" "$OUT/tools/"
    git fetch --tags origin "$branch"
    git checkout -B "$branch" "origin/$branch" # lerna version refuses a detached HEAD
    npm ci
    if [ "$branch" = main ]; then
      flags=(--conventional-graduate); tag=latest
    else
      flags=(--conventional-prerelease --preid beta); tag=beta
    fi
    npx lerna version --conventional-commits "${flags[@]}" --yes --no-git-tag-version --no-push
    npx lerna run lint
    npx lerna run format:check
    npx lerna run build
    npx lerna run test
    git diff > "$OUT/release.diff"
    for dir in $(git diff --name-only -- 'packages/*/package.json' | xargs -n1 dirname); do
      (cd "$dir" && npm pack --pack-destination "$OUT")
    done
    echo "$tag" > "$OUT/dist-tag"
    git rev-parse HEAD > "$OUT/source-commit"
    (cd "$OUT" && sha256 ./*.tgz > SHA256SUMS && cat SHA256SUMS)
    for t in "$OUT"/*.tgz; do
      v=$(tar -xOf "$t" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0)).version')
      if [ "$tag" = latest ] && [[ "$v" == *-* ]]; then echo "prerelease $v in a latest release: $t" >&2; exit 1; fi
    done
    echo "Built from $(cat "$OUT/source-commit") for dist-tag $tag."
    echo "Check the tarballs in $OUT, then run: bash \"$OUT/tools/release-by-hand.sh\" publish"
    ;;
  publish)
    (cd "$OUT" && sha256 -c SHA256SUMS)
    trap 'npm logout >/dev/null 2>&1 || true' EXIT
    if ! npm whoami >/dev/null 2>&1; then
      # prints a login link; the npm owner has about five minutes to confirm it
      npm login --auth-type=web --registry=https://registry.npmjs.org/
    fi
    echo "logged in as $(npm whoami)"
    node "$OUT/tools/release-publish.mjs"
    ;;
  *)
    sed -n '2,14p' "$0"; exit 1 ;;
esac
