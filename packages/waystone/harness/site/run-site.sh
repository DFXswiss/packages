#!/usr/bin/env bash
# agent-resources: cpus=2
#
# EXPERIMENTAL: a disposable copy of waystone.info, the site of the DFX test network v3, on one machine. It listens on
# loopback only and is not the way to change the public deployment (`down` and `reset` DELETE the chain and all state,
# but only in directories that `up` created and marked):
# the patched regtest node (P2P and RPC on 127.0.0.1), electrs (Esplora REST), the explorer (mempool fork, branded by
# configuration plus a minimal patch, backend in esplora mode), the block producer, the status service, the static
# pages (/docs/, /network/, /node/, /status, /licenses/), all behind one nginx on 127.0.0.1:4080. There is NO public
# faucet and no path that mines, pays or reaches the node's RPC: test coins exist only inside this isolated setup (the
# harness mines to its own test address over the node's private loopback RPC, e.g. in `smoke`) and in the
# authenticated DFX wallet-api live workflow (passkey session, limits).
#
#   WAYSTONE_HARNESS=1 bash harness/site/run-site.sh up       # build, start, fill the chain
#   WAYSTONE_HARNESS=1 bash harness/site/run-site.sh status   # health of every service
#   WAYSTONE_HARNESS=1 bash harness/site/run-site.sh smoke    # the end-to-end check (README.md)
#   WAYSTONE_HARNESS=1 bash harness/site/run-site.sh logs     # where the logs are, and their tails
#   WAYSTONE_HARNESS=1 bash harness/site/run-site.sh reset    # down, then up (a fresh chain)
#   WAYSTONE_HARNESS=1 bash harness/site/run-site.sh down     # stop and delete everything
#
# Isolation: one system user per process (lib/network.mjs SERVICE_USERS): the node as waystone-explorer (only it can
# read the node's directory and cookie), electrs as waystone-electrs, the explorer backend as waystone-mempool, nginx
# as waystone-web, the status service as waystone-site, the producer as waystone-producer. electrs, the backend, the
# status service and the producer each have their own node login (rpcauth, new per run) limited by rpcwhitelist; nginx
# has none. Per user and address family an owner rule rejects every packet that does not use the loopback interface
# and one rejects DNS (port 53, also over lo); `smoke` asserts that their counters stay 0. Every listener is on
# 127.0.0.1. No DNS name, no public address, no secret of anyone.
# Needs root on a disposable Ubuntu machine (a work VM), Node.js 22 or later, git and the root `npm ci` of the repository.
set -euo pipefail

if [[ "${WAYSTONE_HARNESS:-}" != "1" ]]; then
  echo "Refusing to run: set WAYSTONE_HARNESS=1 to start the experimental local network site." >&2
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE="$(cd "${HERE}/../.." && pwd)"
EXPLORER_DIR="${PACKAGE}/harness/explorer"
STATE="${WAYSTONE_EXPLORER_DIR:-/var/lib/waystone-explorer}"
SITE_STATE="${WAYSTONE_SITE_DIR:-/var/lib/waystone-site}"
CACHE="${WAYSTONE_CORE_DIR:-${HOME}/.cache/dfx-waystone-core}"
EVIDENCE="${WAYSTONE_SITE_EVIDENCE_DIR:-${HOME}/waystone-site-evidence}"
# The users of lib/network.mjs (SERVICE_USERS); test/run-site.test.mjs checks that both agree.
USER_NAME=waystone-explorer
ELECTRS_USER=waystone-electrs
BACKEND_USER=waystone-mempool
WEB_USER=waystone-web
SITE_USER=waystone-site
PRODUCER_USER=waystone-producer
SERVICE_USERS=("${USER_NAME}" "${ELECTRS_USER}" "${BACKEND_USER}" "${WEB_USER}" "${SITE_USER}" "${PRODUCER_USER}")

# The ports of lib/network.mjs (PORTS); test/run-site.test.mjs checks that both agree.
PORT=4080
PRODUCER_PORT=4082
STATUS_PORT=4083
ELECTRS_PORT=3003
ELECTRUM_PORT=60401
ELECTRS_MONITORING_PORT=4224
BACKEND_PORT=8999
RPC_PORT=18443
P2P_PORT=18444
PEER_RPC_PORT=18643

SITE_URL="${WAYSTONE_SITE_URL:-http://127.0.0.1:${PORT}/}"
APP_URL="${WAYSTONE_APP_URL:-http://localhost:3001/}"
BLOCK_INTERVAL_S="${WAYSTONE_BLOCK_INTERVAL_S:-30}"

# Pinned sources (lib/network.mjs SOURCES holds the same values).
MEMPOOL_TAG=v3.3.2
MEMPOOL_COMMIT=9b75f724f8002fdb78d6e6e5ba004cc75b06bf51
ELECTRS_TAG=v3.3.0
ELECTRS_COMMIT=141215c349d5cfbabf8f2b925f3dcea59fed0510
CORE_VERSION=31.3
# The network of lib/network.mjs: the genesis block and the rules version its node must have.
GENESIS_HASH=4afd0e6341011a3e8157a2d3f29bda85344e8e16a7037236317e07e515b6f87a
RULES_VERSION=3
BRANDING_PATCH="${EXPLORER_DIR}/waystone-branding-${MEMPOOL_TAG}.patch"
CORE_PATCH="${PACKAGE}/harness/regtest-node/waystone-experimental-v${CORE_VERSION}.patch"
# Rust: rustup-init 1.29.4 for the machine's architecture (SHA-256 as published in
# static.rust-lang.org/rustup/archive/1.29.4/<arch>-unknown-linux-gnu/rustup-init.sha256); the toolchains come from the
# pinned sources' own rust-toolchain files (mempool rust/gbt: 1.84, electrs: 1.87).
RUSTUP_VERSION=1.29.4
RUSTUP_SHA256_X86_64=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13
RUSTUP_SHA256_AARCH64=62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125
PLAYWRIGHT_VERSION=1.56.1

CORE_DIR_BIN="${CACHE}/bitcoin-${CORE_VERSION}/build/bin"
CORE_BIN="${STATE}/bin" # root-owned copies every service user may execute
EXPLORER_ROOT="${STATE}/mempool/frontend/dist/mempool/browser"
WWW="${SITE_STATE}/www"
APP="${SITE_STATE}/app"
RUN="${SITE_STATE}/run"
LOGS="${STATE}/logs"
CLI=("${CORE_BIN}/bitcoin-cli" -regtest -datadir="${STATE}/node" -rpcport="${RPC_PORT}")
# The interface for the live harness (harness/live/run-live.sh, README.md "Interface for the live harness"): its
# wallet-api sync gets its own node login with exactly wallet-api's allow-list (RPC_WHITELIST.walletsync), readable only
# by WAYSTONE_SYNC_USER (default root, the user the sync service runs as).
SYNC_USER="${WAYSTONE_SYNC_USER:-root}"
SYNC_COOKIE="${SITE_STATE}/walletsync/.cookie"
SYNC_TARGET="${SITE_STATE}/node-target"

log() { echo "== $*"; }
die() {
  echo "run-site.sh: $*" >&2
  exit 1
}

# `down` and `reset` delete the two state directories, whose default paths a public deployment may use as well. `up`
# therefore creates them itself and marks them. `up`, `smoke` (it mines and replaces ${STATE}/peer), `reset` and `down`
# refuse a directory without the marker before they change anything. `status` and `logs` do not ask for it: they only
# read.
MARKER=.created-by-run-site
require_own_state() {
  local dir
  for dir in "${STATE}" "${SITE_STATE}"; do
    if [[ -e "${dir}" && ! -f "${dir}/${MARKER}" ]]; then
      die "${dir} was not created by this script (no ${MARKER} in it); nothing was stopped, changed or deleted"
    fi
  done
}
create_state() {
  local dir
  require_own_state
  for dir in "${STATE}" "${SITE_STATE}"; do
    [[ ! -e "${dir}" ]] || continue
    mkdir -p "$(dirname "${dir}")"
    mkdir -m 0755 "${dir}"
    : >"${dir}/${MARKER}"
  done
}

as_user() { runuser -u "${USER_NAME}" -- "$@"; }
node_cli() { as_user "${CLI[@]}" "$@"; }
site_cmd() { node "${APP}/site/bin/site.mjs" "$@"; }

# Per service user and address family: one rule rejects every packet that does not leave over lo, one rejects DNS
# (port 53 over any interface, so also the local resolver on 127.0.0.53). `smoke` asserts that both stay at 0.
FIREWALL_RULES=("! -o lo -j REJECT" "-p udp --dport 53 -j REJECT" "-p tcp --dport 53 -j REJECT")
firewall() {
  local action="$1" tool user rule
  for tool in iptables ip6tables; do
    for user in "${SERVICE_USERS[@]}"; do
      id "${user}" >/dev/null 2>&1 || continue
      for rule in "${FIREWALL_RULES[@]}"; do
        # shellcheck disable=SC2086 # the rule is a list of words
        while "${tool}" -C OUTPUT -m owner --uid-owner "${user}" ${rule} 2>/dev/null; do
          # shellcheck disable=SC2086
          "${tool}" -D OUTPUT -m owner --uid-owner "${user}" ${rule}
        done
        # shellcheck disable=SC2086
        [[ "${action}" == "on" ]] && "${tool}" -I OUTPUT 1 -m owner --uid-owner "${user}" ${rule}
      done
    done
  done
  return 0
}

rust() {
  export PATH="${HOME}/.cargo/bin:${PATH}"
  if ! command -v rustup >/dev/null; then
    local init arch sha
    arch="$(uname -m)"
    case "${arch}" in
      x86_64) sha="${RUSTUP_SHA256_X86_64}" ;;
      aarch64) sha="${RUSTUP_SHA256_AARCH64}" ;;
      *) die "no pinned rustup-init for ${arch}" ;;
    esac
    # rustup-init acts on the name it is called by, so the file keeps that name.
    init="$(mktemp -d)/rustup-init"
    curl -sSfL "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${arch}-unknown-linux-gnu/rustup-init" \
      -o "${init}"
    echo "${sha}  ${init}" | sha256sum -c - >/dev/null || die "rustup-init does not match its pinned SHA-256"
    chmod +x "${init}"
    "${init}" -y --no-modify-path --profile minimal --default-toolchain none >/dev/null
    rm -rf "$(dirname "${init}")"
  fi
}

# The toolchain a pinned source names in its rust-toolchain file.
toolchain_of() {
  local name
  name="$(tr -d '[:space:]' <"$1")"
  rustup toolchain list | grep -q "^${name}-" || rustup toolchain install "${name}" --profile minimal >/dev/null
}

# Memory-safe builds (a 2-core / 4 GiB work VM once stopped answering during the Angular build with a 4 GiB heap):
# the components build strictly one after another (Core, electrs, mempool backend, frontend), each only when its cached
# output is missing; cargo and Angular use one job on small machines; the Node heap follows the RAM; a VM below 7 GiB
# gets a swap file (at most 4 GiB, leaving 3 GiB of disk) for the whole build, removed after it.
SWAPFILE=/var/tmp/waystone-build.swap
MEM_MIB="$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)"
CORES="$(nproc)"
# Node heap for the Angular build: RAM minus 1.5 GiB for the system, at least 1.5 GiB, at most 4 GiB.
NODE_HEAP_MIB=$((MEM_MIB - 1536))
((NODE_HEAP_MIB < 1536)) && NODE_HEAP_MIB=1536
((NODE_HEAP_MIB > 4096)) && NODE_HEAP_MIB=4096
# cargo jobs: one on two cores or fewer (rocksdb's C++ units need about 1 GiB each), else the cores minus one.
CARGO_JOBS=$((CORES <= 2 ? 1 : CORES - 1))
build_memory() {
  if [[ "$1" == "on" ]]; then
    if ((MEM_MIB < 7 * 1024)) && [[ ! -f "${SWAPFILE}" ]] && ! swapon --show | grep -q .; then
      local free_mib size_mib
      free_mib="$(df -m --output=avail /var/tmp | tail -n 1 | tr -d ' ')"
      size_mib=$((free_mib - 3072 < 4096 ? free_mib - 3072 : 4096))
      if ((size_mib >= 1024)); then
        log "${MEM_MIB} MiB RAM: a temporary ${size_mib} MiB swap file for the build"
        if ! { fallocate -l "${size_mib}M" "${SWAPFILE}" && chmod 0600 "${SWAPFILE}" && mkswap "${SWAPFILE}" >/dev/null &&
          swapon "${SWAPFILE}"; }; then
          log "no swap file possible here; the build may run out of memory"
        fi
      else
        log "too little disk for a swap file; the build may run out of memory"
      fi
    fi
  elif [[ -f "${SWAPFILE}" ]]; then
    swapoff "${SWAPFILE}" 2>/dev/null || true
    rm -f "${SWAPFILE}"
  fi
  return 0
}

# A checkout of `url` at `tag` in `dir`, refused unless HEAD is `commit`.
pinned_checkout() {
  local url="$1" tag="$2" commit="$3" dir="$4"
  [[ -d "${dir}/.git" ]] || git clone -q --depth 1 --branch "${tag}" "${url}" "${dir}"
  [[ "$(git -c "safe.directory=${dir}" -C "${dir}" rev-parse HEAD)" == "${commit}" ]] || die "unexpected commit in ${dir}"
}

# electrs: built once per pinned commit; only the binary stays in the cache (the build tree of several GiB is removed).
build_electrs() {
  local src="${CACHE}/electrs-${ELECTRS_COMMIT}" bin="${CACHE}/electrs-${ELECTRS_COMMIT}.bin"
  if [[ ! -x "${bin}" ]]; then
    command -v clang >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq clang cmake >/dev/null
    pinned_checkout https://github.com/mempool/electrs.git "${ELECTRS_TAG}" "${ELECTRS_COMMIT}" "${src}"
    toolchain_of "${src}/rust-toolchain"
    log "electrs: cargo with ${CARGO_JOBS} job(s)"
    (cd "${src}" && cargo build --release --locked --bin electrs -j "${CARGO_JOBS}")
    install -m 0755 "${src}/target/release/electrs" "${bin}"
    rm -rf "${src}"
  fi
  install -m 0755 "${bin}" "${STATE}/bin/electrs"
}

# The explorer: the pinned mempool tag, the minimal patch (backend on 127.0.0.1, the footer's AGPL source notice, the
# display of P2MR inputs and Wayscript signatures), and
# everything else as configuration: mempool-frontend-config.json with CUSTOMIZATION waystone-customize.json (enterprise
# branding: own title, header and footer logo, dashboard widgets; no site_id, so no statistics), the site's icon and
# logo, and the built index.html files rewritten by `site.mjs brand` (title, descriptions, no upstream meta or icons,
# canonical link, the site's links). The upstream favicons are removed from the build.
build_explorer() {
  local mempool="${STATE}/mempool" key build
  # The build is cached per input (pinned commit, patch, configuration, assets, site URL): `reset`, `down` and `up`
  # copy it instead of building again. The frontend's node_modules are removed once its dist exists.
  key="$(cat "${BRANDING_PATCH}" "${EXPLORER_DIR}/mempool-frontend-config.json" "${EXPLORER_DIR}/waystone-customize.json" \
    "${EXPLORER_DIR}"/assets/* "${HERE}/lib/pages.mjs" <(echo "${SITE_URL}") | sha256sum | cut -c1-16)"
  build="${CACHE}/mempool-${MEMPOOL_COMMIT:0:12}-${key}"
  if [[ ! -d "${build}/frontend/dist/mempool/browser" || ! -d "${build}/backend/dist" ]]; then
    pinned_checkout https://github.com/mempool/mempool.git "${MEMPOOL_TAG}" "${MEMPOOL_COMMIT}" "${build}"
    local repo=(git -c "safe.directory=${build}" -C "${build}")
    "${repo[@]}" apply --reverse --check "${BRANDING_PATCH}" 2>/dev/null || "${repo[@]}" apply "${BRANDING_PATCH}"
    cp "${EXPLORER_DIR}/mempool-frontend-config.json" "${EXPLORER_DIR}/waystone-customize.json" "${build}/frontend/"
    cp "${EXPLORER_DIR}/assets/waystone-icon.svg" "${EXPLORER_DIR}/assets/waystone-logo.svg" "${build}/frontend/src/resources/"
    cp "${EXPLORER_DIR}/assets/waystone-network.css" "${build}/frontend/src/resources/"
    # generate-config.js takes src/index.<BASE_MODULE>.<enterprise>.html for a customized build: ours is the upstream
    # index.mempool.html with the site's identity (the same rewrite as for the built files below).
    cp "${build}/frontend/src/index.mempool.html" "${build}/frontend/src/index.mempool.waystone.html"
    WAYSTONE_SITE_URL="${SITE_URL}" node "${APP}/site/bin/site.mjs" brand "${build}/frontend/src/index.mempool.waystone.html"
    toolchain_of "${build}/rust/gbt/rust-toolchain"
    if [[ ! -d "${build}/backend/dist" ]]; then
      log "explorer backend (rust-gbt with ${CARGO_JOBS} cargo job(s))"
      (cd "${build}/backend" && export CARGO_BUILD_JOBS="${CARGO_JOBS}" && npm ci --no-audit --no-fund && npm run build)
    fi
    if [[ ! -d "${build}/frontend/dist/mempool/browser" ]]; then
      log "explorer frontend (one Angular worker, Node heap ${NODE_HEAP_MIB} MiB of ${MEM_MIB} MiB RAM)"
      (
        cd "${build}/frontend"
        export NODE_OPTIONS="--max-old-space-size=${NODE_HEAP_MIB}" NG_BUILD_MAX_WORKERS=1
        CYPRESS_INSTALL_BINARY=0 npm ci --no-audit --no-fund
        npm run generate-themes && npm run generate-config
        npx ng build --configuration production
        npm run copy-themes && rsync -a ./src/resources ./dist/mempool/browser
      )
      rm -rf "${build}/frontend/node_modules"
    fi
  fi
  log "explorer build ${build##*/} -> ${mempool}"
  rm -rf "${mempool}"
  rsync -a --exclude .git --exclude frontend/node_modules "${build}/" "${mempool}/"
  # The upstream asset sync (sync-assets.js) downloads from the upstream CDN; it is never run here.
  rm -rf "${EXPLORER_ROOT}/resources/favicons" "${EXPLORER_ROOT}/favicon.ico"
  find "${EXPLORER_ROOT}" -name index.html -print0 | xargs -0 env WAYSTONE_SITE_URL="${SITE_URL}" \
    node "${APP}/site/bin/site.mjs" brand
  grep -q '"enterprise": "waystone"' "${EXPLORER_ROOT}/resources/customize.js" ||
    die "the build has no waystone customization"
  if grep -q '"site_id"' "${EXPLORER_ROOT}/resources/customize.js"; then die "site_id must never be set"; fi
  chmod -R a+rX,go-w "${mempool}"
}

# nginx only as the site's own program: the Ubuntu package would start the distro service with its default site on
# 0.0.0.0:80 and [::]:80. The package installs with a policy-rc.d that refuses every service start; the distro service
# is stopped and disabled and its default site removed (also when nginx was already installed).
POLICY_RC=/usr/sbin/policy-rc.d
install_nginx() {
  if ! command -v nginx >/dev/null; then
    local own_policy=0
    if [[ ! -e "${POLICY_RC}" ]]; then
      printf '#!/bin/sh\nexit 101\n' >"${POLICY_RC}"
      chmod 0755 "${POLICY_RC}"
      own_policy=1
    fi
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx-light >/dev/null 2>&1 ||
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx >/dev/null
    [[ "${own_policy}" == 0 ]] || rm -f "${POLICY_RC}"
  fi
  distro_nginx_off
}

# The distro's nginx service stays off: stopped, disabled, no default site; a master started from the distro
# configuration (not the site's ${STATE}/web/nginx.conf) is stopped.
distro_nginx_off() {
  if command -v systemctl >/dev/null; then systemctl disable --now nginx >/dev/null 2>&1 || true; fi
  rm -f /etc/nginx/sites-enabled/default
  local pid
  for pid in $(pgrep -f 'nginx: master process' || true); do
    grep -q -- "${STATE}/web/nginx.conf" "/proc/${pid}/cmdline" 2>/dev/null || kill "${pid}" 2>/dev/null || true
  done
  return 0
}

# The site's own code for the service users: lib, bin and the two @noble packages, root-owned and read-only.
install_app() {
  local curves hashes
  curves="$(cd "${PACKAGE}" && node -p "const p=require.resolve('@noble/curves/secp256k1'); p.slice(0, p.lastIndexOf('/@noble/curves/') + 14)")"
  hashes="$(cd "${curves}" && node -p "const p=require.resolve('@noble/hashes/sha2'); p.slice(0, p.lastIndexOf('/@noble/hashes/') + 14)")"
  rm -rf "${APP}"
  mkdir -p "${APP}/site" "${APP}/node_modules/@noble"
  cp -r "${HERE}/bin" "${HERE}/lib" "${APP}/site/"
  cp -r "${curves}" "${APP}/node_modules/@noble/curves"
  cp -r "${hashes}" "${APP}/node_modules/@noble/hashes"
  chmod -R a+rX,go-w "${APP}"
}

# Directories: STATE and its bin, mempool and logs are root's and readable; every service writes only its own 0700
# directory (node, electrs, backend, web).
layout() {
  install -d -m 0755 -o root "${STATE}" "${STATE}/bin" "${STATE}/run" "${LOGS}" "${SITE_STATE}" "${RUN}"
  install -d -m 0700 -o "${USER_NAME}" "${STATE}/node"
  install -d -m 0700 -o "${ELECTRS_USER}" "${STATE}/electrs" "${STATE}/electrs/daemon" "${STATE}/electrs/daemon/regtest"
  install -d -m 0700 -o "${ELECTRS_USER}" "${STATE}/electrs/db" "${STATE}/electrs/daemon/regtest/blocks"
  install -d -m 0700 -o "${BACKEND_USER}" "${STATE}/backend" "${STATE}/backend/cache"
  install -d -m 0700 -o "${WEB_USER}" "${STATE}/web"
  mkdir -p "${EVIDENCE}"
}

build() {
  build_memory on
  # Strictly one after another: Core (../regtest-node/run.sh, cached by its patch hash), electrs, the explorer.
  WAYSTONE_HARNESS=1 bash "${PACKAGE}/harness/regtest-node/run.sh" build
  for user in "${SERVICE_USERS[@]}"; do
    id "${user}" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "${user}"
  done
  install_nginx
  for tool in iptables rsync tcpdump; do
    command -v "${tool}" >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${tool}" >/dev/null
  done
  rust
  layout
  install_app
  build_electrs
  build_explorer
  install -m 0755 "${CORE_DIR_BIN}/bitcoind" "${CORE_DIR_BIN}/bitcoin-cli" "${STATE}/bin/"
  build_memory off
}

# Per-run node logins (rpcauth hash in bitcoin.conf; the password only in the service's own 0700 directory), the RPC
# methods each may call (lib/network.mjs RPC_WHITELIST), and the node's RPC capacity.
node_config() {
  local conf="${STATE}/node/bitcoin.conf" name user file format
  id "${SYNC_USER}" >/dev/null 2>&1 || die "WAYSTONE_SYNC_USER ${SYNC_USER} does not exist"
  {
    echo "# Written by run-site.sh for this run. The cookie (__cookie__) keeps full rights (rpcwhitelistdefault=0)."
    echo "[regtest]"
    echo "rpcwhitelistdefault=0"
    echo "rpcthreads=16"
    echo "rpcworkqueue=256"
  } >"${conf}"
  for name in electrs backend producer status walletsync; do
    format=json
    case "${name}" in
      electrs) user="${ELECTRS_USER}" file="${STATE}/electrs/daemon/regtest/.cookie" format=cookie ;;
      backend) user="${BACKEND_USER}" file="${STATE}/backend/rpc.json" ;;
      producer) user="${PRODUCER_USER}" file="${SITE_STATE}/producer/rpc.json" ;;
      status) user="${SITE_USER}" file="${SITE_STATE}/status/rpc.json" ;;
      # The live harness's wallet-api sync: a cookie-form login (`walletsync:<password>`) any cookie-file reader takes.
      walletsync) user="${SYNC_USER}" file="${SYNC_COOKIE}" format=cookie ;;
    esac
    install -d -m 0700 -o "${user}" "$(dirname "${file}")"
    echo "rpcauth=$(site_cmd rpcauth "${name}" "${file}" "${format}")" >>"${conf}"
    chown "${user}" "${file}"
    echo "rpcwhitelist=${name}:$(node --input-type=module -e "import { RPC_WHITELIST } from '${APP}/site/lib/network.mjs'; console.log(RPC_WHITELIST['${name}'].join(','))")" >>"${conf}"
  done
  chown "${USER_NAME}" "${conf}"
  chmod 0600 "${conf}"
  # Where the live harness finds its node: "<RPC port> <cookie-form login file>" (no secret in this file).
  echo "${RPC_PORT} ${SYNC_COOKIE}" >"${SYNC_TARGET}"
  chmod 0644 "${SYNC_TARGET}"
}

# The node of this state directory runs this network: chain regtest, the rules version and the genesis block above.
require_network_node() {
  local info genesis
  info="$(node_cli getblockchaininfo 2>/dev/null)" || die "the node of ${STATE}/node does not answer on port ${RPC_PORT}"
  [[ "${info}" == *'"chain": "regtest",'* ]] || die "the node does not run the chain regtest"
  [[ "${info}" == *"\"waystone_rules_version\": ${RULES_VERSION},"* ]] ||
    die "the node does not enforce rules version ${RULES_VERSION}"
  genesis="$(node_cli getblockhash 0 2>/dev/null)" || die "the node does not answer getblockhash"
  [[ "${genesis}" == "${GENESIS_HASH}" ]] || die "the node runs another chain (genesis block)"
}

start_node() {
  as_user "${CORE_BIN}/bitcoind" -regtest -datadir="${STATE}/node" -waystoneexperimental=1 -txindex=1 -listen=1 \
    -bind=127.0.0.1:18444 -listenonion=0 -discover=0 -connect=0 -dnsseed=0 -fixedseeds=0 -natpmp=0 -server=1 \
    -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1 -rpcport="${RPC_PORT}" -daemon
  for _ in $(seq 1 60); do node_cli getblockcount >/dev/null 2>&1 && break; sleep 0.5; done
  node_cli getblockcount >/dev/null 2>&1 || die "the node did not start"
  require_network_node
}

# A fresh chain gets the harness scenario: P2MR funding, valid spends of the key types, rejected blocks. It runs
# as root over the node's private loopback RPC (cookie); its coins stay with its own synthetic keys.
fill_chain() {
  if [[ "$(node_cli getblockcount)" == "0" ]]; then
    RPC_PORT="${RPC_PORT}" DATADIR="${STATE}/node" PHASE=enforced EVIDENCE="${STATE}/run/evidence.json" \
      node "${PACKAGE}/harness/regtest-node/scenario.mjs" >/dev/null
  fi
}

# electrs with its own login: the cookie-file form `electrs:<password>` in its own daemon directory, never the node's.
start_electrs() {
  (cd "${STATE}/electrs" && runuser -u "${ELECTRS_USER}" -- nohup "${STATE}/bin/electrs" -vv --timestamp \
    --network regtest --daemon-dir "${STATE}/electrs/daemon" --db-dir "${STATE}/electrs/db" \
    --daemon-rpc-addr "127.0.0.1:${RPC_PORT}" --jsonrpc-import --address-search --cors '*' \
    --http-addr "127.0.0.1:${ELECTRS_PORT}" --electrum-rpc-addr "127.0.0.1:${ELECTRUM_PORT}" \
    --monitoring-addr "127.0.0.1:${ELECTRS_MONITORING_PORT}" >"${LOGS}/electrs.log" 2>&1 &)
  local height
  height="$(node_cli getblockcount)"
  for _ in $(seq 1 240); do
    [[ "$(curl -sf "http://127.0.0.1:${ELECTRS_PORT}/blocks/tip/height" || true)" -ge "${height}" ]] 2>/dev/null && return 0
    sleep 1
  done
  die "electrs did not index the chain (see ${LOGS}/electrs.log)"
}

# The explorer backend's configuration in its own 0700 directory, with its own login (no cookie), TCP on 127.0.0.1
# only (nginx is another user), no price feed (the price update rate keeps its default; 0 divides by zero in the
# Expires header), no pool list download.
backend_config() {
  local file="${STATE}/backend/mempool-config.json" password
  password="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).password" "${STATE}/backend/rpc.json")"
  (
    umask 077
    cat >"${file}" <<EOF
{
  "MEMPOOL": {
    "OFFICIAL": false, "NETWORK": "regtest", "BACKEND": "esplora", "ENABLED": true, "HTTP_PORT": ${BACKEND_PORT},
    "UNIX_SOCKET_PATH": "", "SPAWN_CLUSTER_PROCS": 0, "API_URL_PREFIX": "/api/v1/", "POLL_RATE_MS": 2000,
    "CACHE_DIR": "${STATE}/backend/cache", "CACHE_ENABLED": false, "INDEXING_BLOCKS_AMOUNT": 0, "EXTERNAL_ASSETS": [],
    "AUTOMATIC_POOLS_UPDATE": false, "POOLS_JSON_URL": "", "POOLS_JSON_TREE_URL": "", "AUDIT": false, "RUST_GBT": true,
    "STDOUT_LOG_MIN_PRIORITY": "info", "USER_AGENT": "waystone.info-local"
  },
  "ESPLORA": {
    "REST_API_URL": "http://127.0.0.1:${ELECTRS_PORT}", "UNIX_SOCKET_PATH": "", "BATCH_QUERY_BASE_SIZE": 1000,
    "RETRY_UNIX_SOCKET_AFTER": 30000, "REQUEST_TIMEOUT": 10000, "FALLBACK_TIMEOUT": 5000, "FALLBACK": [], "MAX_BEHIND_TIP": 2
  },
  "CORE_RPC": { "HOST": "127.0.0.1", "PORT": ${RPC_PORT}, "USERNAME": "backend", "PASSWORD": "${password}", "TIMEOUT": 60000 },
  "DATABASE": { "ENABLED": false },
  "SYSLOG": { "ENABLED": false },
  "STATISTICS": { "ENABLED": false },
  "LIGHTNING": { "ENABLED": false },
  "MAXMIND": { "ENABLED": false },
  "REDIS": { "ENABLED": false },
  "REPLICATION": { "ENABLED": false },
  "STRATUM": { "ENABLED": false },
  "FIAT_PRICE": { "ENABLED": false, "PAID": false, "API_KEY": "" },
  "MEMPOOL_SERVICES": { "API": "", "ACCELERATIONS": false },
  "EXTERNAL_DATA_SERVER": { "MEMPOOL_API": "", "MEMPOOL_ONION": "", "LIQUID_API": "", "LIQUID_ONION": "" }
}
EOF
  )
  chown "${BACKEND_USER}" "${file}"
}

start_backend() {
  backend_config
  (cd "${STATE}/mempool/backend" && runuser -u "${BACKEND_USER}" -- env HOME="${STATE}/backend" \
    MEMPOOL_CONFIG_FILE="${STATE}/backend/mempool-config.json" nohup node --max-old-space-size=2048 dist/index.js \
    >"${LOGS}/backend.log" 2>&1 &)
  for _ in $(seq 1 120); do
    curl -sf -o /dev/null "http://127.0.0.1:${BACKEND_PORT}/api/v1/backend-info" && return 0
    sleep 0.5
  done
  die "the explorer backend did not start (see ${LOGS}/backend.log)"
}

render_site() {
  rm -rf "${WWW}"
  mkdir -p "${WWW}/node" "${WWW}/licenses"
  WAYSTONE_SITE_URL="${SITE_URL}" WAYSTONE_APP_URL="${APP_URL}" WAYSTONE_BLOCK_INTERVAL_S="${BLOCK_INTERVAL_S}" \
    CORE_PATCH_SHA256="$(sha256sum "${CORE_PATCH}" | cut -d' ' -f1)" \
    BRANDING_PATCH_SHA256="$(sha256sum "${BRANDING_PATCH}" | cut -d' ' -f1)" \
    site_cmd render "${WWW}" >/dev/null
  cp "${CORE_PATCH}" "${WWW}/node/"
  cp "${BRANDING_PATCH}" "${WWW}/licenses/"
  cp "${HERE}/LICENSES.md" "${WWW}/licenses/LICENSES.md"
  chmod -R a+rX,go-w "${WWW}"
}

# nginx as waystone-web: its configuration, pid, logs and temporary files in its own directory; it reads only the
# web roots (world-readable) and cannot read the node's directory or any login.
start_nginx() {
  local host web="${STATE}/web"
  host="$(node -p "new URL(process.argv[1]).hostname" "${SITE_URL}")"
  sed -e "s|@RUN@|${web}|g" -e "s|@PORT@|${PORT}|g" -e "s|@HOST@|${host}|g" -e "s|@BACKEND_PORT@|${BACKEND_PORT}|g" \
    -e "s|@ELECTRS_PORT@|${ELECTRS_PORT}|g" -e "s|@STATUS_PORT@|${STATUS_PORT}|g" \
    -e "s|@WWW@|${WWW}|g" -e "s|@EXPLORER_ROOT@|${EXPLORER_ROOT}|g" \
    "${HERE}/nginx.conf.in" >"${web}/nginx.conf"
  grep -q '@[A-Z_]*@' "${web}/nginx.conf" && die "unreplaced placeholder in nginx.conf"
  chown -R "${WEB_USER}" "${web}"
  runuser -u "${WEB_USER}" -- nginx -e "${web}/nginx-error.log" -c "${web}/nginx.conf" -p "${web}"
}

# A service of the site as its own user, its pid in RUN, its output in LOGS.
start_service() {
  local name="$1" user="$2"
  shift 2
  (cd "${APP}" && exec setsid runuser -u "${user}" -- env "$@" WAYSTONE_RPC_PORT="${RPC_PORT}" \
    WAYSTONE_BLOCK_INTERVAL_S="${BLOCK_INTERVAL_S}" node "${APP}/site/bin/site.mjs" "${name}" >"${LOGS}/${name}.log" 2>&1) &
  echo "$!" >"${RUN}/${name}.pid"
}

start_services() {
  start_service status "${SITE_USER}" STATUS_DIR="${SITE_STATE}/status" STATUS_PORT="${STATUS_PORT}"
  start_service producer "${PRODUCER_USER}" PRODUCER_DIR="${SITE_STATE}/producer" PRODUCER_PORT="${PRODUCER_PORT}"
  for port in "${STATUS_PORT}" "${PRODUCER_PORT}"; do
    for _ in $(seq 1 120); do curl -s -o /dev/null "http://127.0.0.1:${port}/" && break; sleep 0.5; done
  done
}

up() {
  require_own_state
  if curl -sf --max-time 3 "http://127.0.0.1:${PORT}/status.json" >/dev/null; then
    # A site that already answers is a success only when it is this one: the state of `up`, with a node of this network.
    [[ -e "${STATE}" && -e "${SITE_STATE}" ]] ||
      die "a site with other directories than ${STATE} and ${SITE_STATE} answers on port ${PORT}; nothing was changed"
    require_network_node
    log "waystone.info already runs on 127.0.0.1:${PORT}"
    status
    return 0
  fi
  create_state
  build
  firewall on
  node_config
  start_node
  fill_chain
  start_electrs
  start_backend
  render_site
  start_nginx
  start_services
  for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:${PORT}/status.json" >/dev/null && break; sleep 1; done
  status
}

status() {
  echo "== waystone.info (EXPERIMENTAL, DFX test network v3 on regtest): ${SITE_URL}"
  echo "   explorer /  API /api/ and /api/v1/ws  docs /docs/  network /network/  node /node/  status /status  (no funding endpoint)"
  echo "   DFX wallet (a separate DFX service, not behind this site): ${APP_URL}"
  echo "   node RPC 127.0.0.1:${RPC_PORT} (private), P2P 127.0.0.1:${P2P_PORT} (compatible nodes on this machine)"
  # Every listener of the site's programs and users, IPv4 and IPv6: status fails when one is not on loopback.
  local loopback=0
  node "${HERE}/bin/site.mjs" listeners | sed 's/^/   /' || loopback=1
  if [[ "${loopback}" == 1 ]]; then
    echo "   NOT LOOPBACK-ONLY: a listener of the site is bound to a non-loopback address (OUT above)"
    return 1
  fi
  # shellcheck disable=SC2016 # JavaScript, not shell
  curl -sf "http://127.0.0.1:${PORT}/status.json" | node -e '
    let text = ""; process.stdin.on("data", (c) => (text += c)).on("end", () => {
      if (!text) { process.exitCode = 1; return; }
      const s = JSON.parse(text);
      console.log(`   overall ${s.ok ? "ok" : "DEGRADED"}, tip ${s.tip ? s.tip.height + " " + s.tip.hash : "unknown"}`);
      for (const [name, svc] of Object.entries(s.services)) console.log(`   ${svc.ok ? "ok  " : "DOWN"} ${name} ${svc.ok ? "" : svc.error}`);
      process.exitCode = s.ok ? 0 : 1;
    });' || {
    echo "   status.json not available or degraded"
    return 1
  }
}

logs() {
  local file
  for file in "${STATE}/node/regtest/debug.log" "${LOGS}/electrs.log" "${LOGS}/backend.log" \
    "${STATE}/web/nginx-error.log" "${STATE}/web/nginx-access.log" "${LOGS}/status.log" "${LOGS}/producer.log"; do
    echo "== ${file}"
    tail -n "${WAYSTONE_LOG_LINES:-15}" "${file}" 2>/dev/null || echo "   (none)"
  done
}

# The second patched node of the smoke test: joins over P2P (addnode 127.0.0.1:18444), must reach the same tip and
# must not mark any block of the network invalid. Runs as waystone-explorer behind the same firewall rules.
peer_check() {
  local dir="${STATE}/peer" cli main_hash peer_hash invalid peers
  rm -rf "${dir}"
  install -d -m 0700 -o "${USER_NAME}" "${dir}"
  cli=("${CORE_BIN}/bitcoin-cli" -regtest -datadir="${dir}" -rpcport="${PEER_RPC_PORT}")
  as_user "${CORE_BIN}/bitcoind" -regtest -waystoneexperimental=1 -addnode=127.0.0.1:18444 -listen=0 -listenonion=0 \
    -discover=0 -dnsseed=0 -fixedseeds=0 -natpmp=0 -server=1 -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1 \
    -datadir="${dir}" -rpcport="${PEER_RPC_PORT}" -daemon >/dev/null
  local result=1
  for _ in $(seq 1 180); do
    main_hash="$(node_cli getbestblockhash)"
    peer_hash="$(as_user "${cli[@]}" getbestblockhash 2>/dev/null || true)"
    [[ -n "${peer_hash}" && "${peer_hash}" == "${main_hash}" ]] && {
      result=0
      break
    }
    sleep 1
  done
  peers="$(as_user "${cli[@]}" getconnectioncount 2>/dev/null || echo 0)"
  invalid="$(as_user "${cli[@]}" getchaintips 2>/dev/null | grep -c '"invalid"' || true)"
  local height
  height="$(as_user "${cli[@]}" getblockcount 2>/dev/null || echo -1)"
  as_user "${cli[@]}" stop >/dev/null 2>&1 || true
  sleep 3
  rm -rf "${dir}"
  echo "{\"synced\":$([[ ${result} == 0 ]] && echo true || echo false),\"height\":${height},\"tip\":\"${peer_hash}\",\"peers\":${peers},\"invalidTips\":${invalid}}" \
    >"${EVIDENCE}/peer.json"
  [[ "${result}" == 0 && "${invalid}" == 0 && "${peers}" -ge 1 ]]
}

# Every TCP/UDP listener on the machine (IPv4 and IPv6) of the site's binaries (nginx, bitcoind, electrs, node, whoever
# runs them, root and www-data included) or of its service users is bound to a loopback address; every other
# non-loopback listener (sshd, the guest agent) is listed as INFO without failing (lib/listeners.mjs on `ss -H -lntup`).
listeners_check() {
  node "${HERE}/bin/site.mjs" listeners >"${EVIDENCE}/listeners.txt" 2>&1
}

# The owner rules have rejected nothing: no service user sent a packet off the loopback interface or a DNS query.
firewall_check() {
  local tool user uid total=0 packets rule
  : >"${EVIDENCE}/firewall.txt"
  for tool in iptables ip6tables; do
    for user in "${SERVICE_USERS[@]}"; do
      uid="$(id -u "${user}")"
      packets="$("${tool}" -L OUTPUT -v -n -x | awk -v uid="${uid}" '$0 ~ "owner UID match " uid "( |$)" && /REJECT/ {s += $1} END {print s + 0}')"
      for rule in "${FIREWALL_RULES[@]}"; do
        # shellcheck disable=SC2086
        "${tool}" -C OUTPUT -m owner --uid-owner "${user}" ${rule} 2>/dev/null || packets=missing
      done
      echo "${tool} ${user} rejected=${packets}" >>"${EVIDENCE}/firewall.txt"
      [[ "${packets}" == 0 ]] || total=1
    done
  done
  [[ "${total}" == 0 ]]
}

# Only the node's user can read the node's directory (and its cookie); no other service user can read another's login.
secrets_check() {
  local bad=0 user file
  : >"${EVIDENCE}/secrets.txt"
  for user in "${SERVICE_USERS[@]}"; do
    for file in "${STATE}/node/regtest/.cookie" "${STATE}/electrs/daemon/regtest/.cookie" "${STATE}/backend/rpc.json" \
      "${STATE}/backend/mempool-config.json" "${SITE_STATE}/producer/rpc.json" "${SITE_STATE}/status/rpc.json" \
      "${SYNC_COOKIE}"; do
      if runuser -u "${user}" -- test -r "${file}"; then
        echo "${user} can read ${file}" >>"${EVIDENCE}/secrets.txt"
        case "${user}:${file}" in
          "${USER_NAME}:${STATE}/node/regtest/.cookie" | "${ELECTRS_USER}:${STATE}/electrs/"* | \
            "${BACKEND_USER}:${STATE}/backend/"* | "${PRODUCER_USER}:${SITE_STATE}/producer/"* | \
            "${SITE_USER}:${SITE_STATE}/status/"*) ;;
          *) bad=1 ;;
        esac
      fi
    done
  done
  [[ "${bad}" == 0 ]]
}

# The live harness's wallet-api sync login: each method of wallet-api's allow-list answers; anything else (a wallet
# call, stop, the network info) is refused by the node with 403.
walletsync_check() {
  local login method code bad=0
  login="$(cat "${SYNC_COOKIE}")"
  : >"${EVIDENCE}/walletsync.txt"
  for method in getblockchaininfo getblockcount getblockhash getblock getrawtransaction scantxoutset generatetoaddress \
    generateblock sendtoaddress stop getnetworkinfo invalidateblock; do
    # Calls without valid parameters: an allowed method answers with a parameter error (HTTP 500 with a JSON-RPC error),
    # a refused one with 403 before it runs. No call here changes the chain.
    # The login goes to curl on stdin, not on its command line.
    code="$(curl -K - -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' <<<"user = \"${login}\"" \
      --data "{\"jsonrpc\":\"1.0\",\"id\":\"w\",\"method\":\"${method}\",\"params\":[\"x\",\"y\",\"z\",\"w\"]}" \
      "http://127.0.0.1:${RPC_PORT}/")"
    echo "${method} ${code}" >>"${EVIDENCE}/walletsync.txt"
    case "${method}" in
      getblockchaininfo | getblockcount | getblockhash | getblock | getrawtransaction | scantxoutset | generatetoaddress | \
        generateblock) [[ "${code}" != 403 && "${code}" != 401 ]] || bad=1 ;;
      *) [[ "${code}" == 403 ]] || bad=1 ;;
    esac
  done
  [[ "${bad}" == 0 ]]
}

smoke() {
  require_own_state
  # The site that answers on the port may belong to a deployment with other directories.
  [[ -e "${STATE}" && -e "${SITE_STATE}" ]] || die "${STATE} and ${SITE_STATE} do not exist; start the site with up"
  curl -sf "http://127.0.0.1:${PORT}/status.json" >/dev/null || die "waystone.info does not run; start it with up"
  mkdir -p "${EVIDENCE}" "${CACHE}/site-tools"
  # Playwright: the machine's own installation with its browsers when it has one (work VMs do), else the pinned version.
  local playwright
  playwright="$(npm root -g)/playwright"
  if [[ ! -f "${playwright}/package.json" ]]; then
    playwright="${CACHE}/site-tools/node_modules/playwright"
    if [[ ! -d "${playwright}" ]]; then
      (cd "${CACHE}/site-tools" && npm init -y >/dev/null && npm install --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}" >/dev/null &&
        npx playwright install --with-deps chromium >/dev/null)
    fi
  fi
  log "Playwright $(node -p "require('${playwright}/package.json').version")"
  local failed=0 dns_pid
  # Every DNS packet on any interface while smoke.mjs runs (it and the browser it drives use only 127.0.0.1).
  tcpdump -Z root -i any -n -U -w "${EVIDENCE}/dns.pcap" 'port 53' >/dev/null 2>&1 &
  dns_pid=$!
  sleep 1
  # The smoke's own test coins come from the isolated setup only: smoke.mjs mines to its own test address over the
  # node's private loopback RPC (cookie, root), never through the site.
  WAYSTONE_SITE_URL="${SITE_URL}" EVIDENCE="${EVIDENCE}" PLAYWRIGHT_DIR="${playwright}" \
    NODE_RPC_PORT="${RPC_PORT}" NODE_COOKIE="${STATE}/node/regtest/.cookie" \
    WAYSTONE_FRONT_API_URL="${WAYSTONE_FRONT_API_URL:-http://127.0.0.1:3000}" \
    WAYSTONE_REQUIRE_FRONT_API="${WAYSTONE_REQUIRE_FRONT_API:-0}" node "${HERE}/smoke/smoke.mjs" || failed=1
  sleep 1
  kill "${dns_pid}" 2>/dev/null || true
  wait "${dns_pid}" 2>/dev/null || true
  # Every query on any interface counts, except lookups of the machine's own host name: the work VM's job runner makes
  # those on every command it runs (reproduced on an idle site); they are reported, not hidden.
  local self queries others
  self="$(hostname)"
  queries="$(tcpdump -n -r "${EVIDENCE}/dns.pcap" 2>/dev/null | grep -E ' (A|AAAA|[A-Z]+)\? ' || true)"
  others="$(grep -vE "\? ${self//./\\.}(\.localdomain)?\. " <<<"${queries}" | grep -c . || true)"
  echo "${queries}" >"${EVIDENCE}/dns-queries.txt"
  if [[ "${others}" == 0 ]]; then
    echo "PASS no DNS query during smoke.mjs ($(grep -c . <<<"${queries}" || true) lookups of the host's own name ${self} by the VM's job runner, listed in dns-queries.txt)"
  else
    echo "FAIL ${others} DNS queries during smoke.mjs (${EVIDENCE}/dns.pcap):"
    grep -vE "\? ${self//./\\.}(\.localdomain)?\. " <<<"${queries}" | sed -n '1,20p'
    failed=1
  fi
  if peer_check; then echo "PASS second patched node synced over P2P ($(cat "${EVIDENCE}/peer.json"))"; else
    echo "FAIL second patched node ($(cat "${EVIDENCE}/peer.json"))"
    failed=1
  fi
  if listeners_check; then
    echo "PASS every listener of nginx, bitcoind, electrs, node (any user) and the site's users is on loopback (IPv4, IPv6)"
  else
    echo "FAIL a listener of the site is not on loopback:"
    cat "${EVIDENCE}/listeners.txt"
    failed=1
  fi
  if firewall_check; then echo "PASS no packet of a service user left lo, no DNS query of a service user"; else
    echo "FAIL firewall counters:"
    cat "${EVIDENCE}/firewall.txt"
    failed=1
  fi
  if secrets_check; then echo "PASS only the node's user reads the cookie; each login only by its own service"; else
    echo "FAIL a service user reads another's secret:"
    cat "${EVIDENCE}/secrets.txt"
    failed=1
  fi
  if walletsync_check; then echo "PASS the live harness's sync login has exactly wallet-api's allow-list"; else
    echo "FAIL the wallet-api sync login:"
    cat "${EVIDENCE}/walletsync.txt"
    failed=1
  fi
  echo "== evidence in ${EVIDENCE}"
  [[ "${failed}" == 0 ]] || die "smoke failed"
  echo "== smoke passed"
}

stop_pidfile() {
  local file="$1" pid
  [[ -f "${file}" ]] || return 0
  pid="$(cat "${file}")"
  kill -TERM -- "-${pid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
  rm -f "${file}"
}

down() {
  local name user
  require_own_state
  if [[ ! -e "${STATE}" && ! -e "${SITE_STATE}" ]]; then
    # The users and programs below may belong to a deployment with other directories: leave them alone.
    log "neither ${STATE} nor ${SITE_STATE} exists: nothing to stop or delete"
    return 0
  fi
  for name in producer status; do stop_pidfile "${RUN}/${name}.pid"; done
  if [[ -f "${STATE}/web/nginx.pid" ]]; then
    runuser -u "${WEB_USER}" -- nginx -e "${STATE}/web/nginx-error.log" -c "${STATE}/web/nginx.conf" \
      -p "${STATE}/web" -s stop || true
  fi
  pkill -u "${BACKEND_USER}" -f "dist/index.js" 2>/dev/null || true
  pkill -u "${ELECTRS_USER}" -x electrs 2>/dev/null || true
  if [[ -x "${CORE_BIN}/bitcoin-cli" ]]; then node_cli stop 2>/dev/null || true; fi
  sleep 3
  for user in "${SERVICE_USERS[@]}"; do pkill -u "${user}" 2>/dev/null || true; done
  # No distro nginx either (an Ubuntu package install would have started it on 0.0.0.0:80).
  distro_nginx_off
  firewall off
  build_memory off
  rm -rf "${STATE}" "${SITE_STATE}"
  sleep 1
  if pgrep -x nginx >/dev/null; then die "an nginx still runs after down"; fi
  echo "== waystone.info stopped; ${STATE} and ${SITE_STATE} deleted (evidence stays in ${EVIDENCE})"
}

case "${1:-}" in
  up) up ;;
  status) status ;;
  smoke) smoke ;;
  logs) logs ;;
  reset) down && up ;;
  down) down ;;
  *)
    echo "usage: run-site.sh up|status|smoke|logs|reset|down" >&2
    exit 2
    ;;
esac
