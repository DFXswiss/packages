// EXPERIMENTAL Waystone live harness: serves the app's production build on 127.0.0.1 the way the app's e2e frontend
// image does (e2e-stack/images/frontend/nginx.conf): /wallet and below from wallet.html, an existing file as it is,
// every other path from index.html.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

/** The file below `root` a request path maps to, or undefined for a path that leaves `root`. */
export function fileFor(root, urlPath) {
  let path;
  try {
    path = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return undefined;
  }
  const file = normalize(join(root, path));
  if (file !== root && !file.startsWith(root.endsWith(sep) ? root : root + sep)) return undefined;
  return file;
}

/** The fallback document of a path that names no file. */
export function fallbackFor(urlPath) {
  return /^\/wallet(\/|$|\?)/.test(urlPath) ? 'wallet.html' : 'index.html';
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export function createStaticServer(root) {
  return createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    const file = fileFor(root, req.url);
    if (file === undefined) {
      res.writeHead(400).end();
      return;
    }
    const target = (await isFile(file)) ? file : join(root, fallbackFor(req.url));
    try {
      const body = await readFile(target);
      res.writeHead(200, {
        'content-type': TYPES[extname(target)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404).end();
    }
  });
}

/** CLI: `node static-server.mjs <root> <port>`, bound to 127.0.0.1 only. */
export function main(argv) {
  const [root, port] = argv;
  if (!root || !/^\d+$/.test(port ?? '')) throw new Error('usage: static-server.mjs <root> <port>');
  const server = createStaticServer(normalize(root));
  return new Promise((resolve) => server.listen(Number(port), '127.0.0.1', () => resolve(server)));
}

// The entry point; the tests run it as a process (test/static-server.test.mjs), c8 measures that process too. SIGTERM
// (run-live.sh stop_bg) closes the server and ends the process normally, so that its coverage is written.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((server) => {
    process.once('SIGTERM', () => {
      server.closeAllConnections();
      server.close(() => process.exit(0));
    });
    console.log(`app on http://127.0.0.1:${server.address().port}/`);
  });
}
