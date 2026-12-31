#!/usr/bin/env bash
# agent-resources: cpus=2
#
# DRAFT rules, not Bitcoin consensus; the coins have no value. Builds Bitcoin Core 31.3 from the pinned release tarball
# with waystone-experimental-v31.3.patch and checks it (README.md): the test vectors of the drafts in the node's own code,
# scenario.mjs with the rules on and off, and that chain data of another chain is refused untouched. Every node it starts
# is isolated and ephemeral: regtest, no P2P, RPC on 127.0.0.1 with a cookie, a data directory that is deleted at the
# end. Not part of `npm test`; run it on purpose:
#
#   WAYSTONE_HARNESS=1 bash harness/regtest-node/run.sh [build]
#
# Needs Ubuntu 24.04 (or similar) with root for the build packages, Python 3.12 and Node.js 24. `build` stops after the
# build. WAYSTONE_CORE_DIR keeps the build between runs, WAYSTONE_BUILD_JOBS limits its parallel jobs (1 on a host with
# 2 GiB of memory, which also needs 2 GiB of swap), WAYSTONE_EVIDENCE_DIR receives the verdicts of the scenario.
# WAYSTONE_LIBRARY, the directory packages/waystone of DFXswiss/packages after `npm run build`, adds the comparison of the
# node with @dfx.swiss/waystone in both directions.
set -euo pipefail

if [[ "${WAYSTONE_HARNESS:-}" != "1" ]]; then
  echo "Refusing to run: set WAYSTONE_HARNESS=1 to start the experimental regtest harness." >&2
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERSION=31.3
TARBALL="bitcoin-${VERSION}.tar.gz"
URL="https://bitcoincore.org/bin/bitcoin-core-${VERSION}/${TARBALL}"
# SHA-256 of the release tarball as published in https://bitcoincore.org/bin/bitcoin-core-31.3/SHA256SUMS.
TARBALL_SHA256=f8fcd5f3dac6bde0b6de7ea3f4b3b72aa2c302d858e20830757df2201d9b3550
PATCH="${HERE}/waystone-experimental-v${VERSION}.patch"
CORE_DIR="${WAYSTONE_CORE_DIR:-${HOME}/.cache/dfx-waystone-core}"
SRC="${CORE_DIR}/bitcoin-${VERSION}"
BIN="${SRC}/build/bin"
PATCH_SHA256="$(sha256sum "${PATCH}" | cut -d' ' -f1)"

build() {
  if [[ -x "${BIN}/bitcoind" && -f "${CORE_DIR}/patch.sha256" && "$(cat "${CORE_DIR}/patch.sha256")" == "${PATCH_SHA256}" ]]; then
    echo "== reusing the build in ${SRC} (patch ${PATCH_SHA256})"
    return
  fi
  if ! command -v cmake >/dev/null || ! dpkg -s libevent-dev libboost-dev libssl-dev >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential cmake pkgconf python3 libevent-dev libboost-dev libssl-dev
  fi
  mkdir -p "${CORE_DIR}"
  [[ -f "${CORE_DIR}/${TARBALL}" ]] || curl -sSfL "${URL}" -o "${CORE_DIR}/${TARBALL}"
  echo "${TARBALL_SHA256}  ${CORE_DIR}/${TARBALL}" | sha256sum -c -
  rm -rf "${SRC}" "${CORE_DIR}/patch.sha256"
  tar xzf "${CORE_DIR}/${TARBALL}" -C "${CORE_DIR}"
  (cd "${SRC}" && patch -p1 < "${PATCH}")
  cmake -S "${SRC}" -B "${SRC}/build" -DBUILD_GUI=OFF -DENABLE_WALLET=OFF -DBUILD_TESTS=OFF -DBUILD_BENCH=OFF \
    -DBUILD_FUZZ_BINARY=OFF -DENABLE_IPC=OFF -DWITH_ZMQ=OFF -DBUILD_UTIL=OFF -DBUILD_TX=OFF -DBUILD_WALLET_TOOL=OFF \
    -DBUILD_KERNEL_LIB=OFF
  cmake --build "${SRC}/build" -j"${WAYSTONE_BUILD_JOBS:-$(nproc)}" --target bitcoind bitcoin-cli waystone-draft-vectors
  echo "${PATCH_SHA256}" > "${CORE_DIR}/patch.sha256"
}

WORK=""
PID=""
teardown() {
  if [[ -n "${PID}" ]]; then
    kill "${PID}" 2>/dev/null || true
    wait "${PID}" 2>/dev/null || true
  fi
  [[ -z "${WORK}" ]] || rm -rf "${WORK}"
}

fail() {
  echo "expectation failed: $*" >&2
  exit 1
}

# Isolated: no listening socket, no outbound peer, no DNS seeds, RPC on loopback with a cookie.
node_flags() {
  echo -datadir="$1" -listen=0 -connect=0 -dnsseed=0 -fixedseeds=0 -natpmp=0 -server=1 -rpcbind=127.0.0.1 \
    -rpcallowip=127.0.0.1 -rpcport="${RPC_PORT}" -printtoconsole=0
}

start_node() { # DATADIR CHAIN WAYSTONEEXPERIMENTAL [OPTION...]
  RPC_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
  CLI=("${BIN}/bitcoin-cli" -chain="$2" -datadir="$1" -rpcport="${RPC_PORT}")
  # shellcheck disable=SC2046
  "${BIN}/bitcoind" -chain="$2" -waystoneexperimental="$3" $(node_flags "$1") "${@:4}" &
  PID=$!
  for _ in $(seq 1 120); do
    if "${CLI[@]}" getblockcount >/dev/null 2>&1; then return; fi
    kill -0 "${PID}" 2>/dev/null || fail "the node ended"
    sleep 0.5
  done
  fail "the node does not answer"
}

stop_node() {
  "${CLI[@]}" stop >/dev/null
  wait "${PID}" || fail "the node ended with an error"
  PID=""
}

run_phase() { # PHASE WAYSTONEEXPERIMENTAL [OPTION...]
  local dir="${WORK}/$1"
  mkdir "${dir}"
  start_node "${dir}" regtest "$2" "${@:3}"
  RPC_PORT="${RPC_PORT}" DATADIR="${dir}" PHASE="$1" EVIDENCE="${EVIDENCE_DIR}/$1.json" node "${HERE}/scenario.mjs"
  stop_node
}

snapshot() { (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum); }

refused() { # DATADIR WAYSTONEEXPERIMENTAL MESSAGE [OPTION...]
  local dir="$1" flag="$2" message="$3" before output
  shift 3
  before="$(snapshot "${WORK}")"
  # shellcheck disable=SC2046
  if output="$(timeout 60 "${BIN}/bitcoind" -chain=regtest -waystoneexperimental="${flag}" $(node_flags "${dir}") "$@" 2>&1)"; then
    fail "the node accepted the data directory ${dir}"
  fi
  [[ "${output}" == *"${message}"* ]] || fail "the refusal says: ${output}"
  [[ "$(snapshot "${WORK}")" == "${before}" ]] || fail "the refusal of ${dir} changed files"
}

# Uses the directories that the two phases left behind.
data_directories() {
  local enforced="${WORK}/enforced" vanilla="${WORK}/vanilla" height
  refused "${vanilla}" 1 "holds a chain without version 3"
  refused "${vanilla}" 1 "holds a chain without version 3" -reindex
  mkdir "${WORK}/new"
  refused "${WORK}/new" 1 "holds a chain without version 3" -blocksdir="${vanilla}"
  refused "${enforced}" 0 "holds a chain of version '3'"
  refused "${enforced}" 0 "holds a chain of version '3'" -reindex
  echo 2 > "${enforced}/regtest/waystone_rules_version"
  refused "${enforced}" 1 "holds a chain of version '2'"
  echo 3 > "${enforced}/regtest/waystone_rules_version"
  height="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).block.height' "${EVIDENCE_DIR}/enforced.json")"
  start_node "${enforced}" regtest 1
  [[ "$("${CLI[@]}" getblockcount)" == "${height}" ]] || fail "the chain is not at height ${height} after a restart"
  stop_node
  start_node "${WORK}/new" signet 1
  "${CLI[@]}" getblockchaininfo | grep -q '"waystone_rules_version": 0,' || fail "the option has an effect on signet"
  stop_node
  echo "== data directories: another chain and another version refused and left unchanged; own chain resumed; no effect on signet"
}

build
if [[ "${1:-}" == "build" ]]; then
  # Only the build (used by the explorer and site scripts); no node is started.
  exit 0
fi
trap teardown EXIT
WORK="$(mktemp -d /tmp/dfx-waystone-regtest.XXXXXX)"
EVIDENCE_DIR="${WAYSTONE_EVIDENCE_DIR:-$(mktemp -d /tmp/dfx-waystone-evidence.XXXXXX)}"
mkdir -p "${EVIDENCE_DIR}"
"${BIN}/bitcoind" -version | head -n 1
echo "== patch sha256 ${PATCH_SHA256}"

echo "== test vectors in the node's code"
"${BIN}/waystone-draft-vectors" schnorr "${HERE}/reference/drafts/test-vectors.csv"
"${BIN}/waystone-draft-vectors" points "${HERE}/reference/drafts/point-test-vectors.csv"
PYTHONDONTWRITEBYTECODE=1 python3 "${HERE}/reference/secp521r1_vectors.py" "${WORK}/points.csv" "${WORK}/schnorr.csv"
"${BIN}/waystone-draft-vectors" points "${WORK}/points.csv"
"${BIN}/waystone-draft-vectors" schnorr "${WORK}/schnorr.csv"
"${BIN}/waystone-draft-vectors" faults "${HERE}/reference/drafts/test-vectors.csv"
PYTHONDONTWRITEBYTECODE=1 python3 "${HERE}/reference/shrincs_vectors.py" "${WORK}/shrincs-vectors.csv"
"${BIN}/waystone-draft-vectors" shrincs "${WORK}/shrincs-vectors.csv"

run_phase enforced 1
run_phase vanilla 0
data_directories
if [[ -n "${WAYSTONE_LIBRARY:-}" ]]; then
  echo "== the node and @dfx.swiss/waystone in ${WAYSTONE_LIBRARY}"
  node "${HERE}/library.mjs" "${WAYSTONE_LIBRARY}"
  export VECTORS="${WAYSTONE_LIBRARY}/src/__tests__/fixtures/wayscript-kat.json"
  run_phase library 1 -par=1
fi
echo "== evidence in ${EVIDENCE_DIR}"
