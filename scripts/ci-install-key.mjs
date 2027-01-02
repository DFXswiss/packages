// Prints the key under which PR CI (.github/workflows/pr.yaml) keeps the npm downloads of an install: a digest of the
// address and the checksum of every package that package-lock.json downloads, and of the platform, which decides the
// optional packages among them.
//
// The packages of this workspace are linked, not downloaded, so their versions are not part of it: every beta release
// changes them in package-lock.json, and the key of the whole file would find no download of an earlier run after it.
//
// npm compares each download it takes from its cache with the checksum in package-lock.json. That makes the cache safe
// to share, so a download without a sha512 checksum is an error here.
//
// Usage: node scripts/ci-install-key.mjs [package-lock.json]
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const lock = JSON.parse(readFileSync(process.argv[2] ?? 'package-lock.json', 'utf8'));
if (!lock.packages) throw new Error('package-lock.json has no "packages": lockfileVersion 2 or 3 is needed');

// Without a download of their own: the root, a link, what it points to (a package of this workspace or a folder inside
// another package) and a bundled package.
const entries = Object.entries(lock.packages);
const linked = new Set(entries.filter(([, entry]) => entry.link).map(([, entry]) => entry.resolved));
const downloads = new Set();
for (const [path, entry] of entries) {
  if (path === '' || entry.link || linked.has(path) || entry.inBundle) continue;
  if (!entry.resolved || !entry.integrity?.startsWith('sha512-')) {
    throw new Error(`package-lock.json has no address or no sha512 checksum for ${path}`);
  }
  downloads.add(`${entry.resolved} ${entry.integrity}`);
}
const input = [process.platform, process.arch, ...[...downloads].sort()];
console.log(createHash('sha256').update(input.join('\n')).digest('hex').slice(0, 32));
