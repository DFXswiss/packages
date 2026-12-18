'use strict';
// EXPERIMENTAL Waystone live harness: a preload (`node -r loopback-only.cjs ...`) that binds every TCP listener of the
// process to 127.0.0.1. wallet-api listens on all interfaces by default (`app.listen(port)`); the harness runs its
// branch unchanged and keeps it on loopback with this preload instead. A Unix socket or a handle passes unchanged.
const net = require('node:net');

const LOOPBACK = '127.0.0.1';
const LOOPBACK_HOSTS = new Set([LOOPBACK, 'localhost', '::1']);

function isPortArgument(value) {
  return typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value));
}

/**
 * The arguments of `server.listen(...)` with the host forced to 127.0.0.1 where the call binds a TCP port, and
 * whether a host other than a loopback one was replaced.
 */
function loopbackArgs(args) {
  const [first, ...rest] = args;
  if (first !== null && typeof first === 'object') {
    if (first.path !== undefined || first.port === undefined) return { args, replaced: undefined };
    const replaced = first.host === undefined || LOOPBACK_HOSTS.has(first.host) ? undefined : first.host;
    return { args: [{ ...first, host: first.host && !replaced ? first.host : LOOPBACK }, ...rest], replaced };
  }
  if (!isPortArgument(first)) return { args, replaced: undefined };
  if (typeof rest[0] === 'string') {
    const replaced = LOOPBACK_HOSTS.has(rest[0]) ? undefined : rest[0];
    return { args: [first, replaced ? LOOPBACK : rest[0], ...rest.slice(1)], replaced };
  }
  return { args: [first, LOOPBACK, ...rest], replaced: undefined };
}

/** Patches net.Server.prototype.listen once; returns the original. */
function install(log = (line) => process.stderr.write(`${line}\n`)) {
  const original = net.Server.prototype.listen;
  if (original.loopbackOnly) return original;
  const patched = function listen(...args) {
    const result = loopbackArgs(args);
    if (result.replaced !== undefined) log(`loopback-only: listen on ${result.replaced} replaced by ${LOOPBACK}`);
    return original.apply(this, result.args);
  };
  patched.loopbackOnly = true;
  net.Server.prototype.listen = patched;
  return original;
}

module.exports = { LOOPBACK, loopbackArgs, install };

// Installed on load (`node -r`); the unit tests load it with WAYSTONE_LOOPBACK_ONLY_TEST=1 and install it themselves.
if (process.env.WAYSTONE_LOOPBACK_ONLY_TEST !== '1') install();
