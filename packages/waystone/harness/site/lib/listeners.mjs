// Loopback-only proof of the site: every TCP/UDP listener on the machine (IPv4 and IPv6) of the site's binaries (nginx,
// bitcoind, electrs, node: whoever runs them, root and www-data included, so also a distro nginx service or another
// Node.js server) or of the site's service users must be bound to a loopback address. Every other non-loopback listener
// of the machine (sshd, the platform's guest agent, ...) is reported as information and does not fail the check.
// `site.mjs listeners` runs it on `ss -H -lntup` for `status` and `smoke`.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { SERVICE_USERS } from './network.mjs';

/** The binaries of the site's packages: a listener of one of them counts, whichever user runs it. */
export const SITE_PROGRAMS = Object.freeze(['nginx', 'bitcoind', 'electrs', 'node']);

/** Whether `program` (the process name ss shows; Node.js shows thread names such as node-MainThread) is a site binary. */
export function isSiteProgram(program) {
  return SITE_PROGRAMS.some((name) => program === name || program?.startsWith(`${name}-`));
}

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
 * The listeners of the site (its binaries, whoever runs them, and its service users; `userOf(pid)` names a process's
 * user), the ones among them not bound to a loopback address (`outside`: the check fails), and every other non-loopback
 * listener of the machine (`others`: information only).
 */
export function checkListeners(listeners, userOf) {
  const users = new Set(Object.values(SERVICE_USERS));
  const named = listeners.map((l) => ({ ...l, user: l.pid === null ? null : userOf(l.pid) }));
  const ofSite = (l) => isSiteProgram(l.program) || users.has(l.user);
  const site = named.filter(ofSite);
  return {
    site,
    outside: site.filter((l) => !isLoopbackAddress(l.address)),
    others: named.filter((l) => !ofSite(l) && !isLoopbackAddress(l.address)),
  };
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
  const { site, outside, others } = checkListeners(parseSs(run()), userOf);
  return { ok: site.length > 0 && outside.length === 0, site, outside, others };
}
