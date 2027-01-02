// `lerna version` for this repository: the packages of GROUP always carry one version and are released together; every
// other package is versioned on its own, as Lerna does it. publish.yaml and release-by-hand.sh call this script wherever
// they would call `lerna version`. See "Versioning & releases" in CONTRIBUTING.md.
//
// Usage, in the root of a checkout with its node_modules:
//   node scripts/shared-version.mjs beta [--no-push|--no-commit]    # next prerelease (--conventional-prerelease)
//   node scripts/shared-version.mjs stable [--no-push|--no-commit]  # stable versions (--conventional-graduate)
//   node scripts/shared-version.mjs publish-beta   # npm publish under beta, unless the branch moved on; exit 1 when npm
//                                                  # lacks a stable version, which only the stable release may publish
//   node scripts/shared-version.mjs check   # the guard: exit 1 unless manifests, package-lock.json and tags agree
//   node scripts/shared-version.mjs group   # the names of GROUP, one per line
//
// Lerna knows one version for all packages or one per package, no groups. So this script runs Lerna's own version command
// with one step of it extended: after Lerna found the packages to release and before it writes anything,
// - a release of one member of GROUP, or versions of GROUP that differ, releases every member;
// - every member is counted from the highest version of GROUP, and the highest result, that is the largest bump any of
//   them needs, applies to all;
// - that version is raised while a tag of a member (here or on origin) or npm already has it.
// A beta release also gives Lerna the commit to look for changes since (lastReleased).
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

// The versions of a package on npm: `offered` now, which is what `lerna publish from-package` looks at, and `used`, also
// the unpublished ones, which stay in `time` and cannot be used again. A package npm does not know (404) is a failure,
// or with `unknownIsEmpty` one without versions.
async function published(name, { unknownIsEmpty = false } = {}) {
  const url = `https://registry.npmjs.org/${name.replace('/', '%2f')}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const answer = await fetch(url, {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(10_000),
      });
      if (unknownIsEmpty && answer.status === 404) return { offered: [], used: [] };
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      const { versions = {}, time = {} } = await answer.json();
      const offered = Object.keys(versions);
      return { offered, used: [...offered, ...Object.keys(time)] };
    } catch (error) {
      if (attempt === 3) throw new Error(`npm did not answer for ${name}, so nothing is released: ${error.message}`);
      await sleep(1000);
    }
  }
}

// Whether a member already has the version, as a tag or on npm. The tags of origin count too: the recount after a stable
// release drops tags of develop in its checkout.
async function takenVersions() {
  const remote = lines(git('ls-remote', '--tags', 'origin')).map((line) => line.split('\trefs/tags/')[1]);
  const tags = new Set([...lines(git('tag', '--list')), ...remote]);
  const onNpm = new Set((await Promise.all(GROUP.map((name) => published(name)))).flatMap(({ used }) => used));
  return (version) => onNpm.has(version) || GROUP.some((name) => tags.has(`${name}@${version}`));
}

// A re-run of a workflow run checks out the commit of its push again, not the version commit the run already made of it.
// When that version commit is the head of the branch on origin, go on from it: nothing is versioned again, and `lerna
// publish from-package` publishes what is missing. A branch that moved on is left alone: Lerna then versions
// nothing in CI, and publishBeta publishes nothing.
function resume() {
  const branch = git('symbolic-ref', '--short', 'HEAD');
  // without the tags: the recount after a stable release counts without the beta tags that publish.yaml just dropped
  git('fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  const [tip, ...parents] = git('rev-list', '--parents', '-n', '1', `origin/${branch}`).split(' ');
  if (parents.length !== 1 || parents[0] !== git('rev-parse', 'HEAD')) return;
  if (git('log', '-1', '--format=%s', tip) !== 'Publish') return;
  // fails, and with it the run, for a commit that changes more than versions: its code is not what this run built
  try {
    run(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'version-commit.mjs'), tip]);
  } catch (error) {
    throw new Error(`${error.message}\n${error.stdout ?? ''}`.trim());
  }
  git('merge', '--quiet', '--ff-only', tip);
  console.log(`Going on from the version commit ${tip} of this commit.`);
}

// The commit a beta release looks for changes since: the newest of the branch with exactly the files of a tagged commit.
// Mostly that is the tagged commit itself, which Lerna finds too. When the sync of a stable release left develop with
// exactly its files, it is the sync commit: the stable tags are on the second parent of that merge, and Lerna, which
// follows first parents only, would count from the beta before them and release every package again. Without such a
// commit (undefined) Lerna decides.
function lastReleased() {
  const { valid } = require('semver');
  // annotated tags only, as Lerna, and only those named <name>@<version>: another one marks no release, and the changes
  // before it would be left out
  const released = new Set(
    lines(git('for-each-ref', '--format=%(refname:strip=2) %(*tree)', 'refs/tags'))
      .map((line) => line.split(' '))
      .filter(([tag, tree]) => tree && /^.+@/.test(tag) && valid(tag.slice(tag.lastIndexOf('@') + 1)))
      .map(([, tree]) => tree),
  );
  const commits = lines(git('log', '--first-parent', '--format=%H %T')).map((line) => line.split(' '));
  return commits.find(([, tree]) => released.has(tree))?.[0];
}

async function version(mode, flag) {
  const semver = require('semver');
  const { VersionCommand: LernaVersion } = require('lerna/commands/version');
  const highest = (versions) => versions.reduce((a, b) => (semver.gt(b, a) ? b : a));
  const commit = flag !== '--no-commit';
  if (commit) resume();

  const current = workspaces()
    .filter(({ manifest }) => GROUP.includes(manifest.name))
    .map(({ dir, manifest: { name, version } }) => ({ dir, name, version, tag: `${name}@${version}` }));
  const differ = new Set(current.map((member) => member.version)).size > 1;
  // no file of the package differs from its previous version; without the tag of that version nothing is claimed
  const unchanged = ({ dir, tag }) =>
    git('tag', '--list', tag) !== '' && git('diff', '--name-only', `refs/tags/${tag}`, 'HEAD', '--', dir) === '';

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
      // Lerna's list of changes names the version set here as the old one of each member
      if (differ) console.log(`Versions before, counted on from ${start}: ${current.map(({ tag }) => tag).join(', ')}`);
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
      // Lerna writes the same note for a package without a change and for one whose commits the changelog does not list
      // (chore, test), so only the first gets another one, in the entry just written (the first of the file). A stable
      // version holds the changes of its betas, so there Lerna's note stays.
      const names = `${GROUP.slice(0, -1).join(', ')} and ${GROUP.at(-1)}`;
      for (const { dir, name } of mode === 'beta' ? current.filter(unchanged) : []) {
        const file = join(ROOT, dir, 'CHANGELOG.md');
        const text = readFileSync(file, 'utf8');
        const end = [...text.matchAll(/^##? \[?\d/gm)][1]?.index ?? text.length;
        const entry = text
          .slice(0, end)
          .replace(
            `**Note:** Version bump only for package ${name}`,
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
    lernaVersion: json('node_modules/lerna/package.json').version, // no export of the package
    conventionalCommits: true,
    ...MODES[mode],
    ...(mode === 'beta' ? { since: lastReleased() } : {}),
    // Lerna ignores it at a stable release, where every prerelease is released anyway
    ...(differ && mode === 'beta' ? { forcePublish: GROUP } : {}),
    yes: true,
    push: flag === undefined,
    gitTagVersion: commit,
  });
  console.log(`${GROUP.join(', ')}: ${check()}`);
}

// The npm publish of a beta run, only while HEAD is the head of its branch on origin, read there right before: npm moves
// the dist-tag to whatever is published last, so an old run that finds one of its versions missing would take it back.
// from-package (not from-git) publishes every version of a package.json that npm lacks, also without a tag on HEAD, so a
// re-run or a dispatch recovers a partly failed publish. It would also publish a stable version that the stable release
// did not bring to npm, under beta, and the next dispatch on main would find nothing to put under latest: so then this
// run fails. The stable release needs no such checks. When main moved on, an old run fails before the publish: when it
// versions the dispatched commit again, at the existing tags or, when no tag collides, at the atomic push of main, which
// is rejected; else always at that push.
async function publishBeta() {
  check();
  const branch = git('symbolic-ref', '--short', 'HEAD');
  const head = git('rev-parse', 'HEAD');
  const overtaken = () => {
    const [tip] = git('ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`).split('\t');
    if (tip === head) return false;
    console.log(
      `::notice::${branch} moved on from ${head} to ${tip}, so this run publishes nothing: the run of the newer commit ` +
        `publishes what is missing. If there is none, dispatch Publish packages on ${branch}.`,
    );
    return true;
  };
  if (overtaken()) return; // without the wait for npm

  const { prerelease } = require('semver');
  const stable = workspaces().filter(({ manifest }) => !manifest.private && !prerelease(manifest.version));
  let missing = [];
  let failure; // thrown only after the second comparison: a run overtaken during the lookup needs no answer of npm
  try {
    const onNpm = await Promise.all(stable.map(({ manifest }) => published(manifest.name, { unknownIsEmpty: true })));
    missing = stable.filter(({ manifest }, i) => !onNpm[i].offered.includes(manifest.version));
  } catch (error) {
    failure = error;
  }

  if (overtaken()) return;
  if (failure) throw failure;
  if (missing.length > 0) {
    const names = missing.map(({ manifest }) => `${manifest.name}@${manifest.version}`).join(', ');
    throw new Error(
      `npm lacks stable versions, so this run publishes nothing: ${names}. Dispatch Publish packages on main, which ` +
        `publishes them under latest, then on ${branch}.`,
    );
  }
  execFileSync('npx', ['lerna', 'publish', 'from-package', '--yes', '--dist-tag', 'beta'], { stdio: 'inherit' });
}

const [mode, flag, ...rest] = process.argv.slice(2);
try {
  if (mode === 'group' && flag === undefined) console.log(GROUP.join('\n'));
  else if (mode === 'check' && flag === undefined) console.log(`${GROUP.join(', ')}: ${check()}`);
  else if (mode === 'publish-beta' && flag === undefined) await publishBeta();
  else if (Object.hasOwn(MODES, mode ?? '') && [undefined, '--no-push', '--no-commit'].includes(flag) && !rest.length) {
    await version(mode, flag);
  } else {
    throw new Error('usage: shared-version.mjs beta|stable [--no-push|--no-commit], or publish-beta, check or group');
  }
} catch (error) {
  console.log(`::error::shared version: ${String(error.message).replaceAll('\n', '%0A')}`);
  process.exit(1);
}
