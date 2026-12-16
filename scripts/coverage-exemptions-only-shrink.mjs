// Coverage gate (CONTRIBUTING.md): the exemption lists `packages/<name>/coverage-exemptions.js` may only shrink.
// Run by PR CI with the base branch of the pull request:
//
//   node scripts/coverage-exemptions-only-shrink.mjs origin/develop
//
// Compares every list in the working tree with the same list at the merge base of HEAD and the given base ref and
// fails on any entry that the merge base does not list, also in a package whose list is new. Removing entries is
// always allowed. The list at the merge base is evaluated in an empty context: it is a plain `module.exports = [...]`.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const base = process.argv[2];
if (!base) {
  console.error('usage: node scripts/coverage-exemptions-only-shrink.mjs <base-ref>');
  process.exit(2);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const mergeBase = git('merge-base', base, 'HEAD').trim();

/** The entries of a `coverage-exemptions.js` source. */
function entries(source) {
  const module = { exports: [] };
  runInNewContext(source, { module, exports: module.exports });
  if (!Array.isArray(module.exports)) throw new Error('coverage-exemptions.js must export an array');
  return module.exports;
}

/** The list at the merge base, or none when the file does not exist there. */
function baseEntries(file) {
  const listed = git('ls-tree', '--name-only', mergeBase, '--', file).trim();
  return listed ? entries(git('show', `${mergeBase}:${file}`)) : [];
}

const added = [];
for (const name of readdirSync(join(root, 'packages')).sort()) {
  const file = `packages/${name}/coverage-exemptions.js`;
  if (!existsSync(join(root, file))) continue;
  const before = new Set(baseEntries(file));
  for (const entry of entries(readFileSync(join(root, file), 'utf8'))) {
    if (!before.has(entry)) added.push(`${file}: ${entry}`);
  }
}

if (added.length) {
  console.error(
    `Coverage exemptions may only shrink (CONTRIBUTING.md, "Coverage gate"); these entries are new since ${mergeBase}:`,
  );
  for (const entry of added) console.error(`  ${entry}`);
  console.error('Cover the file fully instead of listing it.');
  process.exit(1);
}
console.log(`Coverage exemptions: no entry added since ${mergeBase}.`);
