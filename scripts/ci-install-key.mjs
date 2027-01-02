// Prints the key under which PR CI (.github/workflows/pr.yaml) keeps the installed packages (node_modules): a digest of
// what `npm ci` installs from: Node.js, the platform and package-lock.json.
//
// Left out are the versions of the packages of this workspace and the ranges on them: every beta release changes them in
// package-lock.json, while node_modules only links these packages. With them in the key, no run after a release would
// find the packages of an earlier run. Every other change of package-lock.json gives a new key.
//
// Usage: node scripts/ci-install-key.mjs [package-lock.json]
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const lock = JSON.parse(readFileSync(process.argv[2] ?? 'package-lock.json', 'utf8'));
if (!lock.packages) throw new Error('package-lock.json has no "packages": lockfileVersion 2 or 3 is needed');

// The workspace packages: the entries outside node_modules, but the root.
const workspaces = Object.entries(lock.packages).filter(([path]) => path !== '' && !path.includes('node_modules'));
const names = new Set(workspaces.map(([, entry]) => entry.name));
const RANGES = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
for (const [, entry] of workspaces) {
  delete entry.version;
  for (const field of RANGES) {
    for (const name of Object.keys(entry[field] ?? {})) if (names.has(name)) entry[field][name] = '*';
  }
}
// ImageOS: the image of a GitHub-hosted runner, for example ubuntu24; compiled add-ons belong to its system libraries.
// Of the lock file only `packages`, from which npm installs: the tree `dependencies` beside it in lockfileVersion 2 says
// the same for npm 6 and repeats the ranges on workspace packages.
const installed = JSON.stringify(lock.packages);
const input = [process.version, process.platform, process.arch, process.env.ImageOS ?? '', installed];
console.log(createHash('sha256').update(input.join('\n')).digest('hex').slice(0, 32));
