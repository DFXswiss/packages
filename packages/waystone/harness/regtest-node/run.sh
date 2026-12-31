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

# Every entry with its type, mode, size, time of change and link target, and the hash of every file.
snapshot() { (cd "$1" && find . -printf '%p %y %m %s %T@ %l\n' | sort && find . -type f -print0 | sort -z | xargs -0 sha256sum); }

REFUSALS=0
CHAIN_OPTION=-chain=regtest

refused() { # DATADIR WAYSTONEEXPERIMENTAL MESSAGE [OPTION...]
  local dir="$1" flag="$2" message="$3" before output
  shift 3
  before="$(snapshot "${WORK}")"
  # shellcheck disable=SC2046,SC2086
  if output="$(timeout 60 "${BIN}/bitcoind" ${CHAIN_OPTION} -waystoneexperimental="${flag}" $(node_flags "${dir}") "$@" 2>&1)"; then
    fail "the node accepted the data directory ${dir}"
  fi
  [[ "${output}" == *"${message}"* ]] || fail "the refusal of ${dir} $* says: ${output}"
  [[ "$(snapshot "${WORK}")" == "${before}" ]] || fail "the refusal of ${dir} $* changed files"
  REFUSALS=$((REFUSALS + 1))
}

fresh() { # NAME; sets NEW to a new, empty data directory
  NEW="${WORK}/$1"
  mkdir "${NEW}"
}

# Uses the directories that the two phases left behind.
data_directories() {
  local enforced="${WORK}/enforced" vanilla="${WORK}/vanilla" missing="${WORK}/missing" foreign="${WORK}/foreign"
  local height old flag message written link option own output
  mkdir "${WORK}/empty" "${foreign}"
  for old in "${enforced}" "${vanilla}" "${foreign}"; do
    echo '# kept' > "${old}/bitcoin.conf"
    echo '{}' > "${old}/existing.json"
  done
  # A directory of regtest for a node with the rules, and one of the rules for a node without them. `written` refuses a path
  # that the node would write to: with the rules every one but its default, without them one in a marked directory.
  for flag in 1 0; do
    if ((flag)); then
      old="${vanilla}" message="holds a chain without version 3" written="is not the default" link="is a link"
    else
      old="${enforced}" message="holds a chain of version '3'" written="holds a chain of version '3'" link="holds a chain of version '3'"
    fi
    mkdir "${WORK}/refused-${flag}"
    # The old data directory, also with fresh blocks
    refused "${old}" "${flag}" "${message}"
    refused "${old}" "${flag}" "${message}" -reindex
    refused "${old}" "${flag}" "${message}" -blocksdir="${WORK}/empty"
    refused "${old}" "${flag}" "${message}" -blocksdir="${WORK}/empty" -reindex
    refused "${old}" "${flag}" "${message}" -nosettings
    # A fresh data directory with the old blocks, set in each source of settings
    fresh "refused-${flag}/command-line"
    refused "${NEW}" "${flag}" "${written}" -blocksdir="${old}"
    refused "${NEW}" "${flag}" "${written}" -blocksdir="${old}" -reindex
    refused "${NEW}" "${flag}" "${written}" -blocksdir="${old}/regtest"
    fresh "refused-${flag}/config"
    printf '[regtest]\nblocksdir=%s\n' "${old}" > "${NEW}/bitcoin.conf"
    refused "${NEW}" "${flag}" "${written}"
    refused "${NEW}" "${flag}" "${written}" -reindex
    fresh "refused-${flag}/include"
    echo 'includeconf=more.conf' > "${NEW}/bitcoin.conf"
    printf '[regtest]\nblocksdir=%s\n' "${old}" > "${NEW}/more.conf"
    refused "${NEW}" "${flag}" "${written}"
    fresh "refused-${flag}/settings"
    mkdir "${NEW}/regtest"
    printf '{"blocksdir": "%s"}\n' "${old}" > "${NEW}/regtest/settings.json"
    refused "${NEW}" "${flag}" "${written}"
    refused "${NEW}" "${flag}" "${written}" -reindex
    fresh "refused-${flag}/settings-with-chain" # which comes too late to change the chain
    mkdir "${NEW}/regtest"
    echo 'chain=regtest' > "${NEW}/bitcoin.conf"
    printf '{"chain": "signet", "blocksdir": "%s"}\n' "${old}" > "${NEW}/regtest/settings.json"
    CHAIN_OPTION='' refused "${NEW}" "${flag}" "${written}"
    fresh "refused-${flag}/other-settings"
    printf '{"blocksdir": "%s"}\n' "${old}" > "${NEW}/own.json"
    refused "${NEW}" "${flag}" "${written}" -settings="${NEW}/own.json"
    # A blocks directory that does not exist
    refused "${old}" "${flag}" "does not exist" -blocksdir="${missing}"
    fresh "refused-${flag}/missing"
    refused "${NEW}" "${flag}" "does not exist" -blocksdir="${missing}"
    printf '[regtest]\nblocksdir=%s\n' "${missing}" > "${NEW}/bitcoin.conf"
    refused "${NEW}" "${flag}" "does not exist"
    # Single files, new and existing, in the old network directory and in the data directory above it
    fresh "refused-${flag}/files"
    for option in settings debuglogfile pid rpccookiefile; do
      refused "${NEW}" "${flag}" "${written}" -"${option}"="${old}/regtest/new-file"
      refused "${NEW}" "${flag}" "${written}" -"${option}"="${old}/new-file"
      refused "${NEW}" "${flag}" "${written}" -"${option}"="${old}/existing.json"
    done
    for option in debuglogfile pid rpccookiefile; do
      refused "${NEW}" "${flag}" "${written}" -"${option}"="${old}/bitcoin.conf"
      refused "${NEW}" "${flag}" "${written}" -"${option}"="${old}/regtest/blocks/blk00000.dat"
    done
    # settings.json can name another file for its own next version
    fresh "refused-${flag}/moved-settings"
    mkdir "${NEW}/regtest"
    printf '{"settings": "%s"}\n' "${old}/regtest/new-file" > "${NEW}/regtest/settings.json"
    refused "${NEW}" "${flag}" "${written}"
    # Harmless paths whose temporary files are links to old blocks
    fresh "refused-${flag}/temporary"
    mkdir "${NEW}/other"
    echo '{}' > "${NEW}/other/settings.json"
    ln -s "${old}/regtest/blocks/blk00000.dat" "${NEW}/other/settings.json.tmp"
    ln -s "${old}/regtest/blocks/blk00000.dat" "${NEW}/other/cookie.tmp"
    refused "${NEW}" "${flag}" "${written}" -settings="${NEW}/other/settings.json"
    refused "${NEW}" "${flag}" "${written}" -rpccookiefile="${NEW}/other/cookie"
    # The old directory as the parent, and links to it
    refused "${old}/regtest" "${flag}" "${message}"
    fresh "refused-${flag}/link"
    ln -s "${old}/regtest" "${NEW}/regtest"
    refused "${NEW}" "${flag}" "${message}"
    fresh "refused-${flag}/blocks-link"
    mkdir "${NEW}/regtest"
    ln -s "${old}/regtest/blocks" "${NEW}/regtest/blocks"
    refused "${NEW}" "${flag}" "${message}"
    fresh "refused-${flag}/log-link"
    mkdir "${NEW}/regtest"
    ln -s "${old}/regtest/debug.log" "${NEW}/regtest/debug.log"
    refused "${NEW}" "${flag}" "${link}"
    fresh "refused-${flag}/dead-link"
    mkdir "${NEW}/regtest"
    ln -s "${missing}" "${NEW}/regtest/blocks"
    refused "${NEW}" "${flag}" "is a link"
    # Links at any depth of a directory in use
    own="${WORK}/refused-${flag}/own"
    if ((flag)); then cp -a "${enforced}" "${own}"; else cp -a "${vanilla}" "${own}"; fi
    mkdir -p "${own}/regtest/indexes"
    ln -s "${old}/regtest/blocks/index" "${own}/regtest/indexes/txindex"
    refused "${own}" "${flag}" "${link}" -txindex -reindex
    rm "${own}/regtest/indexes/txindex"
    for option in settings.json.tmp .cookie.tmp bitcoind.pid .lock blocks/blk00001.dat; do
      rm -f "${own}/regtest/${option}"
      ln -s "${old}/regtest/blocks/blk00000.dat" "${own}/regtest/${option}"
      refused "${own}" "${flag}" "${link}"
      rm "${own}/regtest/${option}"
      if ((flag)); then
        ln "${old}/regtest/blocks/blk00000.dat" "${own}/regtest/${option}"
        refused "${own}" "${flag}" "a hard link"
        rm "${own}/regtest/${option}"
      fi
    done
    # Settings that cannot be read
    fresh "refused-${flag}/broken"
    mkdir "${NEW}/regtest"
    echo '{"blocksdir": ' > "${NEW}/regtest/settings.json"
    refused "${NEW}" "${flag}" "Settings file could not be read"
  done
  # With the rules also a directory without any chain is no place to write to, and a new directory holds nothing else.
  fresh refused-1/foreign
  refused "${NEW}" 1 "is not the default" -blocksdir="${foreign}"
  refused "${NEW}" 1 "is not the default" -walletdir="${foreign}"
  for option in settings debuglogfile pid rpccookiefile; do
    refused "${NEW}" 1 "is not the default" -"${option}"="${foreign}/existing.json"
    refused "${NEW}" 1 "is not the default" -"${option}"="${foreign}/new-file"
  done
  mkdir "${NEW}/regtest"
  echo kept > "${NEW}/regtest/notes"
  refused "${NEW}" 1 "is nothing that this node creates"
  rm "${NEW}/regtest/notes"
  touch "${NEW}/regtest/debug.log"
  refused "${NEW}" 1 "does not belong into a new data directory"
  # Another chain inside the directory of this one: mainnet, started and stopped there
  own="${WORK}/nested"
  cp -a "${enforced}" "${own}"
  mkdir "${own}/regtest/archive"
  start_node "${own}/regtest/archive" main 0
  stop_node
  [[ -s "${own}/regtest/archive/blocks/blk00000.dat" ]] || fail "no nested chain"
  refused "${own}" 1 "is nothing that this node creates"
  refused "${own}" 1 "is nothing that this node creates" -reindex
  for option in debuglogfile pid rpccookiefile; do
    refused "${own}" 1 "is not the default" -"${option}"=archive/blocks/blk00000.dat
    refused "${own}" 1 "is not the default" -"${option}"="${own}/regtest/archive/blocks/blk00000.dat"
    refused "${own}" 1 "is not the default" -"${option}"=blocks/blk00000.dat
  done
  refused "${own}" 1 "is not the default" -settings=archive/settings.json
  refused "${own}" 1 "is not the default" -settings="${own}/regtest/archive/new-file"
  mkdir -p "${own}/regtest/indexes"
  for written in archive {blocks,indexes,wallets,chainstate}/archive; do
    [[ "${written}" == archive ]] || mv "${own}/regtest/archive" "${own}/regtest/${written}"
    printf '{"pid": "%s"}\n' "${written}/blocks/blk00000.dat" > "${WORK}/settings.json"
    refused "${own}" 1 "is nothing that this node creates"
    cp "${own}/regtest/settings.json" "${WORK}/kept.json"
    cp "${WORK}/settings.json" "${own}/regtest/settings.json"
    refused "${own}" 1 "is not the default"
    cp "${WORK}/kept.json" "${own}/regtest/settings.json"
    [[ "${written}" == archive ]] || mv "${own}/regtest/${written}" "${own}/regtest/archive"
  done
  rm -r "${own}" "${WORK}/settings.json" "${WORK}/kept.json"
  # Options that change consensus rules of regtest
  fresh refused-1/rules
  for option in testactivationheight={cltv,csv,segwit,bip34,dersig}@1000 vbparams=taproot:0:999999999999 test=bip94; do
    refused "${NEW}" 1 "cannot be combined with -waystoneexperimental" -"${option}"
  done
  printf '[regtest]\ntestactivationheight=csv@1000\n' > "${NEW}/bitcoin.conf"
  refused "${NEW}" 1 "cannot be combined with -waystoneexperimental"
  # -assumevalid, which skips script checks, from each source
  for option in "$(printf '1%.0s' {1..64})" 1; do
    fresh "refused-1/assumevalid-${#option}"
    refused "${NEW}" 1 "-assumevalid skips script checks" -assumevalid="${option}"
    refused "${enforced}" 1 "-assumevalid skips script checks" -assumevalid="${option}"
    printf '[regtest]\nassumevalid=%s\n' "${option}" > "${NEW}/bitcoin.conf"
    refused "${NEW}" 1 "-assumevalid skips script checks"
    rm "${NEW}/bitcoin.conf"
    mkdir "${NEW}/regtest"
    printf '{"assumevalid": "%s"}\n' "${option}" > "${NEW}/regtest/settings.json"
    refused "${NEW}" 1 "-assumevalid skips script checks"
  done
  start_node "${WORK}/refused-1/rules" regtest 0
  [[ "$("${CLI[@]}" getdeploymentinfo)" == *'"height": 1000'* ]] || fail "an ordinary regtest node ignores -testactivationheight"
  stop_node
  mkdir "${WORK}/new"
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
  # Every path set to its default, and every index; the second start resumes the chain, so the check knows every file that
  # the node creates. No snapshot of the chain state, whose blocks would not be checked, can be loaded.
  fresh own-paths
  for flag in first second third; do
    start_node "${NEW}" regtest 1 -blocksdir="${NEW}" -settings=settings.json -debuglogfile=debug.log -assumevalid=0 \
      -pid="${NEW}/regtest/bitcoind.pid" -rpccookiefile=.cookie -txindex -txospenderindex -coinstatsindex -blockfilterindex
    [[ -s "${NEW}/regtest/bitcoind.pid" && -s "${NEW}/regtest/debug.log" ]] || fail "an own path is not used"
    [[ "${flag}" != first ]] || "${CLI[@]}" generateblock 'raw(51)' '[]' >/dev/null
    [[ "$("${CLI[@]}" getblockcount)" == 1 ]] || fail "the chain with own paths is not resumed"
    if [[ "${flag}" == second ]]; then
      "${CLI[@]}" dumptxoutset "${WORK}/snapshot.dat" latest >/dev/null
      if output="$("${CLI[@]}" loadtxoutset "${WORK}/snapshot.dat" 2>&1)"; then fail "the node loads a snapshot"; fi
      [[ "${output}" == *"not recognized"* ]] || fail "the refusal of a snapshot says: ${output}"
    fi
    stop_node
    [[ "$(cat "${NEW}/regtest/waystone_rules_version")" == 3 && ! -e "${NEW}/regtest/bitcoind.pid" ]] || fail "marker or PID file after the stop"
  done
  echo "== data directories: ${REFUSALS} starts with another path, a link, another chain above or inside, or options that change its rules, refused and nothing changed; own chain resumed; no snapshot loaded; no effect on signet"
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
