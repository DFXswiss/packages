// The faucet's abuse limits: sliding one-hour windows per client IP, per address and over all claims. Only paid
// claims count. The state lives in memory: a restart of the faucet starts the windows again (documented in README.md).

/**
 * `check(ip, address)` answers `{ ok: true }` or `{ ok: false, reason, retryAfter }` (seconds until the oldest claim of
 * the exhausted window leaves it); `record(ip, address)` counts a paid claim.
 */
export function createLimiter({ perIp, perAddress, global, windowMs = 3_600_000, now = Date.now }) {
  const byIp = new Map();
  const byAddress = new Map();
  const all = [];

  const prune = (list, since) => {
    while (list.length > 0 && list[0] <= since) list.shift();
  };
  const pruneMap = (map, since) => {
    for (const [key, list] of map) {
      prune(list, since);
      if (list.length === 0) map.delete(key);
    }
  };
  const exhausted = (list, limit, reason, at) =>
    list.length >= limit
      ? { ok: false, reason, retryAfter: Math.max(1, Math.ceil((list[list.length - limit] + windowMs - at) / 1000)) }
      : undefined;

  return {
    check(ip, address) {
      const at = now();
      const since = at - windowMs;
      prune(all, since);
      pruneMap(byIp, since);
      pruneMap(byAddress, since);
      return (
        exhausted(all, global, 'global', at) ??
        exhausted(byIp.get(ip) ?? [], perIp, 'ip', at) ??
        exhausted(byAddress.get(address) ?? [], perAddress, 'address', at) ?? { ok: true }
      );
    },
    record(ip, address) {
      const at = now();
      all.push(at);
      for (const [map, key] of [
        [byIp, ip],
        [byAddress, address],
      ]) {
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(at);
      }
    },
    size: () => ({ ips: byIp.size, addresses: byAddress.size, global: all.length }),
  };
}
