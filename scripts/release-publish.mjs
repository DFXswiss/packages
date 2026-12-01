// Publishes the tarballs of release-out/ to npm through the registry's web 2FA flow, without a terminal.
// Used by scripts/release-by-hand.sh after `npm login --auth-type=web`; see CONTRIBUTING.md.
//
// For each tarball, in dependency order (core first):
//   1. publish without a one-time token; when npm still remembers a recent confirmation, this succeeds;
//   2. on 401 (EOTP) print the confirmation page (authUrl) for the npm owner and poll doneUrl with the
//      login token until it returns a one-time token, then publish again with it;
//   3. wait until the registry lists the new version before the next package is published, so that no
//      package goes out under latest while the version it depends on is not yet visible.
// Tokens are never printed.
import { readFileSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const npmRoot = execSync('npm root -g').toString().trim();
const npmVersion = execSync('npm -v').toString().trim();
const { publish } = require(`${npmRoot}/npm/node_modules/libnpmpublish`);

const OUT = process.env.OUT ?? join(process.cwd(), 'release-out');
const TAG = readFileSync(join(OUT, 'dist-tag'), 'utf8').trim();
const REGISTRY = 'https://registry.npmjs.org/';
const CONFIRM_WAIT_MS = 25 * 60 * 1000; // the registry itself ends a confirmation after about five minutes
const VISIBLE_WAIT_MS = 15 * 60 * 1000; // a new version took up to six minutes to show
const ORDER = ['core', 'bip322-multisig', 'react-components', 'react', 'wallet'];

const npmrc = readFileSync(join(homedir(), '.npmrc'), 'utf8');
const token = (npmrc.match(/^\/\/registry\.npmjs\.org\/:_authToken=(.+)$/m) || [])[1]?.trim();
if (!token) throw new Error('not logged in: run npm login --auth-type=web first');

const log = (m) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function manifestOf(data) {
  const tar = gunzipSync(data);
  for (let off = 0; off + 512 <= tar.length;) {
    const name = tar
      .subarray(off, off + 100)
      .toString()
      .replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(
      tar
        .subarray(off + 124, off + 136)
        .toString()
        .replace(/\0.*$/s, '')
        .trim() || '0',
      8,
    );
    if (name === 'package/package.json') return JSON.parse(tar.subarray(off + 512, off + 512 + size).toString());
    off += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error('package/package.json not found in tarball');
}

async function visible(name, version) {
  const url = `${REGISTRY}${name.replace('/', '%2f')}?t=${Date.now()}`;
  const r = await fetch(url, { headers: { accept: 'application/json', 'cache-control': 'no-cache' } });
  if (!r.ok) return false;
  return Boolean((await r.json()).versions?.[version]);
}

async function waitForOtp(doneUrl) {
  const end = Date.now() + CONFIRM_WAIT_MS;
  while (Date.now() < end) {
    const r = await fetch(doneUrl, { headers: { authorization: `Bearer ${token}` } });
    if (r.status === 200) {
      const j = await r.json();
      if (j.token) return j.token;
    } else if (r.status !== 202) {
      throw new Error(`confirmation not given in time (doneUrl answered ${r.status}); run publish again`);
    }
    await sleep(Math.max(1000, Number(r.headers.get('retry-after') || 2) * 1000));
  }
  throw new Error('confirmation not given in time; run publish again');
}

const opts = {
  registry: REGISTRY,
  '//registry.npmjs.org/:_authToken': token,
  access: 'public',
  defaultTag: TAG,
  provenance: false,
  // the registry answers with authUrl/doneUrl only to requests that look like the npm CLI's publish
  authType: 'web',
  npmCommand: 'publish',
  userAgent: `npm/${npmVersion} node/${process.version} ${process.platform} ${process.arch} workspaces/false`,
};

const files = readdirSync(OUT).filter((f) => f.endsWith('.tgz'));
const rank = (f) =>
  ORDER.findIndex((n) => f.startsWith(`dfx.swiss-${n}-`) && /^\d/.test(f.slice(`dfx.swiss-${n}-`.length)));
files.sort((a, b) => rank(a) - rank(b));

for (const f of files) {
  const data = readFileSync(join(OUT, f));
  const manifest = manifestOf(data);
  const id = `${manifest.name}@${manifest.version}`;
  if (TAG === 'latest' && manifest.version.includes('-')) throw new Error(`prerelease ${id} under latest`);
  if (await visible(manifest.name, manifest.version)) {
    log(`already on npm: ${id}`);
    continue;
  }
  let otp;
  for (let attempt = 1; ; attempt++) {
    try {
      log(`publishing ${id} with dist-tag ${TAG}${otp ? ' (one-time token)' : ''}`);
      await publish(manifest, data, otp ? { ...opts, otp } : opts);
      log(`accepted by the registry: ${id}`);
      break;
    } catch (e) {
      const body =
        typeof e.body === 'string'
          ? (() => {
              try {
                return JSON.parse(e.body);
              } catch {
                return e.body;
              }
            })()
          : e.body;
      if (e.code === 'EOTP' && body?.authUrl && body?.doneUrl && attempt <= 2) {
        log(`CONFIRM ${id}: ${body.authUrl}`);
        otp = await waitForOtp(body.doneUrl);
        continue;
      }
      throw new Error(`${id}: ${e.code ?? ''} ${e.statusCode ?? ''} ${String(e.message).split('\n')[0]}`);
    }
  }
  const end = Date.now() + VISIBLE_WAIT_MS;
  while (!(await visible(manifest.name, manifest.version))) {
    if (Date.now() > end) throw new Error(`${id} accepted but not visible after 15 minutes; stop and check npm`);
    await sleep(10_000);
  }
  log(`visible on the registry: ${id}`);
}
log('all packages published');
