// Whether a commit is a pure version commit of publish.yaml: it differs from its one parent in nothing but the versions
// of the workspace packages, the ranges between them and changelogs, and its manifests and package-lock.json agree.
// For such a commit the PR CI run of the parent tested everything the commit holds, except that agreement, which this
// script checks itself with the rules of packages/wallet/src/__tests__/workspace-manifests.test.ts. develop-head-ci.yml
// gives the commit the result of its parent only when this script passes.
//
// Usage: node scripts/version-commit.mjs <commit>   (in a checkout that holds the commit and its parent)
// Exit 0: a pure version commit; anything else: not one (with the reasons), or the script broke. The caller then asks for
// a whole PR CI run on the commit instead.
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const SHIPPED = ['dependencies', 'peerDependencies', 'optionalDependencies'];
const MANIFEST = /^packages\/[^/]+\/package\.json$/;
const CHANGELOG = /^(packages\/[^/]+\/)?CHANGELOG\.md$/;

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const json = (commit, file) => JSON.parse(git('show', `${commit}:${file}`));

const commit = git('rev-parse', '--verify', `${process.argv[2]}^{commit}`).trim();
const parents = git('rev-list', '--parents', '-n', '1', commit).trim().split(' ').slice(1);
if (parents.length !== 1) {
  console.log(`${commit} has ${parents.length} parents, not one.`);
  process.exit(1);
}
const [parent] = parents;
const problems = [];

// <old mode> <new mode> <old blob> <new blob> <status>\t<path>
const changes = git('diff-tree', '-r', '--no-renames', '--raw', '-z', parent, commit).split('\0');
for (let i = 0; i + 1 < changes.length; i += 2) {
  const [before, after, , , status] = changes[i].slice(1).split(' ');
  const file = changes[i + 1];
  const plain = after === '100644' && (status === 'A' || before === after);
  const known =
    (status === 'M' && (file === 'package-lock.json' || MANIFEST.test(file))) ||
    ((status === 'M' || status === 'A') && CHANGELOG.test(file));
  if (!plain || !known) problems.push(`${file} (${status}) is no file of a version commit`);
}

const files = git('ls-tree', '-r', '-z', '--name-only', commit, 'packages/')
  .split('\0')
  .filter((file) => MANIFEST.test(file));
const workspaces = files.map((file) => ({
  file,
  dir: file.slice(0, -'/package.json'.length),
  now: json(commit, file),
}));
const versions = new Map(workspaces.map(({ now }) => [now.name, now.version]));

// A copy without the version and with every range on a workspace package blanked: what a version commit may not change.
function fixed(entry, fields = FIELDS) {
  const out = { ...entry, version: undefined };
  for (const field of fields) {
    if (!out[field]) continue;
    out[field] = Object.fromEntries(
      Object.entries(out[field]).map(([name, range]) => [name, versions.has(name) ? 'workspace' : range]),
    );
  }
  return out;
}

// package-lock.json: only the workspace packages may differ, in `packages` and in the older `dependencies` section.
function fixedLock(lock) {
  const out = { ...lock, packages: { ...lock.packages }, dependencies: { ...lock.dependencies } };
  for (const { dir, now } of workspaces) {
    if (out.packages[dir]) out.packages[dir] = fixed(out.packages[dir]);
    const old = out.dependencies[now.name];
    // its version is the path file:packages/<dir>, which stays
    if (old) out.dependencies[now.name] = { ...fixed(old, ['requires']), version: old.version };
  }
  return out;
}

const lock = json(commit, 'package-lock.json');
if (problems.length === 0) {
  for (const { file, now } of workspaces) {
    if (!isDeepStrictEqual(fixed(json(parent, file)), fixed(now))) {
      problems.push(`${file} changes more than versions`);
    }
  }
  if (!isDeepStrictEqual(fixedLock(json(parent, 'package-lock.json')), fixedLock(lock))) {
    problems.push('package-lock.json changes more than versions');
  }
}

const internal = (entry) =>
  FIELDS.flatMap((field) =>
    Object.entries(entry[field] ?? {})
      .filter(([name]) => versions.has(name))
      .map(([name, range]) => `${field} ${name} ${range}`),
  ).sort();
const prerelease = (version) => version.includes('-');
for (const { file, dir, now } of workspaces) {
  for (const field of FIELDS) {
    for (const [name, range] of Object.entries(now[field] ?? {})) {
      const version = versions.get(name);
      if (version === undefined) continue;
      if (![version, `^${version}`, `~${version}`].includes(range)) {
        problems.push(`${file} ${field} ${name}: ${range} does not name the current version ${version}`);
      }
      if (SHIPPED.includes(field) && !prerelease(now.version) && prerelease(version)) {
        problems.push(`${file}: release ${now.version} ${field} on prerelease ${name}@${version}`);
      }
    }
  }
  const locked = lock.packages?.[dir];
  if (!locked) problems.push(`package-lock.json has no entry for ${dir}`);
  else if (
    locked.name !== now.name ||
    locked.version !== now.version ||
    !isDeepStrictEqual(internal(locked), internal(now))
  ) {
    problems.push(`package-lock.json does not match ${file}`);
  }
  // the older `dependencies` section names the ranges of every field in one list
  for (const [name, range] of Object.entries(lock.dependencies?.[now.name]?.requires ?? {})) {
    if (versions.has(name) && !FIELDS.some((field) => now[field]?.[name] === range)) {
      problems.push(`package-lock.json requires ${name} ${range} for ${now.name}, which ${file} does not name`);
    }
  }
}

if (problems.length > 0) {
  console.log(`${commit} is no pure version commit of ${parent}:\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`${commit} changes only versions and changelogs of ${parent}, and its manifests agree.`);
