// /status.json of waystone.info: the health and tip of the node, electrs, the explorer backend, the faucet and the
// producer. Read-only: the node login may call only getblockchaininfo, getnetworkinfo and getmempoolinfo; the other
// services are asked over their loopback health endpoints.
import { createServer } from 'node:http';
import { sendJson } from './http.mjs';
import { CHAIN, MAGIC, NETWORK_NAME, PORTS } from './network.mjs';

async function probe(fn) {
  try {
    return { ok: true, ...(await fn()) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.json();
}

export async function collectStatus({ rpc, fetchImpl = fetch, blockIntervalS, now = Date.now }) {
  const local = (port, path) => `http://127.0.0.1:${port}${path}`;
  const [node, electrs, backend, faucet, producer] = await Promise.all([
    probe(async () => {
      const chain = await rpc('getblockchaininfo');
      const net = await rpc('getnetworkinfo');
      const mempool = await rpc('getmempoolinfo');
      if (chain.chain !== CHAIN || chain.waystone_experimental !== true) {
        throw new Error(`unexpected node: chain ${chain.chain}, waystone_experimental ${chain.waystone_experimental}`);
      }
      return {
        chain: chain.chain,
        waystoneExperimental: chain.waystone_experimental,
        height: chain.blocks,
        hash: chain.bestblockhash,
        time: chain.time,
        subversion: net.subversion,
        peers: net.connections,
        mempoolTxs: mempool.size,
      };
    }),
    probe(async () => ({ height: Number(await getJson(fetchImpl, local(PORTS.electrs, '/blocks/tip/height'))) })),
    probe(async () => {
      const info = await getJson(fetchImpl, local(PORTS.backend, '/api/v1/backend-info'));
      return { backend: info.backend, version: info.version };
    }),
    probe(async () => {
      const info = await getJson(fetchImpl, local(PORTS.faucet, '/faucet/api/info'));
      return { balanceSats: info.balanceSats, address: info.address };
    }),
    probe(async () => {
      const health = await getJson(fetchImpl, local(PORTS.producer, '/health'));
      if (!health.ok) throw new Error(health.lastError ?? 'no block in three intervals');
      return { lastHeight: health.lastHeight, lastAt: health.lastAt, intervalS: health.intervalS };
    }),
  ]);
  if (electrs.ok && node.ok && Math.abs(electrs.height - node.height) > 1) {
    Object.assign(electrs, { ok: false, error: `electrs at ${electrs.height}, node at ${node.height}` });
  }
  const services = { node, electrs, backend, faucet, producer };
  return {
    ok: Object.values(services).every((service) => service.ok),
    network: { name: NETWORK_NAME, chain: CHAIN, magic: MAGIC, p2pPort: PORTS.p2p, blockIntervalS, experimental: true },
    tip: node.ok ? { height: node.height, hash: node.hash, time: node.time } : null,
    services,
    checkedAt: new Date(now()).toISOString(),
  };
}

export function createStatusServer(options) {
  return createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/status.json') {
      const status = await collectStatus(options);
      sendJson(res, status.ok ? 200 : 503, status);
    } else {
      sendJson(res, 404, { error: 'not-found' });
    }
  });
}
