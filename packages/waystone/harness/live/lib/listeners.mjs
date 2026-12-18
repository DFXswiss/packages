// EXPERIMENTAL Waystone live harness: checks that every listener of the harness is bound to loopback. Input is the
// output of `ss -ltnpH` (TCP listeners with their processes, no header).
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

/** CLI: `ss -ltnpH | node listeners.mjs <ports,comma> [pids,comma]`; exit 1 on a violation or a missing port. */
export function main(argv, input, log = console.log) {
  const list = (value) => (value ?? '').split(',').filter(Boolean).map(Number);
  const result = checkListeners(input, { ports: list(argv[0]), pids: list(argv[1]) });
  for (const l of result.listeners) log(`${isLoopback(l.host) ? 'ok  ' : 'FAIL'} ${l.host}:${l.port}`);
  for (const port of result.missing) log(`FAIL nothing listens on port ${port}`);
  return result.violations.length === 0 && result.missing.length === 0 ? 0 : 1;
}

// The entry point only; the tests run it as a process (test/listeners.test.mjs).
/* node:coverage ignore next 3 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2), readFileSync(0, 'utf8'));
}
