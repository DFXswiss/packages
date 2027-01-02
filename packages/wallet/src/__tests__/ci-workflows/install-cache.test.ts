// PR CI (.github/workflows/pr.yaml) takes over the npm downloads of an earlier run under the key that
// scripts/ci-install-key.mjs prints. These tests check the key, the steps of the workflow around it, that every run
// does the React 19 check, and which changed paths give a full run (scripts/pr-ci-scope.sh, in a small repository).
import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load } from 'js-yaml';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const doc = load(readFileSync(join(ROOT, '.github', 'workflows', 'pr.yaml'), 'utf8')) as any;
type Step = Record<'name' | 'id' | 'if' | 'uses' | 'run', string | undefined> & { with?: object; env?: object };
const steps = (job: string): Step[] => doc.jobs[job].steps;
const at = (job: string, name: string): number => steps(job).findIndex((s) => s.name === name);
const realLock = () => JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'install-cache-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ci-install-key.mjs', () => {
  const resolved = 'https://registry.npmjs.org/x.tgz';
  const lock = () => ({
    lockfileVersion: 3,
    packages: {
      '': { name: 'ws', version: '0.1.0', workspaces: ['packages/*'], devDependencies: { lerna: '^9.0.0' } },
      'node_modules/@x/core': { resolved: 'packages/core', link: true },
      'node_modules/@x/wallet': { resolved: 'packages/wallet', link: true },
      'node_modules/inner': { resolved: 'node_modules/lerna/inner', link: true },
      'node_modules/lerna': { version: '9.0.0', resolved, integrity: 'sha512-a' },
      'node_modules/lerna/inner': { version: '1.0.0' },
      'node_modules/lerna/node_modules/in': { version: '1.0.0', inBundle: true },
      'packages/core': { name: '@x/core', version: '1.0.0', dependencies: { lib: '^1.0.0' } },
      'packages/core/node_modules/lib': { version: '1.0.0', resolved, integrity: 'sha512-b' },
      'packages/wallet': { name: '@x/wallet', version: '1.0.0', dependencies: { '@x/core': '^1.0.0' } },
    } as Record<string, any>,
  });
  const run = (content: unknown) => {
    const file = join(dir, 'package-lock.json');
    writeFileSync(file, JSON.stringify(content));
    return spawnSync(process.execPath, [join(ROOT, 'scripts', 'ci-install-key.mjs'), file], { encoding: 'utf8' });
  };
  const edited = (edit: (packages: Record<string, any>) => void) => {
    const content = lock();
    edit(content.packages);
    return content;
  };
  const key = (content: unknown) => {
    const done = run(content);
    expect([done.status, done.stderr]).toEqual([0, '']);
    expect(done.stdout).toMatch(/^[0-9a-f]{32}\n$/);
    return done.stdout;
  };

  it('stays the same for the real lock file from release to release, beta or stable', () => {
    const now = key(realLock());
    for (const version of ['2.0.0-beta.67', '2.0.0', '2.0.1-beta.0']) {
      const content = realLock();
      const own = Object.entries<any>(content.packages).filter(([p]) => p !== '' && !p.includes('node_modules'));
      const names = own.map(([, pkg]) => pkg.name as string);
      expect(names).toContain('@dfx.swiss/core');
      for (const [, pkg] of own) {
        pkg.version = version;
        for (const name of names) if (pkg.dependencies?.[name]) pkg.dependencies[name] = `^${version}`;
      }
      expect([version, key(content)]).toEqual([version, now]);
    }
  });

  it('changes with every address and checksum of a download, also below a workspace package', () => {
    const changes = [
      (p: Record<string, any>) => (p['node_modules/lerna'].integrity = 'sha512-c'),
      (p: Record<string, any>) => (p['node_modules/lerna'].resolved += '?'),
      (p: Record<string, any>) => (p['packages/core/node_modules/lib'].integrity = 'sha512-c'),
      (p: Record<string, any>) => (p['node_modules/new'] = { resolved, integrity: 'sha512-d' }),
      (p: Record<string, any>) => delete p['node_modules/lerna'],
    ];
    const keys = [key(lock()), ...changes.map((change) => key(edited(change)))];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each([
    ['no checksum', { version: '1.0.0', resolved }],
    ['a weak checksum', { version: '1.0.0', resolved, integrity: 'sha1-a' }],
    ['no address', { version: '1.0.0', integrity: 'sha512-a' }],
  ])('fails on a download with %s', (_, entry) => {
    const done = run(edited((p) => (p['node_modules/bad'] = entry)));
    expect([done.status, done.stdout]).toEqual([1, '']);
    expect(done.stderr).toContain('no address or no sha512 checksum for node_modules/bad');
  });

  it('fails on a lock file without the list of packages', () => {
    const done = run({ lockfileVersion: 1, dependencies: {} });
    expect([done.status, done.stdout]).toEqual([1, '']);
  });
});

describe('the npm downloads in pr.yaml', () => {
  const WITH = { path: '~/.npm/_cacache', key: '${{ steps.install-key.outputs.key }}' };
  const all = ['start', 'packages', 'wallet', 'build'].flatMap(steps);

  it('are all that is taken over from an earlier run, under the exact key alone', () => {
    const caches = all.filter((s) => s.uses?.startsWith('actions/cache'));
    expect(caches.map((s) => [s.name, s.with])).toEqual([
      ['Restore npm downloads', WITH],
      ['Save npm downloads', WITH],
      ['Restore npm downloads', WITH],
    ]);
    for (const s of caches) expect(s.uses).toMatch(/^actions\/cache\/(restore|save)@[0-9a-f]{40}$/);
    for (const s of all.filter((s) => s.uses?.startsWith('actions/setup-node'))) {
      expect(s.with).toEqual({ 'node-version': '${{ env.NODE_VERSION }}' });
    }
  });

  it.each([
    ['packages', 'npm install --no-audit --no-fund\n'],
    ['wallet', 'npm ci --no-audit --no-fund\n'],
  ])('are restored before an install that every run of the part %s does', (job, command) => {
    const install = at(job, 'Install packages');
    expect([steps(job)[install].if, steps(job)[install].run]).toEqual([undefined, command]);
    expect(steps(job)[at(job, 'Determine the key of the npm downloads')].id).toBe('install-key');
    expect(at(job, 'Determine the key of the npm downloads')).toBe(install - 2);
    expect(at(job, 'Restore npm downloads')).toBe(install - 1);
  });

  it('are saved only when none were found, right after the lock file is checked', () => {
    const save = at('packages', 'Save npm downloads');
    expect(steps('packages')[save].if).toBe("steps.downloads.outputs.cache-hit != 'true'");
    expect(steps('packages')[at('packages', 'Restore npm downloads')].id).toBe('downloads');
    expect(at('packages', 'Check package-lock.json and workspace manifests')).toBe(save - 1);
  });
});

it('does the React 19 check as the last step of every run, with an npm cache of its own', () => {
  const step = steps('packages')[steps('packages').length - 1];
  expect(step).toEqual({
    name: 'Build and test the React packages on React 19',
    env: { npm_config_cache: '${{ runner.temp }}/npm-react-19' },
    run: 'bash scripts/check-react-19.sh',
  });
});

describe('pr-ci-scope.sh', () => {
  // The mode of a pull request that adds one file to a repository of its own.
  const mode = (path: string): string => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd, stdio: 'pipe' });
    const origin = join(dir, 'origin');
    const clone = join(dir, 'clone');
    mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'develop');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(dir, 'clone', '-q', origin, clone);
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    writeFileSync(join(clone, path), 'x\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'change');
    const event = join(dir, 'event.json');
    const output = join(dir, 'output');
    writeFileSync(event, JSON.stringify({ pull_request: { labels: [] } }));
    const env = { ...process.env, EVENT_NAME: 'pull_request', BASE: 'develop' };
    execFileSync('bash', [join(ROOT, 'scripts', 'pr-ci-scope.sh')], {
      cwd: clone,
      env: { ...env, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output },
      stdio: 'pipe',
    });
    return readFileSync(output, 'utf8').trim();
  };

  it.each([
    ['.npmrc', 'mode=full'],
    ['scripts/ci-install-key.mjs', 'mode=full'],
    ['package-lock.json', 'mode=full'],
    ['packages/wallet/src/a.ts', 'mode=changed'],
  ])('gives a change of %s %s', (path, expected) => {
    expect(mode(path)).toBe(expected);
  });
});
