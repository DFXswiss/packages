// EXPERIMENTAL Waystone live harness: the stand-in of the DFX API behind front-api (BACKEND_URL). It reuses front-api's
// own local backend (scripts/local-backend.js of the front-api checkout, its fixtures of /v1/asset, /v1/fiat, ...) and
// adds what a browser needs and that local backend lacks: CORS. The app on http://localhost:3001 sends its DFX API
// calls with an Authorization header, so the browser asks first (preflight); without Access-Control-Allow-Headers the
// browser blocks every call and the app never leaves its loading screen. Loopback only.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const ALLOWED_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';

/** The CORS headers of an answer to `req`: its origin (or *), and on a preflight the methods and headers it asks for. */
export function corsHeaders(req) {
  const headers = {
    'access-control-allow-origin': req.headers.origin ?? '*',
    vary: 'Origin',
  };
  if (req.method === 'OPTIONS') {
    headers['access-control-allow-methods'] = ALLOWED_METHODS;
    headers['access-control-allow-headers'] =
      req.headers['access-control-request-headers'] ?? 'authorization, content-type';
    headers['access-control-max-age'] = '600';
  }
  return headers;
}

/** A server that answers preflights itself and hands every other request to `handler` with the CORS headers set. */
export function createCorsStub(handler) {
  return createServer((req, res) => {
    const headers = corsHeaders(req);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers).end();
      return;
    }
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    // The local backend sets `access-control-allow-origin: *` in its own writeHead; the origin of the request wins.
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (status, ...rest) => {
      const last = rest.at(-1);
      if (last && typeof last === 'object')
        last['access-control-allow-origin'] = headers['access-control-allow-origin'];
      return writeHead(status, ...rest);
    };
    handler(req, res);
  });
}

/** The request handler of front-api's local backend (scripts/local-backend.js). */
export function localBackendHandler(file, load = createRequire(import.meta.url)) {
  const server = load(file).createLocalBackend();
  return server.listeners('request')[0];
}

/** CLI: `node dfx-api-stub.mjs <front-api>/scripts/local-backend.js <port>`, bound to 127.0.0.1. */
export function main(argv) {
  const [file, port] = argv;
  if (!file || !/^\d+$/.test(port ?? '')) throw new Error('usage: dfx-api-stub.mjs <local-backend.js> <port>');
  const server = createCorsStub(localBackendHandler(file));
  return new Promise((resolve) => server.listen(Number(port), '127.0.0.1', () => resolve(server)));
}

// The entry point; the tests run it as a process (test/dfx-api-stub.test.mjs), c8 measures that process too. SIGTERM
// closes the server and ends the process normally, so that its coverage is written.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((server) => {
    process.once('SIGTERM', () => {
      server.closeAllConnections();
      server.close(() => process.exit(0));
    });
    console.log(`DFX API stand-in on http://127.0.0.1:${server.address().port}/`);
  });
}
