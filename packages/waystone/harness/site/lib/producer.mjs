// The block producer of the Waystone network: one block every `intervalMs` to the burn address, so transactions relayed
// through POST /api/tx confirm (as Mutinynet's 30-second blocks). Its login may call only getblockchaininfo and
// generatetoaddress. Health on 127.0.0.1 for the status service.
import { createServer } from 'node:http';
import { sendJson } from './http.mjs';

export function createProducer({ rpc, address, intervalMs, log = () => {}, now = Date.now }) {
  const state = { blocks: 0, lastHash: null, lastHeight: null, lastAt: null, lastError: null, startedAt: now() };
  let timer;

  async function tick() {
    try {
      const [hash] = await rpc('generatetoaddress', [1, address]);
      state.lastHeight = (await rpc('getblockchaininfo')).blocks;
      state.lastHash = hash;
      state.lastAt = now();
      state.blocks += 1;
      state.lastError = null;
      log(`producer: block ${state.lastHeight} ${hash}`);
    } catch (error) {
      state.lastError = error.message;
      log(`producer: ${error.message}`);
    }
    return state;
  }

  function health() {
    const since = state.lastAt ?? state.startedAt;
    const late = intervalMs > 0 && now() - since > 3 * intervalMs;
    return { ok: state.lastError === null && !late, intervalS: intervalMs / 1000, address, ...state };
  }

  return {
    tick,
    health,
    start() {
      if (intervalMs > 0) timer = setInterval(tick, intervalMs);
    },
    stop() {
      clearInterval(timer);
    },
  };
}

export function createProducerServer(producer) {
  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') sendJson(res, 200, producer.health());
    else sendJson(res, 404, { error: 'not-found' });
  });
}
