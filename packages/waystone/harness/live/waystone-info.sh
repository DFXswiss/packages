#!/usr/bin/env bash
# The network's own code for the live harness: the node patch, the explorer and the site of waystoneinfo/waystone.info.
# This repository holds no copy of it. The script puts the commit that
# src/__tests__/fixtures/waystone.info/manifest.json names into DIRECTORY, the same commit as the pinned definition of the
# standard, and installs the packages the site's programs run with.
#
#   bash waystone-info.sh DIRECTORY COMMIT_FILE
#
# DIRECTORY is replaced as a whole, and only once the new checkout beside it is complete: after any failure the one before
# is still there. It must be new or carry the mark of this script (MARKER); any other directory is refused. COMMIT_FILE
# gets the commit, for the evidence. WAYSTONE_INFO_DIR names a local checkout to copy instead of fetching the commit;
# COMMIT_FILE then says so. Neither of the two directories may be inside the other, and COMMIT_FILE is outside DIRECTORY.
# Needs git, tar, Node.js and npm, and the internet.
#
# The new checkout may hold symbolic links to anywhere, and this runs as root: nothing is written, deleted or installed
# through a name in it. Each file is made under a new name and renamed (write_new), and npm runs in a directory of its own.
set -euo pipefail

die() {
  echo "waystone-info.sh: $*" >&2
  exit 1
}

if (($# != 2)); then
  echo "usage: waystone-info.sh DIRECTORY COMMIT_FILE" >&2
  exit 2
fi
# Writes the line TEXT to FILE: a new regular file beside it takes its name, so a link or a file there is replaced and
# never opened. write_new TEXT FILE
write_new() {
  local file
  file="$(mktemp "$2.XXXXXX")"
  echo "$1" >"${file}"
  chmod 0644 "${file}"
  mv -fT -- "${file}" "$2" || {
    rm -f -- "${file}"
    die "$2 cannot be replaced"
  }
}

DIRECTORY="$(realpath -m -- "$1")"
# The directory of the file is resolved, the file itself not: a link there is replaced (write_new).
COMMIT_FILE="$(realpath -m -- "$(dirname -- "$2")")/$(basename -- "$2")"
MANIFEST="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/src/__tests__/fixtures/waystone.info/manifest.json"
MARKER=.created-by-waystone-info

# Everything is checked before anything is changed.
if [[ -e "${DIRECTORY}" && (! -f "${DIRECTORY}/${MARKER}" || -L "${DIRECTORY}/${MARKER}") ]]; then
  die "${DIRECTORY} was not created by this script (no ${MARKER} in it); nothing was changed"
fi
if [[ "${COMMIT_FILE}/" == "${DIRECTORY}/"* || -d "${COMMIT_FILE}" || ! -d "$(dirname -- "${COMMIT_FILE}")" ]]; then
  die "COMMIT_FILE $2 is in ${DIRECTORY}, is a directory or has none; nothing was changed"
fi
if [[ -n "${WAYSTONE_INFO_DIR:-}" ]]; then
  source_dir="$(realpath -m -- "${WAYSTONE_INFO_DIR}")"
  [[ -f "${source_dir}/harness/site/run-site.sh" ]] ||
    die "WAYSTONE_INFO_DIR ${WAYSTONE_INFO_DIR} is no checkout of waystone.info; nothing was changed"
  if [[ "${source_dir}/" == "${DIRECTORY}/"* || "${DIRECTORY}/" == "${source_dir}/"* ]]; then
    die "WAYSTONE_INFO_DIR ${WAYSTONE_INFO_DIR} and ${DIRECTORY} are the same or one is in the other; nothing was changed"
  fi
  commit="local copy of ${WAYSTONE_INFO_DIR}"
else
  commit="$(node -p 'JSON.parse(fs.readFileSync(process.argv[1], "utf8")).commit' "${MANIFEST}")"
  [[ "${commit}" =~ ^[0-9a-f]{40}$ ]] || die "no commit in ${MANIFEST}"
fi

# The new checkout is made beside DIRECTORY, on the same file system, so that it takes its place by a rename.
mkdir -p "$(dirname "${DIRECTORY}")"
WORK="$(mktemp -d "${DIRECTORY}.XXXXXX")"
# shellcheck disable=SC2317,SC2329 # called by the trap
cleanup() {
  # Stopped between the two renames: the checkout before goes back.
  if [[ -e "${WORK}/old" && ! -e "${DIRECTORY}" ]]; then mv -T -- "${WORK}/old" "${DIRECTORY}"; fi
  rm -rf "${WORK}"
}
trap cleanup EXIT
NEW="${WORK}/new"
mkdir "${NEW}"
if [[ -n "${WAYSTONE_INFO_DIR:-}" ]]; then
  tar -C "${source_dir}" --exclude=./node_modules --exclude=./.git -cf - . | tar -C "${NEW}" -xf -
else
  git -C "${NEW}" init -q
  git -C "${NEW}" fetch -q --depth 1 https://github.com/waystoneinfo/waystone.info.git "${commit}"
  git -C "${NEW}" checkout -q --detach "${commit}"
  head="$(git -C "${NEW}" rev-parse HEAD)"
  [[ "${head}" == "${commit}" ]] || die "fetched ${head} instead of ${commit}"
fi
# npm would empty and fill a node_modules that is a link, and follow the links of workspaces: it gets only copies of the
# two manifests. The site needs @noble/curves and @noble/hashes, plain JavaScript without install scripts: none runs.
mkdir "${WORK}/npm"
cp -- "${NEW}/package.json" "${NEW}/package-lock.json" "${WORK}/npm/"
(cd "${WORK}/npm" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
rm -rf -- "${NEW}/node_modules"
mv -T -- "${WORK}/npm/node_modules" "${NEW}/node_modules"
write_new "${commit}" "${NEW}/${MARKER}"

if [[ -e "${DIRECTORY}" ]]; then mv -T -- "${DIRECTORY}" "${WORK}/old"; fi
mv -T -- "${NEW}" "${DIRECTORY}"
write_new "${commit}" "${COMMIT_FILE}"
echo "== waystoneinfo/waystone.info: ${commit}"
