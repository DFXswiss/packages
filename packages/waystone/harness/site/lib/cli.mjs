// The commands of bin/site.mjs. run-site.sh calls them; each service runs as its own system user and reads its node
// login from its own directory (0700). No command prints a key or a password.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createFaucet, createFaucetServer, FAUCET_DEFAULTS } from './faucet.mjs';
import { createLimiter } from './limits.mjs';
import { BURN_ADDRESS, HRP, PORTS } from './network.mjs';
import { EXPLORER_SNIPPET, renderSite } from './pages.mjs';
import { createProducer, createProducerServer } from './producer.mjs';
import { createRpc, newRpcLogin } from './rpc.mjs';
import { createStatusServer } from './status.mjs';
import { bytesToHex, hexToBytes, p2trKey, randomSecret } from './tx.mjs';
import { listenLoopback } from './http.mjs';

/** An integer of `env[name]` within [min, max], else `fallback` when unset; anything else throws. */
export function intEnv(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function faucetConfig(env) {
  const d = FAUCET_DEFAULTS;
  const maxSats = intEnv(env, 'FAUCET_MAX_SATS', d.maxSats, 10_000, 100_000_000);
  return {
    defaultSats: Math.min(intEnv(env, 'FAUCET_DEFAULT_SATS', d.defaultSats, 10_000, 100_000_000), maxSats),
    minSats: d.minSats,
    maxSats,
    feeSats: d.feeSats,
    perIpPerHour: intEnv(env, 'FAUCET_PER_IP_PER_HOUR', d.perIpPerHour, 1, 1000),
    perAddressPerHour: intEnv(env, 'FAUCET_PER_ADDRESS_PER_HOUR', d.perAddressPerHour, 1, 1000),
    globalPerHour: intEnv(env, 'FAUCET_GLOBAL_PER_HOUR', d.globalPerHour, 1, 10_000),
    maxBodyBytes: d.maxBodyBytes,
  };
}

const blockIntervalS = (env) => intEnv(env, 'WAYSTONE_BLOCK_INTERVAL_S', 30, 0, 3600);

function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function nodeRpc(dir, env) {
  const login = JSON.parse(readFileSync(join(dir, 'rpc.json'), 'utf8'));
  const port = intEnv(env, 'WAYSTONE_RPC_PORT', PORTS.rpc, 1, 65535);
  return createRpc({ url: `http://127.0.0.1:${port}/`, user: login.user, password: login.password });
}

/** Retries `fn` until it resolves (the node may still be starting), at most `attempts` times. */
export async function retry(fn, attempts, delayMs, log) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts) throw error;
      log(`retry ${attempt}/${attempts}: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** A started service ends cleanly on SIGTERM (run-site.sh down). */
const exitOnTerm = () => process.once('SIGTERM', () => process.exit(0));

/**
 * Runs one command; answers its exit code. A service keeps running after the answer (its server is open); `started`
 * receives its handles (the tests close them).
 */
export async function main(args, env, io = console, started = exitOnTerm) {
  const [command, ...rest] = args;
  const port = (name, fallback) => intEnv(env, name, fallback, 0, 65535);
  switch (command) {
    case 'rpcauth': {
      const [user, file] = rest;
      const login = newRpcLogin(user);
      writePrivate(file, JSON.stringify({ user: login.user, password: login.password }));
      io.log(login.rpcauth);
      return 0;
    }
    case 'faucet-init': {
      const file = join(rest[0], 'key.json');
      if (!existsSync(file)) writePrivate(file, JSON.stringify({ secret: bytesToHex(randomSecret()) }));
      const secret = hexToBytes(JSON.parse(readFileSync(file, 'utf8')).secret);
      io.log(p2trKey(secret, HRP).address);
      return 0;
    }
    case 'faucet': {
      const dir = env.FAUCET_DIR;
      const config = faucetConfig(env);
      const key = p2trKey(hexToBytes(JSON.parse(readFileSync(join(dir, 'key.json'), 'utf8')).secret), HRP);
      const limiter = createLimiter({
        perIp: config.perIpPerHour,
        perAddress: config.perAddressPerHour,
        global: config.globalPerHour,
      });
      const faucet = createFaucet({ rpc: nodeRpc(dir, env), key, limiter, config, log: io.log });
      await retry(() => faucet.load(), intEnv(env, 'WAYSTONE_RETRIES', 120, 1, 10_000), 1000, io.log);
      const server = createFaucetServer(faucet, config);
      io.log(`faucet on 127.0.0.1:${await listenLoopback(server, port('FAUCET_PORT', PORTS.faucet))}`);
      started({ server, faucet });
      return 0;
    }
    case 'producer': {
      const producer = createProducer({
        rpc: nodeRpc(env.PRODUCER_DIR, env),
        address: BURN_ADDRESS,
        intervalMs: blockIntervalS(env) * 1000,
        log: io.log,
      });
      const server = createProducerServer(producer);
      io.log(`producer on 127.0.0.1:${await listenLoopback(server, port('PRODUCER_PORT', PORTS.producer))}`);
      producer.start();
      started({ server, producer });
      return 0;
    }
    case 'status': {
      const server = createStatusServer({ rpc: nodeRpc(env.STATUS_DIR, env), blockIntervalS: blockIntervalS(env) });
      io.log(`status on 127.0.0.1:${await listenLoopback(server, port('STATUS_PORT', PORTS.status))}`);
      started({ server });
      return 0;
    }
    case 'render': {
      const files = renderSite({
        siteUrl: env.WAYSTONE_SITE_URL || `http://127.0.0.1:${PORTS.site}/`,
        appUrl: env.WAYSTONE_APP_URL || 'http://localhost:3001/',
        blockIntervalS: blockIntervalS(env),
        corePatchSha256: env.CORE_PATCH_SHA256,
        brandingPatchSha256: env.BRANDING_PATCH_SHA256,
        sourceRef: env.WAYSTONE_SOURCE_REF || 'feat/waystone-regtest-01a286a3',
        faucet: faucetConfig(env),
      });
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(rest[0], path)), { recursive: true });
        writeFileSync(join(rest[0], path), content);
      }
      io.log(`rendered ${Object.keys(files).length} files into ${rest[0]}`);
      return 0;
    }
    case 'inject': {
      for (const file of rest) {
        const html = readFileSync(file, 'utf8');
        if (!html.includes(EXPLORER_SNIPPET))
          writeFileSync(file, html.replace('</body>', `${EXPLORER_SNIPPET}</body>`));
      }
      return 0;
    }
    default:
      io.error('usage: site.mjs rpcauth|faucet-init|faucet|producer|status|render|inject');
      return 2;
  }
}
