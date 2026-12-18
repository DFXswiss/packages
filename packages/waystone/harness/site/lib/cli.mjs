// The commands of bin/site.mjs. run-site.sh calls them; each service runs as its own system user and reads its node
// login from its own directory (0700). No command prints a password. There is no faucet command: the site funds no one.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BURN_ADDRESS, PORTS } from './network.mjs';
import { brandExplorerIndex, renderSite } from './pages.mjs';
import { createProducer, createProducerServer } from './producer.mjs';
import { createRpc, newRpcLogin } from './rpc.mjs';
import { createStatusServer } from './status.mjs';
import { listenLoopback } from './http.mjs';
import { isLoopbackAddress, listenersReport } from './listeners.mjs';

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

const siteUrl = (env) => env.WAYSTONE_SITE_URL || `http://127.0.0.1:${PORTS.site}/`;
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

/** A started service ends cleanly on SIGTERM (run-site.sh down). */
const exitOnTerm = () => process.once('SIGTERM', () => process.exit(0));

/**
 * Runs one command; answers its exit code. A service keeps running after the answer (its server is open); `started`
 * receives its handles (the tests close them).
 */
export async function main(args, env, io = console, started = exitOnTerm, deps = {}) {
  const [command, ...rest] = args;
  const port = (name, fallback) => intEnv(env, name, fallback, 0, 65535);
  switch (command) {
    case 'rpcauth': {
      // `cookie` writes `user:password` (the cookie-file form electrs reads), else JSON.
      const [user, file, format] = rest;
      const login = newRpcLogin(user);
      writePrivate(
        file,
        format === 'cookie'
          ? `${login.user}:${login.password}`
          : JSON.stringify({ user: login.user, password: login.password }),
      );
      io.log(login.rpcauth);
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
      const listening = await listenLoopback(server, port('PRODUCER_PORT', PORTS.producer));
      producer.start();
      // The handles (and the SIGTERM handler) before the announcement: whoever waits for it may stop the service.
      started({ server, producer });
      io.log(`producer on 127.0.0.1:${listening}`);
      return 0;
    }
    case 'status': {
      const server = createStatusServer({ rpc: nodeRpc(env.STATUS_DIR, env), blockIntervalS: blockIntervalS(env) });
      const listening = await listenLoopback(server, port('STATUS_PORT', PORTS.status));
      started({ server });
      io.log(`status on 127.0.0.1:${listening}`);
      return 0;
    }
    case 'render': {
      const files = renderSite({
        siteUrl: siteUrl(env),
        appUrl: env.WAYSTONE_APP_URL || 'http://localhost:3001/',
        blockIntervalS: blockIntervalS(env),
        corePatchSha256: env.CORE_PATCH_SHA256,
        brandingPatchSha256: env.BRANDING_PATCH_SHA256,
        sourceRef: env.WAYSTONE_SOURCE_REF || 'feat/waystone-regtest-01a286a3',
      });
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(rest[0], path)), { recursive: true });
        writeFileSync(join(rest[0], path), content);
      }
      io.log(`rendered ${Object.keys(files).length} files into ${rest[0]}`);
      return 0;
    }
    case 'brand': {
      for (const file of rest) writeFileSync(file, brandExplorerIndex(readFileSync(file, 'utf8'), siteUrl(env)));
      return 0;
    }
    case 'listeners': {
      const report = (deps.listeners ?? listenersReport)();
      for (const l of report.site) {
        io.log(
          `${isLoopbackAddress(l.address) ? 'ok  ' : 'OUT '} ${l.proto} ${l.address}:${l.port} ${l.program} ${l.user}`,
        );
      }
      for (const l of report.others) {
        io.log(`INFO ${l.proto} ${l.address}:${l.port} ${l.program ?? '?'} ${l.user ?? '?'} (not the site's; not counted)`);
      }
      if (report.site.length === 0) io.error('no listener of the site');
      return report.ok ? 0 : 1;
    }
    default:
      io.error('usage: site.mjs rpcauth|producer|status|render|brand|listeners');
      return 2;
  }
}
