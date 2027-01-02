#!/usr/bin/env node
// Renews the files this package copies from waystoneinfo/waystone.info, the repository that defines the Waystone
// standard (https://waystone.info/standard/). Nothing is written by hand: every copy is the file of one commit, byte for
// byte, and src/__tests__/fixtures/waystone.info/manifest.json names that commit and the SHA-256 of each file.
//
//   node scripts/waystone-info.mjs CHECKOUT [COMMIT]   copy the files of COMMIT (default: HEAD) and write the manifest
//   node scripts/waystone-info.mjs CHECKOUT --check    fail unless the copies are the files of the manifest's commit
//
// CHECKOUT is a Git checkout of waystoneinfo/waystone.info. The files are read from the commit, never from the working
// tree. The script needs no network; neither do the tests, which compare the package with the copies.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FIXTURES = new URL('../src/__tests__/fixtures/', import.meta.url);
const MANIFEST = new URL('waystone.info/manifest.json', FIXTURES);
/** The file in waystone.info, and its copy below src/__tests__/fixtures. */
const FILES = [
  ['harness/sources.json', 'waystone.info/sources.json'],
  ['harness/fixtures/wayscript-cases.json', 'waystone.info/wayscript-cases.json'],
  ['harness/regtest-node/reference/drafts/test-vectors.csv', 'secp521r1/test-vectors.csv'],
  ['harness/regtest-node/reference/drafts/point-test-vectors.csv', 'secp521r1/point-test-vectors.csv'],
];

const [checkout, option = 'HEAD', ...rest] = process.argv.slice(2);
const check = option === '--check';
if (!checkout || rest.length > 0 || (!check && option.startsWith('-'))) {
  console.error('usage: node scripts/waystone-info.mjs CHECKOUT [COMMIT | --check]');
  process.exit(2);
}

const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { maxBuffer: 64 * 1024 * 1024 });
const revision = check ? JSON.parse(readFileSync(MANIFEST, 'utf8')).commit : option;
const commit = git('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).toString().trim();

const contents = FILES.map(([source, copy]) => ({ source, copy, bytes: git('show', `${commit}:${source}`) }));
const manifest = {
  repository: 'waystoneinfo/waystone.info',
  commit,
  files: contents.map(({ source, copy, bytes }) => ({
    source,
    copy,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  })),
};
const written = [
  ...contents.map(({ copy, bytes }) => [new URL(copy, FIXTURES), bytes]),
  [MANIFEST, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)],
];

if (check) {
  const different = written.filter(([file, bytes]) => !readFileSync(file).equals(bytes));
  for (const [file] of different) console.error(`${fileURLToPath(file)} is not the file of ${commit}`);
  if (different.length > 0) process.exit(1);
} else {
  for (const [file, bytes] of written) writeFileSync(file, bytes);
}
console.log(`${FILES.length} files of waystoneinfo/waystone.info at ${commit}`);
