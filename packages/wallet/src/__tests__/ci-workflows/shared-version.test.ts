// scripts/shared-version.mjs gives core, react and wallet one version. It runs here with the Lerna of this repository on a
// small workspace with the names and dependencies of the real one, in a temporary git repository with a local bare
// origin; the beta and the stable release run as the steps of publish.yaml. No network: a preloaded `fetch` answers for
// npm, and a fake `npx` stands for `lerna publish from-package`, which publishes what npm lacks. Needs bash, git and npm.
import { spawnSync } from 'child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { load } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';

jest.setTimeout(60_000);

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'shared-version.mjs');
// the one definition of the group is in the script
const GROUP = spawnSync(process.execPath, [SCRIPT, 'group'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
const PACKAGES: Record<string, string[]> = {
  core: [],
  waystone: [],
  react: ['core'],
  wallet: ['core', 'waystone'],
  'bip322-multisig': [],
  'react-components': [],
};
const OTHERS = { waystone: '0.2.0-beta.4', 'bip322-multisig': '0.2.2-beta.0', 'react-components': '1.3.6-beta.0' };
const full = (name: string) => `@dfx.swiss/${name}`;
const shared = (version: string) => ({ core: version, react: version, wallet: version });

// npm: a file of name -> versions, 404 for another name, and one of name -> unpublished versions, which only `time` has;
// no answer without these files; no wait of a second before a retry. ON_FETCH: a command to run at the first request
const FAKE_FETCH = `import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
let onFetch = process.env.ON_FETCH;
const read = (file, name) => JSON.parse(readFileSync(file, 'utf8'))[name];
const keys = (versions, value) => Object.fromEntries(versions.map((version) => [version, value]));
const wait = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...args) => wait(run, ms === 1000 ? 0 : ms, ...args);
globalThis.fetch = async (url) => {
  if (onFetch) execSync(onFetch);
  onFetch = undefined;
  const name = decodeURIComponent(url.replace(/^https:\\/\\/registry\\.npmjs\\.org\\//, ''));
  const versions = read(process.env.FAKE_NPM, name);
  if (!versions) return new Response('{}', { status: 404 });
  const unpublished = read(process.env.FAKE_NPM + '.unpublished', name) ?? [];
  return Response.json({ versions: keys(versions, {}), time: keys([...versions, ...unpublished], '') });
};
`;
// Knows only the two commands of a beta and a stable run and moves the dist-tag of each.
// PUBLISH_LIMIT: fail after so many packages
const FAKE_NPX = `#!${process.execPath}
const { readFileSync, readdirSync, writeFileSync } = require('fs');
const args = process.argv.slice(2).join(' ');
const tag = {
  'lerna publish from-package --yes --dist-tag beta': 'beta',
  'lerna publish from-package --yes': 'latest',
}[args];
if (!tag) throw new Error('unexpected npx ' + args);
const npm = JSON.parse(readFileSync(process.env.FAKE_NPM, 'utf8'));
const tags = JSON.parse(readFileSync(process.env.FAKE_NPM + '.tags', 'utf8'));
let left = Number(process.env.PUBLISH_LIMIT || 99);
for (const dir of readdirSync('packages')) {
  const { name, version } = JSON.parse(readFileSync('packages/' + dir + '/package.json', 'utf8'));
  if (npm[name]?.includes(version)) continue;
  if (left-- === 0) process.exit(1);
  npm[name] = [...(npm[name] ?? []), version];
  tags[name] = { ...tags[name], [tag]: version };
  writeFileSync(process.env.FAKE_NPM, JSON.stringify(npm));
  writeFileSync(process.env.FAKE_NPM + '.tags', JSON.stringify(tags));
}
`;

let dir: string;
let repo: string;
let npm: string;

function run(command: string, args: string[], env: Record<string, string> = {}, cwd = repo) {
  const done = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      HOME: dir,
      CI: 'true',
      NX_DAEMON: 'false',
      NX_NO_CLOUD: 'true',
      NODE_OPTIONS: `--import=${join(dir, 'fetch.mjs')}`,
      FAKE_NPM: npm,
      npm_config_offline: 'true',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      // one time for every commit: no result may depend on which of two branches has the newer commit
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      ...env,
    },
  });
  return { code: done.status, output: `${done.stdout}${done.stderr}` };
}

function git(...args: string[]) {
  const done = run('git', args);
  if (done.code !== 0) throw new Error(`git ${args.join(' ')}: ${done.output}`);
  return done.output.trim();
}

const read = (file: string) => readFileSync(join(repo, file), 'utf8');
const write = (file: string, content: unknown) =>
  writeFileSync(join(repo, file), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
const published = () => JSON.parse(readFileSync(npm, 'utf8')) as Record<string, string[]>;
const distTags = () => JSON.parse(readFileSync(`${npm}.tags`, 'utf8')) as Record<string, Record<string, string>>;
const versions = (ref = 'HEAD') =>
  Object.fromEntries(
    Object.keys(PACKAGES).map((name) => [
      name,
      JSON.parse(git('show', `${ref}:packages/${name}/package.json`)).version,
    ]),
  );
const script = (...args: string[]) => run(process.execPath, ['scripts/shared-version.mjs', ...args]);

function step(name: string, env: Record<string, string> = {}) {
  const { jobs } = load(readFileSync(join(ROOT, '.github', 'workflows', 'publish.yaml'), 'utf8')) as any;
  return run('bash', ['-e', '-c', jobs.publish.steps.find((s: any) => s.name === name).run], env);
}
const beta = (env?: Record<string, string>) => step('Version and publish (beta)', env);
const stable = (env?: Record<string, string>) => step('Version and publish (stable)', env);

// Writes the versions as a release would: manifests, ranges, lock file, commit and tags; npm has them, under beta or
// latest, and before the first stable version of a test 1.1.0 is latest.
function release(all: Record<string, string>) {
  const entries = Object.entries(PACKAGES).map(([name, dependencies]) => ({
    name,
    manifest: {
      name: full(name),
      version: all[name],
      ...(dependencies.length > 0 && {
        dependencies: Object.fromEntries(dependencies.map((d) => [full(d), `^${all[d]}`])),
      }),
    },
  }));
  for (const { name, manifest } of entries) write(`packages/${name}/package.json`, manifest);
  write('package-lock.json', {
    name: 'ws',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'ws', workspaces: ['packages/*'] },
      ...Object.fromEntries(
        entries.map(({ name }) => [`node_modules/${full(name)}`, { resolved: `packages/${name}`, link: true }]),
      ),
      ...Object.fromEntries(entries.map(({ name, manifest }) => [`packages/${name}`, manifest])),
    },
  });
  git('add', '.');
  git('commit', '--quiet', '-m', 'Publish');
  const [have, tags] = [published(), distTags()];
  for (const { manifest } of entries) {
    const distTag = manifest.version.includes('-') ? 'beta' : 'latest';
    tags[manifest.name] = { latest: '1.1.0', ...tags[manifest.name], [distTag]: manifest.version };
    const tag = `${manifest.name}@${manifest.version}`;
    if (git('tag', '--list', tag) === '') git('tag', tag, '-m', tag);
    have[manifest.name] = [...(have[manifest.name] ?? []), manifest.version];
  }
  writeFileSync(npm, JSON.stringify(have));
  writeFileSync(`${npm}.tags`, JSON.stringify(tags));
}

// A commit on develop that changes one package, pushed.
function change(name: string, message: string) {
  appendFileSync(join(repo, 'packages', name, 'index.ts'), '// changed\n');
  git('commit', '--quiet', '-am', message);
  git('push', '--quiet', 'origin', 'HEAD');
}

// A repository on develop, released with these versions; main and staging hold the same commit.
function workspace(all: Record<string, string>) {
  repo = join(dir, 'repo');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  for (const file of ['shared-version.mjs', 'version-commit.mjs', 'record-staging-in-develop.sh']) {
    copyFileSync(join(ROOT, 'scripts', file), join(repo, 'scripts', file));
  }
  write('package.json', { name: 'ws', private: true, workspaces: ['packages/*'] });
  copyFileSync(join(ROOT, 'lerna.json'), join(repo, 'lerna.json'));
  write('.gitignore', 'node_modules\n.nx\n');
  for (const name of Object.keys(PACKAGES)) {
    mkdirSync(join(repo, 'packages', name), { recursive: true });
    write(`packages/${name}/index.ts`, 'export {};\n');
  }
  symlinkSync(join(ROOT, 'node_modules'), join(repo, 'node_modules'), 'dir');
  git('init', '--quiet', '--initial-branch=develop');
  release({ ...OTHERS, ...all });
  git('branch', 'main');
  git('branch', 'staging');
  git('init', '--quiet', '--bare', join(dir, 'origin.git'));
  git('remote', 'add', 'origin', join(dir, 'origin.git'));
  git('push', '--quiet', 'origin', 'develop', 'main', 'staging', '--tags');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shared-version-'));
  npm = join(dir, 'npm.json');
  writeFileSync(npm, '{}');
  writeFileSync(`${npm}.tags`, '{}');
  writeFileSync(`${npm}.unpublished`, '{}');
  writeFileSync(join(dir, 'fetch.mjs'), FAKE_FETCH);
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'npx'), FAKE_NPX, { mode: 0o755 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// What every release leaves: the guard passes, and origin has the branch and the tags of the shared version.
function expectReleased(branch: string, version: string) {
  expect(versions(branch)).toMatchObject(shared(version));
  expect(git('rev-parse', `origin/${branch}`)).toBe(git('rev-parse', branch));
  const remote = git('ls-remote', '--tags', 'origin');
  for (const name of GROUP) expect(remote).toContain(`refs/tags/${name}@${version}\n`);
}

// The note of the newest changelog entry of a package.
const note = (name: string) => /\*\*Note:\*\* (.*)/.exec(git('show', `HEAD:packages/${name}/CHANGELOG.md`))?.[1];
const NO_CHANGE = `No change in this package: ${GROUP[0]}, ${GROUP[1]} and ${GROUP[2]} share one version`;
const bumpOnly = (name: string) => `Version bump only for package ${full(name)}`;

describe('the beta release', () => {
  it('brings three different versions to the number after the highest, and a re-run publishes the rest of it', () => {
    workspace({ core: '2.0.0-beta.20', react: '2.0.0-beta.23', wallet: '2.0.0-beta.30' });
    change('wallet', 'fix(wallet): a');
    const pushed = git('rev-parse', 'HEAD');
    const first = beta({ PUBLISH_LIMIT: '1' });
    expect([first.code, first.output]).toEqual([1, expect.stringContaining('2.0.0-beta.31')]);
    expect(first.output).toContain(`${full('core')}@2.0.0-beta.20, ${full('react')}@2.0.0-beta.23`);
    expectReleased('develop', '2.0.0-beta.31');
    expect(versions()).toEqual({ ...OTHERS, ...shared('2.0.0-beta.31') });
    const release = git('rev-parse', 'HEAD');

    // develop-head-ci.yml takes the commit for a version commit
    expect(git('log', '-1', '--format=%B')).toBe(
      `Publish\n\n${['core', 'react', 'wallet'].map((n) => ` - ${full(n)}@2.0.0-beta.31`).join('\n')}`,
    );
    expect(run(process.execPath, ['scripts/version-commit.mjs', 'HEAD']).code).toBe(0);
    expect(read('packages/wallet/CHANGELOG.md')).toMatch(/2\.0\.0-beta\.31[^]*\*\*wallet:\*\* a/);
    for (const name of ['core', 'react']) expect(note(name)).toBe(NO_CHANGE);

    // GitHub checks out the commit of the push again
    const missing = () => GROUP.filter((name) => !published()[name].includes('2.0.0-beta.31'));
    expect(missing()).toHaveLength(2);
    git('checkout', '--quiet', '-B', 'develop', pushed);
    expect(beta().code).toBe(0);
    expect([missing(), git('rev-parse', 'HEAD'), git('rev-parse', 'origin/develop')]).toEqual([[], release, release]);
    for (const name of GROUP) expect(distTags()[name]).toEqual({ latest: '1.1.0', beta: '2.0.0-beta.31' });
  });

  // a change in react alone and in core alone: the test of the largest bump below
  it('releases all three for a change in wallet or in waystone, and none for another package', () => {
    workspace(shared('2.0.0-beta.31'));
    change('wallet', 'chore(wallet): a');
    // annotated tags that name no release: the change up to them is still released (Lerna itself refuses one at HEAD)
    for (const tag of ['nightly', 'nightly@today']) git('tag', tag, '-m', tag);
    git('commit', '--quiet', '--allow-empty', '-m', 'docs: a');
    expect(script('beta').code).toBe(0);
    expect(versions()).toEqual({ ...OTHERS, ...shared('2.0.0-beta.32') });
    // the changelog lists no chore, but wallet has a change
    expect(['core', 'react', 'wallet'].map(note)).toEqual([NO_CHANGE, NO_CHANGE, bumpOnly('wallet')]);

    change('waystone', 'fix(waystone): a');
    expect(script('beta').code).toBe(0);
    const others = { ...OTHERS, waystone: '0.2.0-beta.5' };
    expect(versions()).toEqual({ ...others, ...shared('2.0.0-beta.33') });

    change('bip322-multisig', 'fix(bip322-multisig): a');
    expect(script('beta').code).toBe(0);
    expect(versions()).toEqual({ ...others, ...shared('2.0.0-beta.33'), 'bip322-multisig': '0.2.2-beta.1' });
    expectReleased('develop', '2.0.0-beta.33');

    // the re-run of a dispatch at beta.32, of which npm has core only, after beta.33 was published: it publishes nothing
    const [have, tags] = [published(), distTags()];
    have[full('core')].push('2.0.0-beta.32');
    for (const name of GROUP) {
      have[name].push('2.0.0-beta.33');
      tags[name].beta = '2.0.0-beta.33';
    }
    writeFileSync(npm, JSON.stringify(have));
    writeFileSync(`${npm}.tags`, JSON.stringify(tags));
    const refs = git('ls-remote', 'origin');
    git('checkout', '--quiet', '-B', 'develop', `${full('core')}@2.0.0-beta.32`);
    const old = beta();
    expect([old.code, old.output]).toEqual([0, expect.stringContaining('::notice::develop moved on from')]);
    expect([published(), distTags(), git('ls-remote', 'origin')]).toEqual([have, tags, refs]);
  });

  it('releases none of the three after a stable release until one changes, then all with the largest bump', () => {
    workspace(shared('2.0.0-beta.31'));
    git('checkout', '--quiet', 'main');
    expect(stable({ PUBLISH_LIMIT: '1' }).code).toBe(1);
    git('checkout', '--quiet', 'develop');
    // develop was not ahead: its sync commit is the stable release, whose tags are not on its first parent
    const synced = { waystone: '0.2.0', 'bip322-multisig': '0.2.2', 'react-components': '1.3.6', ...shared('2.0.0') };
    expect([versions(), git('diff', '--name-only', 'main', 'develop')]).toEqual([synced, '']);
    write('README.md', 'a\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'docs: a');
    git('push', '--quiet', 'origin', 'develop');
    // npm has only one of the stable versions: a beta run would publish the others under beta, so it publishes nothing
    const before = [published(), distTags()];
    const incomplete = beta();
    const reason = /npm lacks stable versions.*core@2\.0\.0.*Dispatch Publish packages on main/;
    expect([incomplete.code, incomplete.output]).toEqual([1, expect.stringMatching(reason)]);
    expect([published(), distTags()]).toEqual(before);
    expect([versions(), git('log', '-1', '--format=%s')]).toEqual([synced, 'docs: a']);
    git('checkout', '--quiet', 'main');
    expect(stable().code).toBe(0);
    const latest = () => Object.keys(PACKAGES).map((name) => [name, distTags()[full(name)].latest]);
    expect(Object.fromEntries(latest())).toEqual(synced);

    // the publish alone, with only core missing: unpublished, so that just `time` has 2.0.0, or not known to npm at all
    git('checkout', '--quiet', 'develop');
    const [complete, tags] = [published(), distTags()];
    const publishBeta = (env = {}) => run(process.execPath, ['scripts/shared-version.mjs', 'publish-beta'], env);
    writeFileSync(`${npm}.unpublished`, JSON.stringify({ [full('core')]: ['2.0.0'] }));
    const { [full('core')]: core, ...without } = complete;
    for (const have of [{ ...without, [full('core')]: core.filter((v) => v !== '2.0.0') }, without]) {
      writeFileSync(npm, JSON.stringify(have));
      const refused = publishBeta();
      const text = `npm lacks stable versions, so this run publishes nothing: ${full('core')}@2.0.0. Dispatch`;
      expect([refused.code, refused.output]).toEqual([1, expect.stringContaining(text)]);
      expect([published(), distTags()]).toEqual([have, tags]);
    }
    writeFileSync(npm, JSON.stringify(complete));
    // npm does not answer: the head of develop fails, a run that develop overtakes during the lookup ends with its notice,
    // and one overtaken before does not ask npm at all
    const silent = { FAKE_NPM: join(dir, 'none') };
    expect(publishBeta(silent)).toMatchObject({ code: 1, output: expect.stringContaining('npm did not answer for') });
    const notice = expect.stringContaining('::notice::develop moved on from');
    const move = 'git push --quiet --force origin HEAD~1:develop';
    expect(publishBeta({ ...silent, ON_FETCH: move })).toMatchObject({ code: 0, output: notice });
    git('push', '--quiet', '--force', 'origin', 'HEAD:develop');
    git('reset', '--quiet', '--hard', 'HEAD~1');
    const asked = join(dir, 'asked');
    expect(publishBeta({ ...silent, ON_FETCH: `touch '${asked}'` })).toMatchObject({ code: 0, output: notice });
    expect(existsSync(asked)).toBe(false);
    git('reset', '--quiet', '--hard', 'origin/develop');

    change('bip322-multisig', 'fix(bip322-multisig): a');
    expect(beta().code).toBe(0);
    expect(versions()).toEqual({ ...synced, 'bip322-multisig': '0.2.3-beta.0' });
    expect(Object.fromEntries(latest())).toEqual(synced);
    expect(distTags()[full('bip322-multisig')].beta).toBe('0.2.3-beta.0');

    // taken: beta.0 by an unpublished version of wallet, beta.1 by a tag that only origin has
    writeFileSync(`${npm}.unpublished`, JSON.stringify({ [full('wallet')]: ['2.1.0-beta.0'] }));
    git('tag', `${full('core')}@2.1.0-beta.1`, '-m', 'x');
    git('push', '--quiet', 'origin', '--tags');
    git('tag', '-d', `${full('core')}@2.1.0-beta.1`);
    change('react', 'feat(react): a');
    expect(script('beta').code).toBe(0);
    expectReleased('develop', '2.1.0-beta.2');
    change('core', 'feat(core): a\n\nBREAKING CHANGE: b');
    expect(script('beta').code).toBe(0);
    expectReleased('develop', '3.0.0-beta.0');
  });
});

describe('the stable release', () => {
  it('gives all three one version, and develop counts on from it when its betas are below', () => {
    workspace(shared('2.0.0-beta.31'));
    const dispatched = git('rev-parse', 'main');
    change('react', 'feat(react): a');
    release({ ...OTHERS, ...shared('2.0.0-beta.32') });
    git('push', '--quiet', '--follow-tags', 'origin', 'develop');
    git('checkout', '--quiet', 'main');
    expect(stable({ PUBLISH_LIMIT: '1' }).code).toBe(1);
    expectReleased('main', '2.0.0');
    // the stable version holds the changes of its betas, so no package is said to have none
    expect(['core', 'react', 'wallet'].map(note)).toEqual(['core', 'react', 'wallet'].map(bumpOnly));
    expectReleased('develop', '2.1.0-beta.0');
    const heads = git('rev-parse', 'origin/main', 'origin/develop');

    // after main moved on an old run publishes nothing: at the release commit its push is rejected, and the re-run of the
    // dispatch versions again in its checkout and meets the existing tags
    const release200 = git('rev-parse', 'main');
    git('commit', '--quiet', '--allow-empty', '-m', 'newer');
    git('push', '--quiet', 'origin', 'main');
    const state = () => [published(), distTags(), git('ls-remote', 'origin')];
    const before = state();
    for (const [start, reason] of [
      [release200, '[rejected]'],
      [dispatched, 'already exists'],
    ]) {
      git('checkout', '--quiet', '-B', 'main', start);
      const old = stable();
      expect([old.code, old.output]).toEqual([1, expect.stringContaining(reason)]);
      expect(state()).toEqual(before);
    }
    git('push', '--quiet', '--force', 'origin', `${release200}:main`);

    git('checkout', '--quiet', '-B', 'main', dispatched);
    const again = stable();
    expect([again.code, git('rev-parse', 'origin/main', 'origin/develop')]).toEqual([0, heads]);
    for (const name of GROUP) {
      expect(published()[name]).toContain('2.0.0');
      expect(distTags()[name]).toEqual({ latest: '2.0.0', beta: '2.0.0-beta.32' });
    }
  });

  it('keeps one version on develop when its betas are above the new stable version, and an old run pushes nothing', () => {
    const others = { waystone: '0.2.0', 'bip322-multisig': '0.2.2', 'react-components': '1.3.6' };
    workspace({ ...others, ...shared('2.0.1-beta.0') });
    const dispatched = git('rev-parse', 'main');
    change('core', 'feat(core): a');
    release({ ...others, ...shared('2.1.0-beta.0') });
    git('push', '--quiet', '--follow-tags', 'origin', 'develop');
    git('checkout', '--quiet', 'main');
    expect(stable().code).toBe(0);
    expectReleased('main', '2.0.1');
    expectReleased('develop', '2.1.0-beta.1');
    expect(versions('main')).toEqual({ ...others, ...shared('2.0.1') });

    // main moved on, and the dispatched commit is versioned again: only the three were prereleases and they skip the taken
    // 2.0.1, so no tag collides, and the push of main is rejected
    git('commit', '--quiet', '--allow-empty', '-m', 'newer');
    git('push', '--quiet', 'origin', 'main');
    const state = () => [published(), distTags(), git('ls-remote', 'origin')];
    const before = state();
    git('checkout', '--quiet', '-B', 'main', dispatched);
    const old = stable();
    expect([old.code, old.output]).toEqual([1, expect.stringMatching(/\[rejected\] +main -> main/)]);
    expect(versions('main')).toEqual({ ...others, ...shared('2.0.2') });
    expect(state()).toEqual(before);
  });
});

describe('the guard', () => {
  const pushed = () => git('ls-remote', 'origin');

  it('stops a release before the commit when the versions come out different, and one npm does not answer for', () => {
    workspace(shared('2.0.0-beta.31'));
    // a script of react, on which no package depends, that Lerna runs after it wrote the version
    const manifest = JSON.parse(read('packages/react/package.json'));
    write(
      'version.js',
      `const file = process.cwd() + '/package.json';
require('fs').writeFileSync(file, JSON.stringify({ ...require(file), version: '9.9.9' }));
`,
    );
    write('packages/react/package.json', { ...manifest, scripts: { version: 'node ../../version.js' } });
    git('add', '.');
    change('react', 'fix(react): a');
    const [before, head] = [pushed(), git('rev-parse', 'HEAD')];
    const done = beta();
    expect(done.code).toBe(1);
    expect(done.output).toContain(
      `::error::shared version: these packages must have one version: ${full('core')} 2.0.0-beta.32, ${full('react')} 9.9.9`,
    );
    expect([pushed(), git('rev-parse', 'HEAD')]).toEqual([before, head]);

    git('reset', '--quiet', '--hard');
    // every member is on npm, so a 404 is no answer either
    writeFileSync(npm, JSON.stringify({ ...published(), [full('wallet')]: undefined }));
    const unknown = beta();
    const reason = `npm did not answer for ${full('wallet')}, so nothing is released: HTTP 404`;
    expect([unknown.code, unknown.output]).toEqual([1, expect.stringContaining(reason)]);
    expect([pushed(), git('rev-parse', 'HEAD')]).toEqual([before, head]);
  });

  it('names what does not agree', () => {
    workspace(shared('2.0.0-beta.31'));
    expect(script('check')).toMatchObject({ code: 0, output: expect.stringContaining('2.0.0-beta.31') });
    const refuses = (file: string, from: string, to: string, text: string) => {
      write(file, read(file).replace(from, to));
      expect(script('check')).toMatchObject({ code: 1, output: expect.stringContaining(text) });
      git('checkout', '--quiet', '.');
    };
    refuses('packages/react/package.json', '"version": "2.0.0-beta.31"', '"version": "2.0.0-beta.32"', 'must have one');
    refuses('packages/wallet/package.json', '^2.0.0-beta.31', '^2.0.0-beta.30', 'wallet/package.json dependencies');
    refuses('package-lock.json', '"version": "2.0.0-beta.31"', '"version": "2.0.0-beta.30"', 'package-lock.json has');
    git('tag', '-d', `${full('react')}@2.0.0-beta.31`);
    expect(script('check')).toMatchObject({ code: 1, output: expect.stringContaining('(no tag)') });

    // a re-run never goes on from a commit that is a version commit by its message only, and says why
    change('core', 'Publish');
    git('checkout', '--quiet', '-B', 'develop', 'HEAD~1');
    const reason = 'packages/core/index.ts (M) is no file of a version commit';
    expect(script('beta')).toMatchObject({ code: 1, output: expect.stringContaining(reason) });
  });
});

describe('the callers', () => {
  // the versions differ and nothing changed, as in a dispatch before they were first brought together
  it('versions for a release by hand from a copy outside the checkout, without a commit, a tag or a change', () => {
    workspace({ core: '2.0.0-beta.31', react: '2.0.0-beta.30', wallet: '2.0.0-beta.30' });
    const [head, tags] = [git('rev-parse', 'HEAD'), git('tag', '--list')];
    copyFileSync(SCRIPT, join(dir, 'shared-version.mjs'));
    expect(run(process.execPath, [join(dir, 'shared-version.mjs'), 'beta', '--no-commit']).code).toBe(0);
    for (const [name, version] of Object.entries({ ...OTHERS, ...shared('2.0.0-beta.32') })) {
      expect([name, JSON.parse(read(`packages/${name}/package.json`)).version]).toEqual([name, version]);
    }
    expect([git('rev-parse', 'HEAD'), git('tag', '--list')]).toEqual([head, tags]);
  });

  it('never call lerna version themselves, and a change of a release script starts a full PR CI run', () => {
    const text = (file: string) =>
      readFileSync(join(ROOT, file), 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(#|\/\/)/.test(line))
        .join('\n');
    for (const file of ['.github/workflows/publish.yaml', 'scripts/release-by-hand.sh']) {
      expect(text(file)).toContain('shared-version.mjs');
      expect(text(file)).not.toContain('lerna version');
    }
    // the publish under beta only through the script, which compares with the head of develop first
    const publish = text('.github/workflows/publish.yaml');
    expect(publish).toContain('shared-version.mjs publish-beta');
    expect(publish.match(/lerna publish.*/g)).toEqual(['lerna publish from-package --yes']);
    expect(text('scripts/pr-ci-scope.sh')).toContain('scripts/shared-version\\.mjs');
    expect(GROUP).toEqual(['core', 'react', 'wallet'].map(full));
  });
});
