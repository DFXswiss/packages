// Small HTTP helpers of the site's services: JSON answers, a bounded request body, the client address nginx forwards.
import { isIP } from 'node:net';

export class HttpError extends Error {
  constructor(status, error, extra = {}) {
    super(error);
    this.status = status;
    this.body = { error, ...extra };
  }
}

export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(text);
}

/** The body as text, at most `limit` bytes (413 above it, also when Content-Length announces more). */
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > limit) {
      reject(new HttpError(413, 'request-too-large', { maxBytes: limit }));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'request-too-large', { maxBytes: limit }));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/**
 * The client's address: the X-Real-IP that nginx sets (it overwrites what a client sends) when the request comes over
 * the loopback interface, else the socket's address. The services listen only on 127.0.0.1.
 */
export function clientIp(req) {
  const socket = req.socket.remoteAddress;
  const forwarded = req.headers['x-real-ip'];
  if (typeof forwarded === 'string' && isIP(forwarded) && isLoopback(socket)) return forwarded;
  return socket;
}

export function isLoopback(address) {
  return address === '::1' || /^(::ffff:)?127\./.test(address ?? '');
}

/** Listens on 127.0.0.1 only. */
export function listenLoopback(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}
