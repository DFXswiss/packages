#!/usr/bin/env bash
# agent-resources: cpus=8
#
# EXPERIMENTAL, LOCALHOST ONLY: waystone.info, a local fork of the mempool/mempool explorer (pinned tag, AGPL-3.0) with
# the waystone.info branding patch, on top of the experimental Waystone regtest node of ../regtest-node.
#
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/explorer/run-explorer.sh up     # build, start, fill the chain
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/explorer/run-explorer.sh status
#   WAYSTONE_HARNESS=1 bash packages/waystone/harness/explorer/run-explorer.sh down   # stop and delete everything
#
# Isolation: every process (bitcoind, the mempool backend, nginx) runs as the system user waystone-explorer, whose
# traffic an iptables/ip6tables owner rule confines to the loopback interface; bitcoind has no P2P socket and no peer,
# its RPC is bound to 127.0.0.1; the backend listens only on a Unix socket; nginx listens only on 127.0.0.1:4080. The
# backend has no database, no price feed, no pool list download, no services API and no fallback server; the frontend
# offers regtest only. Nothing is published, nothing is shared, no secret is used (the node's cookie stays local).
# Needs root on a disposable Ubuntu machine (a work VM), Node.js 24, Rust (for the backend's rust-gbt) and git.
set -euo pipefail

if [[ "${WAYSTONE_HARNESS:-}" != "1" ]]; then
  echo "Refusing to run: set WAYSTONE_HARNESS=1 to start the experimental local explorer." >&2
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE="$(cd "${HERE}/../.." && pwd)"
STATE="${WAYSTONE_EXPLORER_DIR:-/var/lib/waystone-explorer}"
USER_NAME=waystone-explorer
PORT=4080
RPC_PORT=18443
MEMPOOL_TAG=v3.3.2
MEMPOOL_COMMIT=9b75f724f8002fdb78d6e6e5ba004cc75b06bf51
BRANDING_PATCH="${HERE}/waystone-branding-${MEMPOOL_TAG}.patch"
CORE_DIR_BIN="${WAYSTONE_CORE_DIR:-${HOME}/.cache/dfx-waystone-core}/bitcoin-31.3/build/bin"
CORE_BIN="${STATE}/bin" # copies the explorer user may execute
SOCKET="${STATE}/run/backend.sock"
as_user() { runuser -u "${USER_NAME}" -- "$@"; }

firewall() {
  local action="$1"
  for tool in iptables ip6tables; do
    while "${tool}" -C OUTPUT -m owner --uid-owner "${USER_NAME}" ! -o lo -j REJECT 2>/dev/null; do
      "${tool}" -D OUTPUT -m owner --uid-owner "${USER_NAME}" ! -o lo -j REJECT
    done
    [[ "${action}" == "on" ]] && "${tool}" -I OUTPUT 1 -m owner --uid-owner "${USER_NAME}" ! -o lo -j REJECT
  done
  return 0
}

build() {
  WAYSTONE_HARNESS=1 bash "${HERE}/../regtest-node/run.sh" build
  id "${USER_NAME}" >/dev/null 2>&1 || useradd --system --home-dir "${STATE}" --shell /usr/sbin/nologin "${USER_NAME}"
  command -v nginx >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx-light iptables >/dev/null
  mkdir -p "${STATE}"
  if [[ ! -d "${STATE}/mempool/.git" ]]; then
    git clone -q --depth 1 --branch "${MEMPOOL_TAG}" https://github.com/mempool/mempool.git "${STATE}/mempool"
  fi
  # The checkout belongs to the explorer user after the first run; trust exactly this directory.
  local repo=(git -c "safe.directory=${STATE}/mempool" -C "${STATE}/mempool")
  [[ "$("${repo[@]}" rev-parse HEAD)" == "${MEMPOOL_COMMIT}" ]] || { echo "unexpected mempool commit" >&2; exit 1; }
  if ! "${repo[@]}" apply --reverse --check "${BRANDING_PATCH}" 2>/dev/null; then
    "${repo[@]}" apply "${BRANDING_PATCH}"
  fi
  cp "${HERE}/mempool-frontend-config.json" "${STATE}/mempool/frontend/mempool-frontend-config.json"
  (cd "${STATE}/mempool/backend" && [[ -d dist ]] || { npm ci --no-audit --no-fund && npm run build; })
  (cd "${STATE}/mempool/frontend" && [[ -d dist/mempool/browser ]] || {
    CYPRESS_INSTALL_BINARY=0 npm ci --no-audit --no-fund
    npm run generate-themes && npm run generate-config
    npx ng build --configuration production
    npm run copy-themes && rsync -a ./src/resources ./dist/mempool/browser
  })
  # The upstream asset sync (sync-assets.js) downloads from the upstream CDN; it is never run here.
  mkdir -p "${STATE}/node" "${STATE}/run" "${STATE}/nginx" "${STATE}/bin"
  install -m 0755 "${CORE_DIR_BIN}/bitcoind" "${CORE_DIR_BIN}/bitcoin-cli" "${STATE}/bin/"
  chown -R "${USER_NAME}" "${STATE}"
}

backend_config() {
  cat > "${STATE}/mempool/backend/mempool-config.json" <<EOF
{
  "MEMPOOL": {
    "OFFICIAL": false, "NETWORK": "regtest", "BACKEND": "none", "ENABLED": true, "HTTP_PORT": 8999,
    "UNIX_SOCKET_PATH": "${SOCKET}", "SPAWN_CLUSTER_PROCS": 0, "API_URL_PREFIX": "/api/v1/", "POLL_RATE_MS": 2000,
    "CACHE_DIR": "${STATE}/run/cache", "CACHE_ENABLED": false, "INDEXING_BLOCKS_AMOUNT": 0, "EXTERNAL_ASSETS": [],
    "AUTOMATIC_POOLS_UPDATE": false, "POOLS_JSON_URL": "", "POOLS_JSON_TREE_URL": "", "AUDIT": false, "RUST_GBT": true,
    "PRICE_UPDATES_PER_HOUR": 0, "STDOUT_LOG_MIN_PRIORITY": "info", "USER_AGENT": "waystone.info-local"
  },
  "CORE_RPC": { "HOST": "127.0.0.1", "PORT": ${RPC_PORT}, "COOKIE": true, "COOKIE_PATH": "${STATE}/node/regtest/.cookie", "TIMEOUT": 60000 },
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
  "EXTERNAL_DATA_SERVER": { "MEMPOOL_API": "", "MEMPOOL_ONION": "", "LIQUID_API": "", "LIQUID_ONION": "" },
  "ESPLORA": { "REST_API_URL": "", "FALLBACK": [] }
}
EOF
  chown "${USER_NAME}" "${STATE}/mempool/backend/mempool-config.json"
}

nginx_config() {
  cat > "${STATE}/nginx/nginx.conf" <<EOF
pid ${STATE}/run/nginx.pid;
error_log ${STATE}/run/nginx-error.log;
events {}
http {
  include /etc/nginx/mime.types;
  access_log ${STATE}/run/nginx-access.log;
  client_body_temp_path ${STATE}/run/nginx-body;
  proxy_temp_path ${STATE}/run/nginx-proxy;
  fastcgi_temp_path ${STATE}/run/nginx-fastcgi;
  uwsgi_temp_path ${STATE}/run/nginx-uwsgi;
  scgi_temp_path ${STATE}/run/nginx-scgi;
  server {
    listen 127.0.0.1:${PORT};
    root ${STATE}/mempool/frontend/dist/mempool/browser;
    index index.html;
    location /api/v1/services { return 404; }
    location /api/v1/ws { proxy_pass http://unix:${SOCKET}:/; proxy_http_version 1.1; proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection "Upgrade"; }
    location /api/v1 { proxy_pass http://unix:${SOCKET}:/api/v1; }
    location /api/ { proxy_pass http://unix:${SOCKET}:/api/v1/; }
    location / { try_files \$uri \$uri/ /index.html; }
  }
}
EOF
}

up() {
  build
  firewall on
  as_user "${CORE_BIN}/bitcoind" -regtest -datadir="${STATE}/node" -waystoneexperimental=1 -txindex=1 -listen=0 \
    -connect=0 -dnsseed=0 -fixedseeds=0 -natpmp=0 -server=1 -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1 \
    -rpcport="${RPC_PORT}" -daemon
  for _ in $(seq 1 60); do as_user "${CORE_BIN}/bitcoin-cli" -regtest -datadir="${STATE}/node" -rpcport="${RPC_PORT}" getblockcount >/dev/null 2>&1 && break; sleep 0.5; done
  if [[ "$(as_user "${CORE_BIN}/bitcoin-cli" -regtest -datadir="${STATE}/node" -rpcport="${RPC_PORT}" getblockcount)" == "0" ]]; then
    # Fill the chain with the harness scenario: P2MR funding, valid spends of the three key types, rejected blocks.
    # It runs as the caller (it needs the package's dist and node_modules) and talks only to the loopback RPC.
    RPC_PORT="${RPC_PORT}" DATADIR="${STATE}/node" PHASE=enforced EVIDENCE="${STATE}/run/evidence.json" \
      node "${PACKAGE}/harness/regtest-node/scenario.mjs" >/dev/null
  fi
  backend_config
  (cd "${STATE}/mempool/backend" && as_user nohup node --max-old-space-size=2048 dist/index.js > "${STATE}/run/backend.log" 2>&1 &)
  for _ in $(seq 1 60); do [[ -S "${SOCKET}" ]] && break; sleep 0.5; done
  nginx_config
  as_user nginx -c "${STATE}/nginx/nginx.conf" -p "${STATE}/nginx"
  status
}

status() {
  echo "== waystone.info (EXPERIMENTAL, regtest only): http://127.0.0.1:${PORT}/  API: http://127.0.0.1:${PORT}/api/blocks/tip/height"
  ss -ltnp | grep -E "127.0.0.1:(${PORT}|${RPC_PORT})" || true
  curl -sf "http://127.0.0.1:${PORT}/api/blocks/tip/height" && echo " (tip height via the explorer API)"
}

down() {
  [[ -f "${STATE}/run/nginx.pid" ]] && as_user nginx -c "${STATE}/nginx/nginx.conf" -p "${STATE}/nginx" -s stop || true
  pkill -u "${USER_NAME}" -f "dist/index.js" || true
  as_user "${CORE_BIN}/bitcoin-cli" -regtest -datadir="${STATE}/node" -rpcport="${RPC_PORT}" stop 2>/dev/null || true
  sleep 3
  pkill -u "${USER_NAME}" || true
  firewall off
  rm -rf "${STATE}"
  echo "== waystone.info stopped; ${STATE} deleted"
}

case "${1:-}" in
  up) up ;;
  status) status ;;
  down) down ;;
  *) echo "usage: run-explorer.sh up|status|down" >&2; exit 2 ;;
esac
