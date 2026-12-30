// `lerna version` for this repository: the packages of GROUP always carry one version and are released together; every
// other package is versioned on its own, as Lerna does it. publish.yaml and release-by-hand.sh call this script wherever
// they would call `lerna version`. See "Versioning & releases" in CONTRIBUTING.md.
//
// Usage, in the root of a checkout with its node_modules:
//   node scripts/shared-version.mjs beta [--no-push|--no-commit]    # next prerelease (--conventional-prerelease)
//   node scripts/shared-version.mjs stable [--no-push|--no-commit]  # stable versions (--conventional-graduate)
//   node scripts/shared-version.mjs check   # the guard: exit 1 unless manifests, package-lock.json and tags agree
//   node scripts/shared-version.mjs group   # the names of GROUP, one per line
//
// Lerna knows one version for all packages or one per package, no groups. So this script runs Lerna's own version command
// with one step of it extended: after Lerna found the packages to release and before it writes anything,
// - a release of one member of GROUP, or versions of GROUP that differ, releases every member;
// - every member is counted from the highest version of GROUP, and the highest result, that is the largest bump any of
//   them needs, applies to all;
// - that version is raised while a tag of a member (here or on origin) or npm already has it.
// Lerna then writes the versions, ranges, package-lock.json, changelogs, the commit and the tags as always. The guard
// runs before the commit, again before the push, and at the end of every run.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The one definition of the packages that share a version.
const GROUP = ['@dfx.swiss/core', '@dfx.swiss/react', '@dfx.swiss/wallet'];

const MODES = {
  beta: { conventionalPrerelease: true, preid: 'beta' },
  stable: { conventionalGraduate: true },
};
const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
// another registry only for the tests; publish.yaml never sets it
const REGISTRY = process.env.SHARED_VERSION_REGISTRY || 'https://registry.npmjs.org';
const ROOT = process.cwd();
// from the checkout, not from this file: release-by-hand.sh runs a copy outside of it
const require = createRequire(join(ROOT, 'package.json'));

const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const git = (...args) => run('git', args).trim();
const lines = (text) => text.split('\n').filter(Boolean);
const json = (file) => JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function workspaces() {
  return readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => {
      try {
        return [{ dir: `packages/${name}`, manifest: json(`packages/${name}/package.json`) }];
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    });
}

// The guard: one version in the manifests of GROUP, in package-lock.json and in every range on a member, and the tags of
// that version on all members at one commit or on none. `tagged`: all of them must exist, at HEAD.
function check({ tagged = false } = {}) {
  const packages = workspaces();
  const members = GROUP.map((name) => packages.find(({ manifest }) => manifest.name === name));
  const absent = GROUP.filter((_, i) => !members[i]);
  if (absent.length > 0) throw new Error(`no package of this workspace: ${absent.join(', ')}`);

  const versions = members.map(({ manifest }) => `${manifest.name} ${manifest.version}`);
  const { version } = members[0].manifest;
  if (members.some(({ manifest }) => manifest.version !== version)) {
    throw new Error(`these packages must have one version: ${versions.join(', ')}`);
  }

  const problems = [];
  const lock = json('package-lock.json');
  for (const { dir, manifest } of members) {
    const locked = lock.packages?.[dir]?.version;
    if (locked !== version) problems.push(`package-lock.json has ${manifest.name} ${locked}, not ${version}`);
  }
  for (const { dir, manifest } of packages) {
    for (const [file, entry] of [
      [`${dir}/package.json`, manifest],
      [`package-lock.json ${dir}`, lock.packages?.[dir] ?? {}],
    ]) {
      for (const field of FIELDS) {
        for (const name of GROUP) {
          const range = entry[field]?.[name];
          if (range !== undefined && ![version, `^${version}`, `~${version}`].includes(range)) {
            problems.push(`${file} ${field} ${name}: ${range} does not name ${version}`);
          }
        }
      }
    }
  }

  const tags = GROUP.map((name) => `${name}@${version}`);
  const found = new Map(
    lines(git('for-each-ref', '--format=%(refname:strip=2) %(objectname) %(*objectname)', 'refs/tags')).map((line) => {
      const [tag, object, commit] = line.split(' ');
      return [tag, commit || object];
    }),
  );
  const commits = tags.map((tag) => found.get(tag) ?? 'no tag');
  const wanted = tagged ? git('rev-parse', 'HEAD') : commits[0];
  if (commits.some((commit) => commit !== wanted)) {
    problems.push(`the tags disagree: ${tags.map((tag, i) => `${tag} (${commits[i]})`).join(', ')}`);
  }
  if (problems.length > 0) throw new Error(`the shared version ${version} is not consistent:\n${problems.join('\n')}`);
  return version;
}

// Every version of a member that npm has or ever had (an unpublished one stays in `time` and cannot be used again).
async function published(name) {
  const url = `${REGISTRY}/${name.replace('/', '%2f')}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const answer = await fetch(url, {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(10_000),
      });
      if (answer.status === 404) return [];
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      const { versions = {}, time = {} } = await answer.json();
      return [...Object.keys(versions), ...Object.keys(time)];
    } catch (error) {
      if (attempt === 3) throw new Error(`npm did not answer for ${name}, so no version is taken: ${error.message}`);
      await sleep(1000);
    }
  }
}

// Whether a member already has the version, as a tag or on npm. The tags of origin count too: the recount after a stable
// release drops tags of develop in its checkout.
async function takenVersions() {
  const remote = lines(git('ls-remote', '--tags', 'origin')).map((line) => line.split('\trefs/tags/')[1]);
  const tags = new Set([...lines(git('tag', '--list')), ...remote]);
  const onNpm = new Set((await Promise.all(GROUP.map(published))).flat());
  return (version) => onNpm.has(version) || GROUP.some((name) => tags.has(`${name}@${version}`));
}

// A re-run of a workflow run checks out the commit of its push again, not the version commit the run already made of it.
// When origin has that version commit, go on from it: nothing is versioned again, and `lerna publish from-package`
// publishes what is missing.
function resume() {
  const branch = git('symbolic-ref', '--short', 'HEAD');
  git('fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  const head = git('rev-parse', 'HEAD');
  const children = lines(git('rev-list', '--parents', `HEAD..origin/${branch}`))
    .map((line) => line.split(' '))
    .filter(([, ...parents]) => parents.length === 1 && parents[0] === head);
  for (const [commit] of children) {
    if (git('log', '-1', '--format=%s', commit) !== 'Publish') continue;
    // fails, and with it the run, for a commit that changes more than versions: its code is not what this run built
    run(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'version-commit.mjs'), commit]);
    git('merge', '--quiet', '--ff-only', commit);
    console.log(`Going on from the version commit ${commit} of this commit.`);
    return;
  }
}

async function version(mode, flag) {
  const semver = require('semver');
  const { VersionCommand: LernaVersion } = require('lerna/commands/version');
  const highest = (versions) => versions.reduce((a, b) => (semver.gt(b, a) ? b : a));
  const commit = flag !== '--no-commit';
  if (commit) resume();

  const current = workspaces()
    .filter(({ manifest }) => GROUP.includes(manifest.name))
    .map(({ manifest }) => manifest.version);
  const differ = new Set(current).size > 1;

  // Lerna reads the name of the command, and with it its options in lerna.json, from the name of the class.
  class VersionCommand extends LernaVersion {
    shared = false;

    async getVersionsForUpdates() {
      const member = (node) => GROUP.includes(node.package.name);
      this.shared = differ || this.updates.some(member);
      if (!this.shared) return super.getVersionsForUpdates();

      // the members Lerna left out, and what depends on them, in the order of Lerna
      const released = new Set(this.updates.map((node) => node.name));
      const add = (node) => {
        released.add(node.name);
        for (const [source, dependencies] of Object.entries(this.projectGraph.localPackageDependencies)) {
          if (!released.has(source) && dependencies.some(({ target }) => target === node.name)) {
            add(this.projectGraph.nodes[source]);
          }
        }
      };
      this.projectsWithPackage.filter((node) => member(node) && !released.has(node.name)).forEach(add);
      this.updates = this.projectsWithPackage.filter((node) => released.has(node.name));

      const members = this.updates.filter(member);
      const start = highest(members.map((node) => node.package.version));
      for (const node of members) node.package.version = start; // in memory only
      const versions = await super.getVersionsForUpdates();

      let next = highest(members.map((node) => versions.get(node.name)));
      const taken = await takenVersions();
      while (taken(next)) {
        console.log(`${next} is already taken by a tag or on npm.`);
        next = semver.inc(next, semver.prerelease(next) ? 'prerelease' : 'patch');
      }
      for (const node of members) versions.set(node.name, next);
      return versions;
    }

    async updatePackageVersions() {
      await super.updatePackageVersions();
      if (!this.shared) return;
      // Lerna's entry of a package without a commit of its own, for the entry just written only (the first one)
      const names = `${GROUP.slice(0, -1).join(', ')} and ${GROUP.at(-1)}`;
      for (const node of this.updates.filter((n) => GROUP.includes(n.package.name))) {
        const file = join(node.package.location, 'CHANGELOG.md');
        const text = readFileSync(file, 'utf8');
        const end = [...text.matchAll(/^##? \[?\d/gm)][1]?.index ?? text.length;
        const entry = text
          .slice(0, end)
          .replace(
            `**Note:** Version bump only for package ${node.package.name}`,
            `**Note:** No change in this package: ${names} share one version`,
          );
        writeFileSync(file, entry + text.slice(end));
        if (this.commitAndTag) git('add', '--', file);
      }
      check();
    }

    async commitAndTagUpdates() {
      await super.commitAndTagUpdates();
      if (this.shared) check({ tagged: true });
    }
  }

  await new VersionCommand({
    _: ['version'],
    $0: 'lerna',
    cwd: ROOT,
    lernaVersion: require('lerna/package.json').version,
    conventionalCommits: true,
    ...MODES[mode],
    // Lerna ignores it at a stable release, where every prerelease is released anyway
    ...(differ && mode === 'beta' ? { forcePublish: GROUP } : {}),
    yes: true,
    push: flag === undefined,
    gitTagVersion: commit,
  });
  console.log(`${GROUP.join(', ')}: ${check()}`);
}

const [mode, flag, ...rest] = process.argv.slice(2);
try {
  if (mode === 'group' && flag === undefined) console.log(GROUP.join('\n'));
  else if (mode === 'check' && flag === undefined) console.log(`${GROUP.join(', ')}: ${check()}`);
  else if (Object.hasOwn(MODES, mode ?? '') && [undefined, '--no-push', '--no-commit'].includes(flag) && !rest.length) {
    await version(mode, flag);
  } else throw new Error('usage: shared-version.mjs beta|stable [--no-push|--no-commit], or check, or group');
} catch (error) {
  console.log(`::error::shared version: ${String(error.message).replaceAll('\n', '%0A')}`);
  process.exit(1);
}
