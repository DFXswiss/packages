// Loopback-only proof of the site: every TCP/UDP listener on the machine (IPv4 and IPv6) that belongs to the site, by
// its program (nginx, bitcoind, electrs: whoever runs them, so also a distro nginx service) or by its user (the site's
// service users, also their Node.js services), must be bound to a loopback address. `site.mjs listeners` runs it on
// `ss -H -lntup` for `status` and `smoke`.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { SERVICE_USERS } from './network.mjs';

/** The programs of the site's packages: a listener of one of them is the site's, whichever user runs it. */
export const SITE_PROGRAMS = Object.freeze(['nginx', 'bitcoind', 'electrs']);

/** One listener per line of `ss -H -lntup`: protocol, local address, port, program and pid (when ss names them). */
export function parseSs(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const fields = line.split(/\s+/);
      const local = fields[4];
      const cut = local.lastIndexOf(':');
      const process = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
      return {
        proto: fields[0],
        address: local
          .slice(0, cut)
          .replace(/^\[|\]$/g, '')
          .replace(/%.*$/, ''),
        port: Number(local.slice(cut + 1)),
        program: process ? process[1] : null,
        pid: process ? Number(process[2]) : null,
      };
    });
}

export function isLoopbackAddress(address) {
  return /^127\./.test(address) || address === '::1' || /^::ffff:127\./.test(address);
}

/**
 * The listeners of the site (`userOf(pid)` names a process's user) and the ones among them that are not bound to a
 * loopback address.
 */
export function checkListeners(listeners, userOf) {
  const users = new Set(Object.values(SERVICE_USERS));
  const site = listeners
    .filter((l) => l.pid !== null)
    .map((l) => ({ ...l, user: userOf(l.pid) }))
    .filter((l) => SITE_PROGRAMS.includes(l.program) || users.has(l.user));
  return { site, outside: site.filter((l) => !isLoopbackAddress(l.address)) };
}

/** The user of a process: the real uid of /proc/<pid>/status, named by /etc/passwd. */
export function userOfProcess(pid, read = readFileSync) {
  try {
    const uid = /^Uid:\s+(\d+)/m.exec(read(`/proc/${pid}/status`, 'utf8'))[1];
    const entry = read('/etc/passwd', 'utf8')
      .split('\n')
      .find((line) => line.split(':')[2] === uid);
    return entry ? entry.split(':')[0] : uid;
  } catch {
    return null;
  }
}

/** Runs the check on this machine; answers the report and whether it holds (at least one site listener, none outside). */
export function listenersReport(
  run = () => execFileSync('ss', ['-H', '-lntup'], { encoding: 'utf8' }),
  userOf = userOfProcess,
) {
  const { site, outside } = checkListeners(parseSs(run()), userOf);
  return { ok: site.length > 0 && outside.length === 0, site, outside };
}
