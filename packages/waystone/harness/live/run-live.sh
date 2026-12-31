#!/usr/bin/env bash
# agent-resources: cpus=2
#
# EXPERIMENTAL, LOCALHOST ONLY: the live end-to-end harness of the Waystone regtest experiment (README.md). It runs the
# whole path on one disposable machine: the patched regtest node and the site of waystoneinfo/waystone.info at the
# commit this package pins (waystone-info.sh), Postgres, wallet-api and its sync service, front-api and the app, these at
# the same branch, every listener on 127.0.0.1, and drives it with Playwright in Chromium (waystone-live.spec.ts).
#
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up      # build and start everything
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh test    # the spec; evidence and a summary
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh down    # stop and delete everything
#
# Also: status, check (listeners on loopback only), and the controls the spec uses: node stop|start, sync stop|start,
# switch on|off, vanilla on|off. Nothing is published or deployed, no mainnet, no shared service, no DNS name, no committed secret:
# the database passwords and the session secret are made per run and stay in the state directory (mode 0600).
# Needs root on a disposable Ubuntu machine (a work VM) with Node.js 24, git and internet access for the builds.
set -euo pipefail

if [[ "${WAYSTONE_HARNESS:-}" != "1" ]]; then
  echo "Refusing to run: set WAYSTONE_HARNESS=1 to start the experimental live harness." >&2
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE="$(cd "${HERE}/../.." && pwd)"
REPO="$(cd "${PACKAGE}/../.." && pwd)"
STATE="${WAYSTONE_LIVE_DIR:-/var/lib/waystone-live}"
EVIDENCE="${WAYSTONE_EVIDENCE_DIR:-${HOME}/waystone-live-evidence}"
BRANCH="${WAYSTONE_LIVE_BRANCH:-develop}"
EXPLORER_STATE="${WAYSTONE_EXPLORER_DIR:-/var/lib/waystone-explorer}"
SITE_STATE="${WAYSTONE_SITE_DIR:-/var/lib/waystone-site}"
EXPLORER_USER=waystone-explorer
RUN="${STATE}/run"
LOGS="${STATE}/logs"
SRC="${STATE}/src"
# The checkout of waystoneinfo/waystone.info, the repository of the network's own code (waystone_info).
WAYSTONE_INFO="${SRC}/waystone.info"
SITE_SCRIPT="${WAYSTONE_INFO}/harness/site/run-site.sh"
# Per machine architecture (work VMs are x86_64 or arm64):
# - postgres:16, the image manifest of the architecture as Docker Hub served it on 2026-12-18 (registry API, manifest
#   list of tag 16);
# - rustup-init 1.29.4 for the explorer backend's rust-gbt, SHA-256 as published in
#   static.rust-lang.org/rustup/archive/1.29.4/<triple>/rustup-init.sha256; the toolchain is the one mempool v3.3.2
#   names in rust/gbt/rust-toolchain.
case "$(uname -m)" in
  x86_64)
    PG_DIGEST=sha256:93ae0bbaa24901043cb60b584589bc6b899e162bce714b9a78b2d4db5bbce11a
    RUST_TRIPLE=x86_64-unknown-linux-gnu
    RUSTUP_SHA256=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13
    ;;
  aarch64)
    PG_DIGEST=sha256:7229cf5d4a92515ec73652a78deff3f5de4ee54d2b7f304c38a8805fb9b7f579
    RUST_TRIPLE=aarch64-unknown-linux-gnu
    RUSTUP_SHA256=62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125
    ;;
  *) PG_DIGEST="" RUST_TRIPLE="" RUSTUP_SHA256="" ;;
esac
PG_IMAGE="postgres:16@${PG_DIGEST}"
RUSTUP_VERSION=1.29.4
# The bundler of the contract test (the esbuild version of the app's toolchain).
ESBUILD_VERSION=0.25.9
RUST_TOOLCHAIN=1.84
PG_CONTAINER=waystone-live-db
LOOPBACK_ONLY="${HERE}/lib/loopback-only.cjs"
CORE_BUILD_BIN="${WAYSTONE_CORE_DIR:-${HOME}/.cache/dfx-waystone-core}/bitcoin-31.3/build/bin"

# The ports of lib/contract.mjs (PORTS); test/run-live.test.mjs checks that both agree.
FRONT_API_PORT=3000
APP_PORT=3001
WALLET_API_PORT=3100
SYNC_HEALTH_PORT=3101
BACKEND_STUB_PORT=3104
PG_PORT=55432
EXPLORER_PORT=4080
NODE_PORT=18443
VANILLA_PORT=18543

# The node of the site (start_node of its run-site.sh), with exactly its flags:
# P2P only on 127.0.0.1:18444 for compatible local nodes, no outbound peer (test/run-live.test.mjs compares them).
NODE_FLAGS=(-regtest -waystoneexperimental=1 -txindex=1 -listen=1 -bind=127.0.0.1:18444 -listenonion=0 -discover=0
  -connect=0 -dnsseed=0 -fixedseeds=0 -natpmp=0 -server=1 -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1)
# The negative case "not a patched node": the same binary without the experimental rules, without any P2P socket.
VANILLA_FLAGS=(-regtest -waystoneexperimental=0 -listen=0 -connect=0 -dnsseed=0 -fixedseeds=0 -natpmp=0 -server=1
  -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1)

log() { echo "== $*"; }
die() {
  echo "run-live.sh: $*" >&2
  exit 1
}

as_explorer() { runuser -u "${EXPLORER_USER}" -- "$@"; }

# Runs a long step with a time limit (`timeout`, then KILL 30 s later) and a heartbeat line every 60 s, so that a stall
# is visible in the log and ends: bounded <seconds> <name> <command...>.
bounded() {
  local limit="$1" name="$2" t0="${SECONDS}" rc=0 heartbeat
  shift 2
  (while sleep 60; do echo "== ${name}: still running after $((SECONDS - t0)) s (limit ${limit} s)"; done) &
  heartbeat=$!
  timeout --kill-after=30 "${limit}" "$@" || rc=$?
  kill "${heartbeat}" 2>/dev/null || true
  wait "${heartbeat}" 2>/dev/null || true
  if ((rc == 124 || rc == 137)); then echo "run-live.sh: ${name} did not end within ${limit} s" >&2; fi
  return "${rc}"
}

# The mark of a state directory this script created (as run-site.sh marks its own). `down` deletes the directory as root,
# so a directory without it, for example a wrong WAYSTONE_LIVE_DIR, is never used, changed or deleted.
MARKER=.created-by-run-live
require_own_state() {
  if [[ -e "${STATE}" && ! -f "${STATE}/${MARKER}" ]]; then
    die "${STATE} was not created by this script (no ${MARKER} in it); nothing was stopped, changed or deleted"
  fi
}

create_state() {
  require_own_state
  if [[ ! -e "${STATE}" ]]; then
    mkdir -p "$(dirname "${STATE}")"
    # Fails when something else created it meanwhile.
    mkdir -m 0755 "${STATE}"
    : >"${STATE}/${MARKER}"
  fi
}

usage() {
  echo "usage: run-live.sh up [--services-only|--no-explorer]|contract|test|down|status|check|node stop|start|sync stop|start|switch on|off|vanilla on|off|site-smoke" >&2
  exit 2
}

# ---------------------------------------------------------------------------------------------------------------------
# Processes: each in its own process group, its pid in RUN/<name>.pid, its output in LOGS/<name>.log.
# ---------------------------------------------------------------------------------------------------------------------

start_bg() {
  local name="$1" dir="$2"
  shift 2
  stop_bg "${name}"
  (cd "${dir}" && exec setsid "$@" >"${LOGS}/${name}.log" 2>&1) &
  echo "$!" >"${RUN}/${name}.pid"
}

stop_bg() {
  local name="$1" pid
  [[ -f "${RUN}/${name}.pid" ]] || return 0
  pid="$(cat "${RUN}/${name}.pid")"
  if kill -0 "${pid}" 2>/dev/null; then
    kill -TERM -- "-${pid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
    for _ in $(seq 1 30); do
      kill -0 "${pid}" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL -- "-${pid}" 2>/dev/null || true
  fi
  rm -f "${RUN}/${name}.pid"
}

# Waits until `url` answers (any HTTP status), or with `ok` until it answers 200.
wait_http() {
  local url="$1" seconds="$2" want="${3:-any}" code
  for _ in $(seq 1 "${seconds}"); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "${url}" || true)"
    if [[ "${code}" != "000" && ("${want}" != "ok" || "${code}" == "200") ]]; then
      return 0
    fi
    sleep 1
  done
  die "${url} did not answer (${want}) within ${seconds} s (logs in ${LOGS})"
}

# ---------------------------------------------------------------------------------------------------------------------
# Preparation
# ---------------------------------------------------------------------------------------------------------------------

preflight() {
  [[ "${EUID}" -eq 0 ]] || die "needs root (a disposable work VM): system user, firewall rule, packages, Docker"
  [[ -n "${RUST_TRIPLE}" ]] || die "no pinned Postgres image and rustup-init for the architecture $(uname -m)"
  command -v node >/dev/null || die "needs Node.js 24"
  [[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]] || die "needs Node.js 24 or newer"
  local missing=()
  for tool in git rsync curl ss python3 runuser; do command -v "${tool}" >/dev/null || missing+=("${tool}"); done
  if ((${#missing[@]})); then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git rsync curl iproute2 python3 util-linux >/dev/null
  fi
  if ! command -v docker >/dev/null; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io >/dev/null
  fi
  if ! docker info >/dev/null 2>&1; then
    systemctl start docker 2>/dev/null || (nohup dockerd >/var/log/dockerd.log 2>&1 &)
    for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 1; done
    docker info >/dev/null 2>&1 || die "Docker does not start"
  fi
  rust
  swap
  create_state
  mkdir -p "${RUN}" "${LOGS}" "${SRC}"
}

# The app's production build needs about 10 GB of memory; a machine with less RAM (2 cores and 4 GiB, 4 cores and 8 GiB)
# gets a swap file so that it does not stop with an out-of-memory error. It stays until the machine is gone (`down`
# keeps it).
swap() {
  local total free size
  total="$(awk '/^MemTotal:/ {print int($2 / 1024 / 1024)}' /proc/meminfo)"
  # At most 8 GiB, and at least 3 GiB of disk stay free for the rest of the run.
  free="$(df --output=avail -BG / | tail -1 | tr -dc '0-9')"
  size=$((free - 3 < 8 ? free - 3 : 8))
  if ((total < 12 && size >= 2)) && ! swapon --show=NAME --noheadings | grep -q .; then
    fallocate -l "${size}G" /swapfile-waystone-live
    chmod 600 /swapfile-waystone-live
    mkswap /swapfile-waystone-live >/dev/null
    swapon /swapfile-waystone-live
    log "swap: ${size} GiB at /swapfile-waystone-live (RAM ${total} GiB, ${free} GiB disk free)"
  fi
}

# Rust for root when cargo is missing: the pinned rustup-init, checked against its SHA-256, and the pinned toolchain.
rust() {
  export PATH="${HOME}/.cargo/bin:${PATH}"
  if command -v rustup >/dev/null; then
    rustup toolchain list | grep -q "^${RUST_TOOLCHAIN}-" ||
      rustup toolchain install "${RUST_TOOLCHAIN}" --profile minimal >/dev/null
  elif ! command -v cargo >/dev/null; then
    # rustup-init chooses its mode by its file name, so the download keeps the name rustup-init.
    local dir init
    dir="$(mktemp -d)"
    init="${dir}/rustup-init"
    curl -sSfL "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${RUST_TRIPLE}/rustup-init" \
      -o "${init}"
    echo "${RUSTUP_SHA256}  ${init}" | sha256sum -c - >/dev/null || die "rustup-init does not match its pinned SHA-256"
    chmod +x "${init}"
    "${init}" -y --no-modify-path --profile minimal --default-toolchain "${RUST_TOOLCHAIN}" >/dev/null
    rm -rf "${dir}"
  fi
  log "Rust: $(cargo --version)"
}

# Per-run throwaway credentials, never committed and never printed.
secrets() {
  if [[ ! -f "${RUN}/env" ]]; then
    (
      umask 077
      local token='import secrets; print(secrets.token_hex(32))'
      {
        echo "PG_OWNER_PW=$(python3 -c "${token}")"
        echo "PG_API_PW=$(python3 -c "${token}")"
        echo "PG_SYNC_PW=$(python3 -c "${token}")"
        echo "WALLET_SESSION_SECRET=$(python3 -c "${token}")"
      } >"${RUN}/env"
    )
  fi
  # shellcheck source=/dev/null
  source "${RUN}/env"
}

# The source of a repository at WAYSTONE_LIVE_BRANCH, or a copy of WAYSTONE_<NAME>_DIR (a local checkout).
fetch_source() {
  local name="$1" repo="$2" override="$3" dir="${SRC}/$1"
  if [[ -n "${override}" ]]; then
    mkdir -p "${dir}"
    rsync -a --delete --exclude node_modules --exclude .git --exclude dist --exclude build "${override}/" "${dir}/"
    echo "local copy of ${override}" >"${RUN}/${name}.commit"
  else
    if [[ -d "${dir}/.git" ]]; then
      git -C "${dir}" fetch -q --depth 1 origin "${BRANCH}"
      git -C "${dir}" checkout -q --force FETCH_HEAD
    else
      rm -rf "${dir}"
      git clone -q --depth 1 --branch "${BRANCH}" "https://github.com/${repo}.git" "${dir}"
    fi
    git -C "${dir}" rev-parse HEAD >"${RUN}/${name}.commit"
  fi
  log "${repo}: $(cat "${RUN}/${name}.commit")"
}

# The network's own code at the pinned commit, or a copy of WAYSTONE_INFO_DIR (a local checkout).
waystone_info() {
  create_state
  mkdir -p "${RUN}" "${SRC}"
  bounded 900 "waystone.info checkout" bash "${HERE}/waystone-info.sh" "${WAYSTONE_INFO}" "${RUN}/waystone.info.commit"
}

build_packages() {
  log "packages: build core, react, wallet, waystone and pack them (npm pack, nothing is published)"
  git -C "${REPO}" rev-parse HEAD >"${RUN}/packages.commit" 2>/dev/null || echo "local checkout ${REPO}" >"${RUN}/packages.commit"
  (cd "${REPO}" && bounded 900 "packages npm ci" npm ci --no-audit --no-fund &&
    bounded 900 "packages build" npx lerna run build --scope @dfx.swiss/core --scope @dfx.swiss/react \
      --scope @dfx.swiss/wallet --scope @dfx.swiss/waystone)
  rm -rf "${STATE}/packs"
  mkdir -p "${STATE}/packs"
  for pkg in core react wallet waystone; do
    (cd "${REPO}/packages/${pkg}" && npm pack --silent --pack-destination "${STATE}/packs" >/dev/null)
  done
  ls "${STATE}/packs"
}

# The site (run-site.sh, harness/site/README.md of waystone.info, "Interface for the live harness"): explorer, node and
# its services. The site's `up` is idempotent. Its block producer stays off during the live tests (every block halves the
# regtest subsidy sooner) unless WAYSTONE_BLOCK_INTERVAL_S says otherwise. The wallet-api sync reads the site's own
# login for it (`walletsync`, owned by the user the sync runs as, root here), named by the site's node-target, never the
# node's cookie.
site() {
  WAYSTONE_HARNESS=1 WAYSTONE_SYNC_USER=root WAYSTONE_BLOCK_INTERVAL_S="${WAYSTONE_BLOCK_INTERVAL_S:-0}" \
    WAYSTONE_APP_URL="http://localhost:${APP_PORT}/" "$@"
}

# Time limits of the two longest steps, long enough for a cold build on the smallest size (2 cores): the site builds
# Core, electrs and the explorer (about 15 min on 8 cores, four times that on 2), the services-only node builds Core
# alone. With the build caches warm both end within minutes; the limit only ends a stall.
SITE_UP_LIMIT_S=10800
NODE_BUILD_LIMIT_S=7200

# The login of wallet-api and its sync service at a node the harness starts itself (the services-only node, the vanilla
# node): the same as the site's `walletsync` login, an rpcauth user limited by rpcwhitelist to exactly wallet-api's
# allow-list (the site's lib/network.mjs, RPC_WHITELIST.walletsync), its password in a cookie-form file (0600, root, the user
# the sync runs as) and only its hash in the node's bitcoin.conf. The node's own cookie (full rights) keeps its rights
# (rpcwhitelistdefault=0) for the harness's node controls and is never given to wallet-api or the sync.
# walletsync_login <data directory> <login file>; before the node starts.
walletsync_login() {
  local datadir="$1" file="$2" methods rpcauth
  methods="$(cd "${WAYSTONE_INFO}/harness/site" &&
    node --input-type=module -e "console.log((await import('./lib/network.mjs')).RPC_WHITELIST.walletsync.join(','))")"
  [[ "${methods}" =~ ^[a-z,]+$ ]] || die "no walletsync allow-list of the site (${methods})"
  install -d -m 0700 "$(dirname "${file}")"
  rpcauth="$(cd "${WAYSTONE_INFO}/harness/site" && node bin/site.mjs rpcauth walletsync "${file}" cookie)"
  [[ "${rpcauth}" =~ ^walletsync:[0-9a-f]+\$[0-9a-f]{64}$ ]] || die "no walletsync login"
  chmod 0600 "${file}"
  mkdir -p "${datadir}"
  {
    echo "# Written by run-live.sh: the walletsync login of wallet-api and its sync (rpcauth hash only); the cookie"
    echo "# (__cookie__) keeps full rights (rpcwhitelistdefault=0) for the harness's node controls."
    echo "[regtest]"
    echo "rpcwhitelistdefault=0"
    echo "rpcauth=${rpcauth}"
    echo "rpcwhitelist=walletsync:${methods}"
  } >"${datadir}/bitcoin.conf"
  chown -R "${EXPLORER_USER}" "${datadir}"
  chmod 0600 "${datadir}/bitcoin.conf"
}

# Proves that the credential wallet-api and the sync use (RUN/node-target) is the walletsync login and nothing more: an
# allowed method answers, `stop` and `sendtoaddress` are refused with 403. Calls without valid parameters change nothing;
# the login goes to curl on stdin. Prints one line per call.
sync_login_check() {
  local port file login method code bad=0
  read -r port file <"${RUN}/node-target"
  login="$(cat "${file}" 2>/dev/null || true)"
  if [[ "${login}" != walletsync:* ]]; then
    echo "FAIL ${file}: not the walletsync login"
    return 1
  fi
  for method in getblockcount stop sendtoaddress; do
    code="$(curl -K - -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' <<<"user = \"${login}\"" \
      --data "{\"jsonrpc\":\"1.0\",\"id\":\"w\",\"method\":\"${method}\",\"params\":[\"x\",\"y\",\"z\",\"w\"]}" \
      "http://127.0.0.1:${port}/")"
    case "${method}" in
      getblockcount) [[ "${code}" == 200 || "${code}" == 500 ]] || bad=1 ;;
      *) [[ "${code}" == 403 ]] || bad=1 ;;
    esac
    echo "sync login walletsync at 127.0.0.1:${port}: ${method} ${code}"
  done
  if [[ "${bad}" == 0 ]]; then
    echo "ok   the sync's node login ${file} is walletsync (allowed method answers; stop, sendtoaddress 403)"
  else
    echo "FAIL the sync's node login ${file} has other rights than walletsync"
  fi
  return "${bad}"
}

explorer_up() {
  # The site builds Core, electrs and the explorer: the longest step of a cold start.
  site bounded "${SITE_UP_LIMIT_S}" "site up" bash "${SITE_SCRIPT}" up
  [[ -s "${SITE_STATE}/node-target" ]] || die "the site wrote no node-target (${SITE_STATE}/node-target)"
  cp "${SITE_STATE}/node-target" "${RUN}/node-target.default"
  cp "${RUN}/node-target.default" "${RUN}/node-target"
  log "wallet-api sync node login: $(cat "${RUN}/node-target")"
}

# The site's own end-to-end check against the running live stack: with WAYSTONE_REQUIRE_FRONT_API=1 the wallet-api live
# faucet must answer 401 without a session through front-api. Its evidence goes next to the run's. With the producer
# off (WAYSTONE_BLOCK_INTERVAL_S=0) the smoke mines the blocks its checks wait for itself.
site_smoke() {
  WAYSTONE_REQUIRE_FRONT_API=1 WAYSTONE_FRONT_API_URL="http://127.0.0.1:${FRONT_API_PORT}" \
    WAYSTONE_SITE_EVIDENCE_DIR="${EVIDENCE}/site-smoke" site bounded 1800 "site smoke" bash "${SITE_SCRIPT}" smoke
}

# `up --services-only`: the patched node alone, without the explorer, set up exactly where and as the explorer runs it
# (user waystone-explorer behind the same loopback-only owner rule, data in EXPLORER_STATE/node, the same flags), so that
# the node controls and the site's down work on it unchanged. The site only touches a state directory that holds
# its marker file, so this one gets the marker when it is created, and one without the marker is refused here as well.
SITE_MARKER=.created-by-run-site
bare_node_up() {
  local login="${STATE}/walletsync/.cookie"
  if [[ -e "${EXPLORER_STATE}" && ! -f "${EXPLORER_STATE}/${SITE_MARKER}" ]]; then
    die "${EXPLORER_STATE} was not created by this harness (no ${SITE_MARKER} in it); nothing was changed"
  fi
  if [[ -x "${EXPLORER_STATE}/bin/bitcoin-cli" ]] && as_explorer "${EXPLORER_STATE}/bin/bitcoin-cli" -regtest \
    -datadir="${EXPLORER_STATE}/node" -rpcport="${NODE_PORT}" getblockcount >/dev/null 2>&1; then
    log "the patched node already runs on 127.0.0.1:${NODE_PORT}"
    [[ -s "${login}" ]] || die "the running node has no walletsync login of this harness (${login}); run down first"
  else
    WAYSTONE_HARNESS=1 bounded "${NODE_BUILD_LIMIT_S}" "node build" bash "${WAYSTONE_INFO}/harness/regtest-node/run.sh" build
    id "${EXPLORER_USER}" >/dev/null 2>&1 ||
      useradd --system --home-dir "${EXPLORER_STATE}" --shell /usr/sbin/nologin "${EXPLORER_USER}"
    command -v iptables >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq iptables >/dev/null
    for tool in iptables ip6tables; do
      "${tool}" -C OUTPUT -m owner --uid-owner "${EXPLORER_USER}" ! -o lo -j REJECT 2>/dev/null ||
        "${tool}" -I OUTPUT 1 -m owner --uid-owner "${EXPLORER_USER}" ! -o lo -j REJECT
    done
    mkdir -p "${EXPLORER_STATE}"
    : >"${EXPLORER_STATE}/${SITE_MARKER}"
    mkdir -p "${EXPLORER_STATE}/bin" "${EXPLORER_STATE}/node"
    install -m 0755 "${CORE_BUILD_BIN}/bitcoind" "${CORE_BUILD_BIN}/bitcoin-cli" "${EXPLORER_STATE}/bin/"
    chown -R "${EXPLORER_USER}" "${EXPLORER_STATE}"
    walletsync_login "${EXPLORER_STATE}/node" "${login}"
    node_control start
  fi
  # No site: the harness gives the node the walletsync login itself, never the node's cookie.
  echo "${NODE_PORT} ${login}" >"${RUN}/node-target.default"
  cp "${RUN}/node-target.default" "${RUN}/node-target"
  log "wallet-api sync node login: $(cat "${RUN}/node-target")"
}

database_up() {
  log "Postgres ${PG_IMAGE} on 127.0.0.1:${PG_PORT}"
  mkdir -p "${STATE}/db-init"
  # The two group roles of wallet-api (src/database/database-roles.ts) and one login each, as the app's e2e-stack does.
  cat >"${STATE}/db-init/10-roles.sql" <<EOF
CREATE ROLE wallet_api NOLOGIN;
CREATE ROLE wallet_sync NOLOGIN;
CREATE ROLE wallet_api_live LOGIN PASSWORD '${PG_API_PW}' IN ROLE wallet_api;
CREATE ROLE wallet_sync_live LOGIN PASSWORD '${PG_SYNC_PW}' IN ROLE wallet_sync;
EOF
  chmod 0644 "${STATE}/db-init/10-roles.sql"
  docker rm -f "${PG_CONTAINER}" >/dev/null 2>&1 || true
  docker run -d --name "${PG_CONTAINER}" -p "127.0.0.1:${PG_PORT}:5432" -e POSTGRES_USER=wallet \
    -e POSTGRES_PASSWORD="${PG_OWNER_PW}" -e POSTGRES_DB=wallet -v "${STATE}/db-init:/docker-entrypoint-initdb.d:ro" \
    "${PG_IMAGE}" >/dev/null
  for _ in $(seq 1 90); do
    docker exec "${PG_CONTAINER}" pg_isready -h 127.0.0.1 -U wallet -d wallet >/dev/null 2>&1 && return 0
    sleep 1
  done
  die "Postgres did not start"
}

wallet_api_build() {
  local dir="${SRC}/wallet-api"
  # The switch is turned on in this harness copy only, never in a commit.
  node "${HERE}/lib/switch.mjs" "${dir}/src/config/environments/loc.ts" on
  (cd "${dir}" && bounded 900 "wallet-api npm ci" npm ci --no-audit --no-fund &&
    bounded 900 "wallet-api build" npm run build)
  log "wallet-api: migrations as the schema owner"
  (cd "${dir}" && DATABASE_URL="postgres://wallet:${PG_OWNER_PW}@127.0.0.1:${PG_PORT}/wallet" ENVIRONMENT=loc \
    node ./node_modules/typeorm/cli.js migration:run -d dist/data-source.js)
}

node_target() {
  read -r TARGET_PORT TARGET_COOKIE <"${RUN}/node-target"
}

start_wallet_api() {
  node_target
  start_bg wallet-api "${SRC}/wallet-api" env ENVIRONMENT=loc PORT="${WALLET_API_PORT}" \
    DATABASE_URL="postgres://wallet_api_live:${PG_API_PW}@127.0.0.1:${PG_PORT}/wallet" \
    WALLET_SESSION_SECRET="${WALLET_SESSION_SECRET}" PASSKEY_RP_ID=localhost PASSKEY_ORIGIN="http://localhost:${APP_PORT}" \
    WAYSTONE_REGTEST_NODE_RPC_PORT="${TARGET_PORT}" WAYSTONE_REGTEST_NODE_COOKIE_PATH="${TARGET_COOKIE}" \
    WAYSTONE_REGTEST_EXPLORER_URL="http://127.0.0.1:${EXPLORER_PORT}/" \
    node -r "${LOOPBACK_ONLY}" dist/main.js
  wait_http "http://127.0.0.1:${WALLET_API_PORT}/v1/wallet/config" 180 ok
}

start_wallet_sync() {
  node_target
  start_bg wallet-sync "${SRC}/wallet-api" env ENVIRONMENT=loc \
    SYNC_DATABASE_URL="postgres://wallet_sync_live:${PG_SYNC_PW}@127.0.0.1:${PG_PORT}/wallet" \
    SYNC_HEALTH_HOST=127.0.0.1 SYNC_HEALTH_PORT="${SYNC_HEALTH_PORT}" SYNC_BITCOIN_BLOCKCHAINS= \
    WAYSTONE_REGTEST_NODE_RPC_PORT="${TARGET_PORT}" WAYSTONE_REGTEST_NODE_COOKIE_PATH="${TARGET_COOKIE}" \
    WAYSTONE_REGTEST_EXPLORER_URL="http://127.0.0.1:${EXPLORER_PORT}/" \
    node -r "${LOOPBACK_ONLY}" dist/sync/main.js
  wait_http "http://127.0.0.1:${SYNC_HEALTH_PORT}/health" 180
}

restart_wallet() {
  start_wallet_api
  start_wallet_sync
}

front_api_up() {
  (cd "${SRC}/front-api" && bounded 900 "front-api npm ci" npm ci --omit=dev --no-audit --no-fund)
  # The DFX API behind front-api: front-api's own local backend (scripts/local-backend.js) with CORS added, so that the
  # browser's preflights of the app's DFX API calls pass (lib/dfx-api-stub.mjs).
  start_bg dfx-api-stub "${SRC}/front-api" node "${HERE}/lib/dfx-api-stub.mjs" \
    "${SRC}/front-api/scripts/local-backend.js" "${BACKEND_STUB_PORT}"
  wait_http "http://127.0.0.1:${BACKEND_STUB_PORT}/v1/asset" 30 ok
  start_bg front-api "${SRC}/front-api" env PORT="${FRONT_API_PORT}" BIND=127.0.0.1 \
    BACKEND_URL="http://127.0.0.1:${BACKEND_STUB_PORT}" WALLET_API_URL="http://127.0.0.1:${WALLET_API_PORT}" \
    FEATURE_ENV=loc UPSTREAM_CHECK_INTERVAL_MS=1000 node -r "${LOOPBACK_ONLY}" scripts/start-local.js
  wait_http "http://127.0.0.1:${FRONT_API_PORT}/v1/wallet/config" 120 ok
}

# The heap of the app's production build: half of RAM and swap, at most 8 GiB, so that the kernel does not kill the build
# next to the running services on a small machine (4 cores and 8 GiB ran out of memory with 8 GiB and with 70 %). Source maps are not built: the
# harness serves the build to its own browser only.
app_heap_mb() {
  awk '/^(MemTotal|SwapTotal):/ {kib += $2} END {mb = int(kib / 1024 * 0.5); print (mb > 8192 ? 8192 : mb)}' /proc/meminfo
}

app_up() {
  local dir="${SRC}/app" heap
  swap
  heap="$(app_heap_mb)"
  log "app: the packed @dfx.swiss packages of this checkout instead of the published ones (harness copy only)"
  (cd "${dir}" && bounded 900 "app npm ci" npm ci --no-audit --no-fund --ignore-scripts &&
    bounded 900 "app packs" npm install --no-save --no-audit --no-fund --ignore-scripts "${STATE}"/packs/*.tgz)
  # As e2e-stack/images/frontend/Dockerfile: the loc relying party on http://localhost:3001, the API through front-api
  # on http://localhost:3000, the tests' switch set.
  (cd "${dir}" && export REACT_APP_API_URL="http://localhost:${FRONT_API_PORT}" \
    REACT_APP_PUBLIC_URL="http://localhost:${APP_PORT}" REACT_APP_BUILD_ID=waystone-live REACT_APP_FEATURE_ENV=test \
    CI=false GENERATE_SOURCEMAP=false NODE_OPTIONS="--max-old-space-size=${heap}" &&
    node scripts/generate-version.js && bounded 900 "app build" npx react-app-rewired build)
  start_bg app "${dir}" node "${HERE}/lib/static-server.mjs" "${dir}/build" "${APP_PORT}"
  wait_http "http://127.0.0.1:${APP_PORT}/wallet" 60 ok
  log "app: Playwright of the app's e2e-stack and a Chromium"
  # PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: no browser download as a side effect of the install.
  (cd "${dir}/e2e-stack" && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 bounded 900 "e2e-stack npm ci" npm ci --no-audit --no-fund)
  # A Chromium of a Playwright install already on the machine (work VMs have one) is used as it is; only without one the
  # app's Playwright downloads its own (its extraction stalled on an arm64 work VM).
  local chromium
  chromium="$(find "${PLAYWRIGHT_BROWSERS_PATH:-${HOME}/.cache/ms-playwright}" -path '*/chromium-*/chrome-linux*/chrome' \
    -type f -perm -u+x 2>/dev/null | sort -V | tail -1)"
  if [[ -n "${chromium}" ]]; then
    echo "${chromium}" >"${RUN}/chromium"
    log "app: Chromium ${chromium} ($("${chromium}" --version 2>/dev/null))"
  else
    rm -f "${RUN}/chromium"
    (cd "${dir}/e2e-stack" && bounded 900 "Chromium download" npx playwright install --with-deps --no-shell chromium)
  fi
}

pids() {
  cat "${RUN}"/*.pid 2>/dev/null | paste -sd, - || true
}

check() {
  log "listeners (loopback only)"
  local ports="${WALLET_API_PORT},${SYNC_HEALTH_PORT},${PG_PORT},${NODE_PORT}" mode
  mode="$(cat "${RUN}/mode" 2>/dev/null || echo full)"
  [[ "${mode}" != "services" ]] && ports+=",${FRONT_API_PORT},${APP_PORT},${BACKEND_STUB_PORT}"
  [[ "${mode}" == "full" ]] && ports+=",${EXPLORER_PORT}"
  ss -ltnpH | node "${HERE}/lib/listeners.mjs" "${ports}" "$(pids)"
  # The whole machine, TCP and UDP, IPv4 and IPv6: no socket of nginx, a node, electrs, Node.js, Postgres or a browser
  # outside loopback, whoever runs it (also a distro service such as nginx's default site); other programs as info.
  log "every listener of the machine (nginx, bitcoind, electrs, node, postgres, chromium: loopback only)"
  ss -tulnpH | node "${HERE}/lib/listeners.mjs" --machine
  log "the node login of wallet-api and the sync (least privilege)"
  sync_login_check
}

commits_json() {
  # shellcheck disable=SC2016 # JavaScript, not shell: the ${...} belong to its template string.
  node -e '
    const fs = require("fs"); const out = {};
    for (const name of ["packages", "waystone.info", "wallet-api", "front-api", "app"]) {
      try { out[name] = fs.readFileSync(`${process.argv[1]}/${name}.commit`, "utf8").trim(); } catch {}
    }
    console.log(JSON.stringify(out));' "${RUN}"
}

# ---------------------------------------------------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------------------------------------------------

up() {
  local mode=full
  case "${1:-}" in
    "") ;;
    --services-only) mode=services ;;
    --no-explorer) mode=app ;;
    *) usage ;;
  esac
  preflight
  secrets
  echo "${mode}" >"${RUN}/mode"
  build_packages
  waystone_info
  if [[ "${mode}" == "full" ]]; then explorer_up; else bare_node_up; fi
  fetch_source wallet-api DFXswiss/wallet-api "${WAYSTONE_WALLET_API_DIR:-}"
  database_up
  wallet_api_build
  restart_wallet
  if [[ "${mode}" != "services" ]]; then
    fetch_source front-api DFXswiss/front-api "${WAYSTONE_FRONT_API_DIR:-}"
    fetch_source app DFXswiss/app "${WAYSTONE_APP_DIR:-}"
    front_api_up
    app_up
  fi
  if [[ "${mode}" == "full" ]]; then
    mkdir -p "${EVIDENCE}"
    site_smoke
  fi
  check
  touch "${RUN}/services.done"
  [[ "${mode}" != "services" ]] && touch "${RUN}/up.done"
  status
}

# The contract test (contract.mjs): the packed core, wallet and waystone against wallet-api, its sync service, Postgres
# and the patched node; with the full stack one case also through front-api.
run_contract() {
  [[ -f "${RUN}/services.done" ]] || die "run 'up' or 'up --services-only' first"
  local deps="${STATE}/contract-deps" front="" result=0
  if [[ ! -d "${deps}/node_modules/@dfx.swiss/wallet" ]]; then
    mkdir -p "${deps}"
    echo '{ "private": true }' >"${deps}/package.json"
    (cd "${deps}" && npm install --no-audit --no-fund --no-package-lock "${STATE}"/packs/dfx.swiss-core-*.tgz \
      "${STATE}"/packs/dfx.swiss-wallet-*.tgz "${STATE}"/packs/dfx.swiss-waystone-*.tgz >/dev/null)
  fi
  # The dist of @dfx.swiss/core is made for bundlers (directory imports), as the app consumes it; the test bundles the
  # three packed packages once with esbuild, the bundler the app's toolchain uses, into one module for Node.
  if [[ ! -f "${deps}/bundle.cjs" ]]; then
    cat >"${deps}/entry.mjs" <<'EOF'
export * as core from '@dfx.swiss/core';
export * as wallet from '@dfx.swiss/wallet';
export * as waystone from '@dfx.swiss/waystone';
EOF
    (cd "${deps}" && npx --yes "esbuild@${ESBUILD_VERSION}" entry.mjs --bundle --platform=node --format=cjs \
      --log-level=warning --outfile=bundle.cjs)
  fi
  [[ "$(cat "${RUN}/mode")" != "services" ]] && front="http://127.0.0.1:${FRONT_API_PORT}"
  mkdir -p "${EVIDENCE}"
  log "contract test (packages ${BRANCH} packs <-> wallet-api $(cat "${RUN}/wallet-api.commit"))"
  WAYSTONE_CONTRACT_DEPS="${deps}" WAYSTONE_CONTRACT_WALLET_API="http://127.0.0.1:${WALLET_API_PORT}" \
    WAYSTONE_CONTRACT_FRONT_API="${front}" WAYSTONE_CONTRACT_ORIGIN="http://localhost:${APP_PORT}" \
    node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit \
    --test-reporter-destination="${EVIDENCE}/contract.junit.xml" "${HERE}/contract.mjs" || result=$?
  return "${result}"
}

status() {
  log "EXPERIMENTAL Waystone live harness (regtest only, localhost only)"
  echo "app        http://localhost:${APP_PORT}/wallet"
  echo "front-api  http://localhost:${FRONT_API_PORT}  (wallet-api 127.0.0.1:${WALLET_API_PORT}, stub 127.0.0.1:${BACKEND_STUB_PORT})"
  echo "explorer   http://127.0.0.1:${EXPLORER_PORT}/"
  echo "node       127.0.0.1:$(cut -d' ' -f1 "${RUN}/node-target" 2>/dev/null || echo "${NODE_PORT}")"
  echo "commits    $(commits_json)"
  echo "evidence   ${EVIDENCE}"
}

run_test() {
  [[ -f "${RUN}/up.done" ]] || die "run 'up' first"
  mkdir -p "${EVIDENCE}"
  # The least-privilege node login of wallet-api and the sync, as evidence of this run (the vanilla case adds its own).
  sync_login_check | tee "${EVIDENCE}/walletsync-login.txt" ||
    die "the sync's node login is not the least-privilege walletsync login"
  # Fail fast: the contract between the packages and wallet-api first, the browser only when it holds.
  run_contract || die "the contract test failed; the browser suite was not started"
  local e2e="${SRC}/app/e2e-stack/waystone-live" result=0
  local lib="${SRC}/app/e2e-stack/node_modules/waystone-live-lib"
  rm -rf "${e2e}" "${lib}"
  mkdir -p "${e2e}" "${lib}" "${EVIDENCE}"
  # Playwright transpiles the files of the test directory to CommonJS, which breaks ES modules; the helpers therefore go
  # into node_modules as an ES module package (not transformed, loaded by Node itself) and the spec imports them there.
  cp "${HERE}"/lib/*.mjs "${lib}/"
  echo '{ "name": "waystone-live-lib", "private": true, "type": "module" }' >"${lib}/package.json"
  sed "s#from './lib/#from 'waystone-live-lib/#" "${HERE}/waystone-live.spec.ts" >"${e2e}/waystone-live.spec.ts"
  cp "${HERE}/playwright.config.ts" "${e2e}/"
  (cd "${SRC}/app/e2e-stack" && WAYSTONE_LIVE_CONTROL="${HERE}/run-live.sh" WAYSTONE_EVIDENCE_DIR="${EVIDENCE}" \
    WAYSTONE_LIVE_DIR="${STATE}" WAYSTONE_DIST="${PACKAGE}/dist/index.js" WAYSTONE_LIVE_COMMITS="$(commits_json)" \
    WAYSTONE_LIVE_NO_EXPLORER="$([[ "$(cat "${RUN}/mode")" == "app" ]] && echo 1 || echo 0)" \
    WAYSTONE_LIVE_CHROMIUM="$(cat "${RUN}/chromium" 2>/dev/null)" \
    bounded 2400 "browser suite" npx playwright test -c waystone-live/playwright.config.ts) || result=$?
  [[ -f "${EXPLORER_STATE}/run/evidence.json" ]] && cp "${EXPLORER_STATE}/run/evidence.json" "${EVIDENCE}/explorer-scenario.json"
  cp "${LOGS}"/*.log "${EVIDENCE}/" 2>/dev/null || true
  # The site's service logs (electrs, backend, producer, status) and the node's debug.log of this run.
  mkdir -p "${EVIDENCE}/site-logs"
  cp "${EXPLORER_STATE}"/logs/*.log "${EVIDENCE}/site-logs/" 2>/dev/null || true
  tail -n 2000 "${EXPLORER_STATE}/node/regtest/debug.log" >"${EVIDENCE}/site-logs/node-debug.log" 2>/dev/null || true
  node "${HERE}/lib/evidence.mjs" summary "${EVIDENCE}/live.json" || result=1
  log "evidence in ${EVIDENCE}"
  return "${result}"
}

node_control() {
  local cli=("${EXPLORER_STATE}/bin/bitcoin-cli" -regtest -datadir="${EXPLORER_STATE}/node" -rpcport="${NODE_PORT}")
  case "$1" in
    stop)
      as_explorer "${cli[@]}" stop >/dev/null || die "the patched node does not run"
      # Until the process is gone: a new start needs the lock of the data directory.
      for _ in $(seq 1 90); do
        pgrep -u "${EXPLORER_USER}" -f -- "bitcoind .*-datadir=${EXPLORER_STATE}/node( |$)" >/dev/null || break
        sleep 1
      done
      log "patched node stopped"
      ;;
    start)
      as_explorer "${EXPLORER_STATE}/bin/bitcoind" "${NODE_FLAGS[0]}" -datadir="${EXPLORER_STATE}/node" \
        "${NODE_FLAGS[@]:1}" -rpcport="${NODE_PORT}" -daemon >/dev/null
      for _ in $(seq 1 60); do
        as_explorer "${cli[@]}" getblockcount >/dev/null 2>&1 && break
        sleep 1
      done
      log "patched node started, height $(as_explorer "${cli[@]}" getblockcount)"
      ;;
    *) usage ;;
  esac
}

sync_control() {
  case "$1" in
    stop)
      stop_bg wallet-sync
      log "sync service stopped"
      ;;
    start)
      secrets
      start_wallet_sync
      log "sync service started"
      ;;
    *) usage ;;
  esac
}

switch_control() {
  [[ "$1" == "on" || "$1" == "off" ]] || usage
  secrets
  node "${HERE}/lib/switch.mjs" "${SRC}/wallet-api/dist/config/environments/loc.js" "$1"
  restart_wallet
}

vanilla_control() {
  local dir="${STATE}/vanilla"
  local cli=("${EXPLORER_STATE}/bin/bitcoin-cli" -regtest -datadir="${dir}" -rpcport="${VANILLA_PORT}")
  [[ "$1" == "on" || "$1" == "off" ]] || usage
  secrets
  case "$1" in
    on)
      # The same least-privilege login as at the patched node: wallet-api and the sync never get a full-rights cookie.
      walletsync_login "${dir}" "${STATE}/vanilla-login/.cookie"
      as_explorer "${EXPLORER_STATE}/bin/bitcoind" "${VANILLA_FLAGS[0]}" -datadir="${dir}" "${VANILLA_FLAGS[@]:1}" \
        -rpcport="${VANILLA_PORT}" -daemon >/dev/null
      for _ in $(seq 1 60); do
        as_explorer "${cli[@]}" getblockcount >/dev/null 2>&1 && break
        sleep 1
      done
      echo "${VANILLA_PORT} ${STATE}/vanilla-login/.cookie" >"${RUN}/node-target"
      log "vanilla node (without the experimental rules) on 127.0.0.1:${VANILLA_PORT}; wallet-api relays to it"
      ;;
    off)
      vanilla_stop
      cp "${RUN}/node-target.default" "${RUN}/node-target"
      log "wallet-api relays to the patched node again"
      ;;
    *) usage ;;
  esac
  restart_wallet
  # Every restart of wallet-api and the sync: their node login is walletsync (evidence of the run).
  mkdir -p "${EVIDENCE}"
  sync_login_check | tee -a "${EVIDENCE}/walletsync-login.txt" ||
    die "the sync's node login is not the least-privilege walletsync login"
}

vanilla_stop() {
  local dir="${STATE}/vanilla"
  if [[ -d "${dir}" ]]; then
    as_explorer "${EXPLORER_STATE}/bin/bitcoin-cli" -regtest -datadir="${dir}" -rpcport="${VANILLA_PORT}" stop \
      >/dev/null 2>&1 || true
    for _ in $(seq 1 30); do
      pgrep -u "${EXPLORER_USER}" -f "datadir=${dir}" >/dev/null || break
      sleep 1
    done
    rm -rf "${dir}" "${STATE}/vanilla-login"
  fi
}

down() {
  for name in app front-api dfx-api-stub wallet-sync wallet-api; do stop_bg "${name}"; done
  vanilla_stop
  docker rm -f "${PG_CONTAINER}" >/dev/null 2>&1 || true
  if [[ -d "${EXPLORER_STATE}" ]]; then
    # Without the checkout (its state directory is gone) the site is fetched again: only its own script removes it.
    [[ -f "${SITE_SCRIPT}" ]] || waystone_info
    site bash "${SITE_SCRIPT}" down
  fi
  rm -rf "${STATE}"
  log "live harness stopped; ${STATE} deleted (evidence kept in ${EVIDENCE})"
}

# Every command works in the state directory: a foreign one is refused before anything else.
case "${1:-}" in
  up | contract | site-smoke | test | down | status | check | node | sync | switch | vanilla) require_own_state ;;
  *) usage ;;
esac

case "$1" in
  up) up "${2:-}" ;;
  contract) run_contract ;;
  site-smoke) site_smoke ;;
  test) run_test ;;
  down) down ;;
  status) status ;;
  check) check ;;
  node) node_control "${2:-}" ;;
  sync) sync_control "${2:-}" ;;
  switch) switch_control "${2:-}" ;;
  vanilla) vanilla_control "${2:-}" ;;
esac
