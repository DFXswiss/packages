// EXPERIMENTAL Waystone live harness: checks that every listener of the harness is bound to loopback. Input is the
// output of `ss -ltnpH` (TCP listeners with their processes, no header), or with --machine of `ss -tulnpH` (TCP and UDP
// of the whole machine: no nginx, node, electrs, Node.js, Postgres or browser socket outside loopback, whoever runs it).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

/** `host` and `port` of a local address column (`127.0.0.1:80`, `[::1]:80`, `*:80`, `127.0.0.1%lo:53`). */
export function parseAddress(column) {
  const match = /^(?:\[([^\]]+)\]|([^\s]*?)):(\d+|\*)$/.exec(column);
  if (!match) return undefined;
  const host = (match[1] ?? match[2]).replace(/%.*$/, '');
  return { host: host === '*' ? '0.0.0.0' : host, port: match[3] === '*' ? undefined : Number(match[3]) };
}

/** The listeners of `ss -ltnpH` output: host, port and the pids of the process column. */
export function parseSs(text) {
  const listeners = [];
  for (const line of text.split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 5 || columns[0] !== 'LISTEN') continue;
    const address = parseAddress(columns[3]);
    if (!address) continue;
    const pids = [
      ...columns
        .slice(5)
        .join(' ')
        .matchAll(/pid=(\d+)/g),
    ].map((m) => Number(m[1]));
    listeners.push({ ...address, pids });
  }
  return listeners;
}

export const isLoopback = (host) => LOOPBACK.test(host);

/**
 * Checks the listeners against the harness: every listener on one of `ports` or of one of `pids` must be on loopback
 * (`violations`), and every port of `ports` must have a listener (`missing`).
 */
export function checkListeners(text, { ports = [], pids = [] } = {}) {
  const listeners = parseSs(text);
  const ours = listeners.filter((l) => ports.includes(l.port) || l.pids.some((pid) => pids.includes(pid)));
  return {
    listeners: ours,
    violations: ours.filter((l) => !isLoopback(l.host)),
    missing: ports.filter((port) => !listeners.some((l) => l.port === port)),
  };
}

/**
 * The programs whose sockets must never be reachable from outside the machine, whoever runs them: the web server, the
 * nodes, electrs, Node.js services, Postgres (and Docker's proxy that publishes it) and the browser. Names as `ss`
 * shows them (the process name, at most 15 characters).
 */
export const GUARDED = Object.freeze([
  'nginx',
  'bitcoind',
  'electrs',
  'node',
  'postgres',
  'docker-proxy',
  'chrome',
  'chromium',
  'chromium-browse',
  'headless_shell',
]);

/**
 * A process name of a GUARDED program: the name itself or the name of one of its threads, `<name>-<thread>` (Node.js
 * names its main thread `node-MainThread`, which `ss` shows for every Node.js service).
 */
export const isGuarded = (name) => GUARDED.some((guarded) => name === guarded || name.startsWith(`${guarded}-`));

/**
 * Every TCP listener and every unconnected UDP socket of `ss -tulnpH` output (IPv4 and IPv6): protocol, host, port and
 * the names and pids of its processes (none for a socket without a process column).
 */
export function parseMachine(text) {
  const sockets = [];
  for (const line of text.split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 6) continue;
    const [protocol, state] = columns;
    if (!((protocol === 'tcp' && state === 'LISTEN') || (protocol === 'udp' && state === 'UNCONN'))) continue;
    const address = parseAddress(columns[4]);
    if (!address) continue;
    const processes = [
      ...columns
        .slice(6)
        .join(' ')
        .matchAll(/\("([^"]+)",pid=(\d+)/g),
    ];
    sockets.push({
      protocol,
      ...address,
      names: [...new Set(processes.map((m) => m[1]))],
      pids: processes.map((m) => Number(m[2])),
    });
  }
  return sockets;
}

/**
 * The whole machine: every socket of a GUARDED program must be on loopback (`violations`), whatever user runs it; the
 * sockets of other programs (the platform's guest agent, sshd, the resolver) are listed as `info`.
 */
export function checkMachine(text) {
  const sockets = parseMachine(text);
  const guarded = (s) => s.names.some(isGuarded);
  return {
    guarded: sockets.filter(guarded),
    violations: sockets.filter((s) => guarded(s) && !isLoopback(s.host)),
    info: sockets.filter((s) => !guarded(s)),
  };
}

const describe = (s) => `${s.protocol} ${s.host}:${s.port ?? '*'} ${s.names.join(',') || '(no process)'}`;

/**
 * CLI: `ss -ltnpH | node listeners.mjs <ports,comma> [pids,comma]` (the harness's own listeners) or
 * `ss -tulnpH | node listeners.mjs --machine` (every listener of the machine); exit 1 on a violation or a missing port.
 */
export function main(argv, input, log = console.log) {
  if (argv[0] === '--machine') {
    const result = checkMachine(input);
    for (const s of result.guarded) log(`${isLoopback(s.host) ? 'ok  ' : 'FAIL'} ${describe(s)}`);
    for (const s of result.info) log(`info ${describe(s)}`);
    return result.violations.length === 0 ? 0 : 1;
  }
  const list = (value) => (value ?? '').split(',').filter(Boolean).map(Number);
  const result = checkListeners(input, { ports: list(argv[0]), pids: list(argv[1]) });
  for (const l of result.listeners) log(`${isLoopback(l.host) ? 'ok  ' : 'FAIL'} ${l.host}:${l.port}`);
  for (const port of result.missing) log(`FAIL nothing listens on port ${port}`);
  return result.violations.length === 0 && result.missing.length === 0 ? 0 : 1;
}

// The entry point; the tests run it as a process (test/listeners.test.mjs), c8 measures that process too.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2), readFileSync(0, 'utf8'));
}
