// JSON-RPC to the patched node on the loopback interface, with the per-service login of bitcoin.conf (rpcauth and
// rpcwhitelist). The node's RPC is never reachable through the site.
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, randomBytes } from '@noble/hashes/utils';

export class RpcError extends Error {
  constructor(method, error) {
    super(`${method}: ${error.message}`);
    this.code = error.code;
  }
}

/** Refuses any address other than http://127.0.0.1:<port>/. */
export function loopbackUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) {
    throw new Error(`not a loopback address: ${url}`);
  }
  return parsed.href;
}

export function createRpc({ url, user, password, fetchImpl = fetch, timeoutMs = 30_000 }) {
  const target = loopbackUrl(url);
  const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  return async function call(method, params = []) {
    const response = await fetchImpl(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization },
      body: JSON.stringify({ jsonrpc: '1.0', id: method, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new RpcError(method, { code: response.status, message: `HTTP ${response.status}` });
    }
    if (body.error) throw new RpcError(method, body.error);
    return body.result;
  };
}

/** A new login: the password (for the service's own file) and the `rpcauth` value for bitcoin.conf (hash only). */
export function newRpcLogin(user, random = randomBytes) {
  const password = bytesToHex(random(32));
  const salt = bytesToHex(random(16));
  const hash = bytesToHex(hmac(sha256, new TextEncoder().encode(salt), new TextEncoder().encode(password)));
  return { user, password, rpcauth: `${user}:${salt}$${hash}` };
}
