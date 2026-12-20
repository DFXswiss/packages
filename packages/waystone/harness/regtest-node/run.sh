#!/usr/bin/env bash
# agent-resources: cpus=2
#
# EXPERIMENTAL Waystone regtest harness (opt-in). Builds Bitcoin Core 31.3 from the pinned release tarball with
# waystone-experimental-v31.3.patch, starts one isolated, ephemeral regtest node (no P2P listening, no outbound
# connections, RPC bound to 127.0.0.1 with a cookie), runs scenario.mjs with the experimental rules on and once with
# them off, and deletes the node's data directory at the end. It never touches another chain, a shared service or a
# secret. Not part of `npm test`; run it on purpose:
#
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/regtest-node/run.sh
#
# Needs Ubuntu 24.04 (or similar) with root for the build packages, Node.js 24 and a built @dfx.swiss/waystone
# (`npx lerna run build --scope @dfx.swiss/waystone`). WAYSTONE_CORE_DIR keeps the build between runs.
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
  rm -rf "${SRC}"
  tar xzf "${CORE_DIR}/${TARBALL}" -C "${CORE_DIR}"
  (cd "${SRC}" && patch -p1 < "${PATCH}")
  cmake -S "${SRC}" -B "${SRC}/build" -DBUILD_GUI=OFF -DENABLE_WALLET=OFF -DBUILD_TESTS=OFF -DBUILD_BENCH=OFF \
    -DBUILD_FUZZ_BINARY=OFF -DENABLE_IPC=OFF -DWITH_ZMQ=OFF -DBUILD_UTIL=OFF -DBUILD_TX=OFF -DBUILD_WALLET_TOOL=OFF \
    -DBUILD_KERNEL_LIB=OFF
  # WAYSTONE_BUILD_JOBS limits the parallel jobs, e.g. 1 on a host with 2 GiB of memory (default: every core).
  cmake --build "${SRC}/build" -j"${WAYSTONE_BUILD_JOBS:-$(nproc)}" --target bitcoind bitcoin-cli
  echo "${PATCH_SHA256}" > "${CORE_DIR}/patch.sha256"
}

DATADIR=""
PID=""
teardown() {
  if [[ -n "${PID}" ]] && kill -0 "${PID}" 2>/dev/null; then
    "${BIN}/bitcoin-cli" -regtest -datadir="${DATADIR}" -rpcport="${RPC_PORT}" stop >/dev/null 2>&1 || kill "${PID}" || true
    wait "${PID}" 2>/dev/null || true
  fi
  if [[ -n "${DATADIR}" ]]; then
    rm -rf "${DATADIR}"
    echo "== teardown: node stopped, ${DATADIR} removed"
  fi
  DATADIR=""
  PID=""
}
trap teardown EXIT

run_phase() {
  local phase="$1" flag="$2"
  DATADIR="$(mktemp -d /tmp/dfx-waystone-regtest.XXXXXX)"
  RPC_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
  # Isolated: regtest only, no listening socket, no outbound peer, no DNS seeds, RPC on loopback with a cookie.
  "${BIN}/bitcoind" -regtest -datadir="${DATADIR}" -waystoneexperimental="${flag}" -listen=0 -connect=0 -dnsseed=0 \
    -fixedseeds=0 -natpmp=0 -server=1 -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1 -rpcport="${RPC_PORT}" -printtoconsole=0 &
  PID=$!
  for _ in $(seq 1 60); do
    "${BIN}/bitcoin-cli" -regtest -datadir="${DATADIR}" -rpcport="${RPC_PORT}" getblockcount >/dev/null 2>&1 && break
    sleep 0.5
  done
  RPC_PORT="${RPC_PORT}" DATADIR="${DATADIR}" PHASE="${phase}" EVIDENCE="${EVIDENCE_DIR}/${phase}.json" \
    node "${HERE}/scenario.mjs"
  echo "== ${phase}: debug.log lines about the rejected blocks"
  grep -E "ConnectBlock|mandatory-script-verify|InvalidChainFound|Schnorr" "${DATADIR}/regtest/debug.log" | tail -n 20 || true
  teardown
}

# History (optional, WAYSTONE_HISTORY_BIN = the bin directory of a build of the previous patch): that node makes a chain
# with the demo spends (0xa1/0xa3) of the earlier network, then this build revalidates every block of it from scratch
# (-reindex, verifychain level 4) and must reach the same tip. Waystone v2 only adds the key 0xa7, so history stays valid.
run_history() {
  local old="$1" tip height
  DATADIR="$(mktemp -d /tmp/dfx-waystone-history.XXXXXX)"
  RPC_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
  local flags=(-regtest -datadir="${DATADIR}" -waystoneexperimental=1 -listen=0 -connect=0 -dnsseed=0 -fixedseeds=0
    -natpmp=0 -server=1 -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1 -rpcport="${RPC_PORT}" -printtoconsole=0)
  local cli=("${BIN}/bitcoin-cli" -regtest -datadir="${DATADIR}" -rpcport="${RPC_PORT}")
  "${old}/bitcoind" "${flags[@]}" &
  PID=$!
  for _ in $(seq 1 60); do "${cli[@]}" getblockcount >/dev/null 2>&1 && break; sleep 0.5; done
  "${old}/bitcoind" -version | head -n 1
  RPC_PORT="${RPC_PORT}" DATADIR="${DATADIR}" PHASE=history-v1 EVIDENCE="${EVIDENCE_DIR}/history-v1.json" \
    node "${HERE}/scenario.mjs" >/dev/null
  tip="$("${cli[@]}" getbestblockhash)"
  height="$("${cli[@]}" getblockcount)"
  "${cli[@]}" stop >/dev/null
  wait "${PID}" || true
  "${BIN}/bitcoind" "${flags[@]}" -reindex &
  PID=$!
  for _ in $(seq 1 240); do
    [[ "$("${cli[@]}" getblockcount 2>/dev/null || echo -1)" == "${height}" ]] && break
    sleep 0.5
  done
  [[ "$("${cli[@]}" getbestblockhash)" == "${tip}" ]] || { echo "history: the tip differs after -reindex" >&2; exit 1; }
  [[ "$("${cli[@]}" verifychain 4 0)" == "true" ]] || { echo "history: verifychain failed" >&2; exit 1; }
  echo "{\"phase\":\"history\",\"previousNode\":\"$("${old}/bitcoind" -version | head -n 1)\",\"height\":${height},\"tip\":\"${tip}\",\"reindexedTip\":\"${tip}\",\"verifychain\":true}" \
    > "${EVIDENCE_DIR}/history.json"
  echo "== history: ${height} blocks of the previous node revalidated by this build (-reindex, verifychain 4), tip ${tip}"
  teardown
}

build
if [[ "${1:-}" == "build" ]]; then
  # Only the build (used by ../explorer/run-explorer.sh); no node is started.
  trap - EXIT
  exit 0
fi
"${BIN}/bitcoind" -version | head -n 1
echo "== patch sha256 ${PATCH_SHA256}"
EVIDENCE_DIR="${WAYSTONE_EVIDENCE_DIR:-$(mktemp -d /tmp/dfx-waystone-evidence.XXXXXX)}"
mkdir -p "${EVIDENCE_DIR}"
run_phase enforced 1
run_phase vanilla 0
if [[ -n "${WAYSTONE_HISTORY_BIN:-}" ]]; then run_history "${WAYSTONE_HISTORY_BIN}"; fi
echo "== evidence in ${EVIDENCE_DIR}"
