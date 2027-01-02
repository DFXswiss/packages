// PR CI (.github/workflows/pr.yaml) takes over the installed packages of an earlier run under the key that
// scripts/ci-install-key.mjs prints, and skips the React 19 check in a reduced run that touches neither React package.
// These tests check the key on small lock files and the steps of the workflow; the React 19 step runs here with
// stand-ins for the two scripts it calls.
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const doc = load(readFileSync(join(ROOT, '.github', 'workflows', 'pr.yaml'), 'utf8')) as any;
type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown> };
const steps = (job: string): Step[] => doc.jobs[job].steps;
const at = (job: string, name: string): number => steps(job).findIndex((s) => s.name === name);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'install-cache-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ci-install-key.mjs', () => {
  const lock = () => ({
    lockfileVersion: 3,
    packages: {
      '': { name: 'ws', version: '0.1.0', workspaces: ['packages/*'], devDependencies: { lerna: '^9.0.0' } },
      'node_modules/@x/core': { resolved: 'packages/core', link: true },
      'node_modules/lerna': { version: '9.0.0', integrity: 'sha512-a' },
      'packages/core': { name: '@x/core', version: '1.0.0', dependencies: { lib: '^1.0.0' } },
      'packages/core/node_modules/lib': { version: '1.0.0', integrity: 'sha512-b' },
      'packages/wallet': { name: '@x/wallet', version: '1.0.0', dependencies: { '@x/core': '^1.0.0' } },
    } as Record<string, any>,
  });
  const run = (content: unknown, env: Record<string, string> = {}) => {
    const file = join(dir, 'package-lock.json');
    writeFileSync(file, JSON.stringify(content));
    return spawnSync(process.execPath, [join(ROOT, 'scripts', 'ci-install-key.mjs'), file], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ImageOS: 'ubuntu24', ...env },
    });
  };
  const key = (edit: (packages: Record<string, any>) => void = () => undefined, env = {}) => {
    const content = lock();
    edit(content.packages);
    const done = run(content, env);
    expect([done.status, done.stderr]).toEqual([0, '']);
    expect(done.stdout).toMatch(/^[0-9a-f]{32}\n$/);
    return done.stdout;
  };

  it('stays the same when a release changes only versions of workspace packages and ranges on them', () => {
    const release = key((p) => {
      p['packages/core'].version = '1.0.1-beta.0';
      p['packages/wallet'].version = '1.0.1-beta.0';
      p['packages/wallet'].dependencies['@x/core'] = '^1.0.1-beta.0';
    });
    expect(release).toBe(key());
  });

  // The real lock file with every workspace package at one version, as a release writes it: in `packages` and, for
  // lockfileVersion 2, in the ranges of the tree `dependencies`. Only workspace packages change, never another package
  // that has the same version.
  const releasedAt = (version: string) => {
    const content = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
    const own = Object.entries<any>(content.packages)
      .filter(([path]) => path !== '' && !path.includes('node_modules'))
      .map(([, pkg]) => pkg);
    const names = own.map((pkg) => pkg.name as string);
    const setRanges = (ranges: Record<string, string> = {}) => {
      for (const name of names) if (name in ranges) ranges[name] = `^${version}`;
    };
    for (const pkg of own) {
      pkg.version = version;
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) setRanges(pkg[field]);
    }
    for (const name of names) setRanges(content.dependencies?.[name]?.requires);
    return content;
  };

  it('stays the same for the real lock file from release to release, beta or stable', () => {
    const now = run(JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))).stdout;
    expect(now).toMatch(/^[0-9a-f]{32}\n$/);
    for (const version of ['2.0.0-beta.67', '2.0.0', '2.0.1-beta.0']) {
      const content = releasedAt(version);
      expect(content.packages['packages/wallet'].dependencies['@dfx.swiss/core']).toBe(`^${version}`);
      expect([version, run(content).stdout]).toEqual([version, now]);
    }
  });

  it('changes for the real lock file with a package it installs', () => {
    const content = releasedAt('2.0.0');
    const before = run(content).stdout;
    content.packages['node_modules/lerna'].version += '9';
    expect(run(content).stdout).not.toBe(before);
  });

  it('changes with everything else an install depends on', () => {
    const changes: Array<(p: Record<string, any>) => void> = [
      (p) => (p['node_modules/lerna'].version = '9.0.1'),
      (p) => (p['node_modules/lerna'].integrity = 'sha512-c'),
      (p) => (p['packages/core/node_modules/lib'].version = '1.0.1'),
      (p) => (p['packages/core'].dependencies.lib = '^1.0.1'),
      (p) => (p['packages/wallet'].dependencies.lib = '^1.0.0'),
      (p) => delete p['packages/wallet'].dependencies['@x/core'],
      (p) => (p['node_modules/@x/core'] = { version: '1.0.0', integrity: 'sha512-d' }),
      (p) => (p[''].devDependencies.lerna = '^9.0.1'),
    ];
    const keys = [key(), ...changes.map((change) => key(change)), key(undefined, { ImageOS: 'ubuntu26' })];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('fails on a lock file without the list of packages', () => {
    const done = run({ lockfileVersion: 1, dependencies: {} });
    expect(done.status).not.toBe(0);
    expect(done.stdout).toBe('');
  });
});

describe('the installed packages in pr.yaml', () => {
  const KEY = '${{ steps.install-key.outputs.key }}';
  const PATHS = 'node_modules\npackages/*/node_modules\n';

  it('restores them in both parts under the exact key alone', () => {
    for (const job of ['packages', 'wallet']) {
      expect(steps(job)[at(job, 'Determine the key of the installed packages')].id).toBe('install-key');
      const restore = steps(job)[at(job, 'Restore installed packages')];
      expect(restore.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
      expect([job, restore.id, restore.with]).toEqual([job, 'installed', { path: PATHS, key: KEY }]);
      expect(at(job, 'Restore installed packages')).toBeLessThan(at(job, 'Install packages'));
    }
  });

  it('compares them with the manifests and the lock file in every run of the part packages', () => {
    const install = steps('packages')[at('packages', 'Install packages')];
    expect([install.if, install.run]).toEqual([undefined, 'npm install --no-audit --no-fund\n']);
    expect(steps('packages')[at('packages', 'Check package-lock.json and workspace manifests')].if).toBeUndefined();
    const wallet = steps('wallet')[at('wallet', 'Install packages')];
    expect(wallet.run).toBe('npm ci --no-audit --no-fund\n');
    expect(wallet.if).toBe("steps.installed.outputs.cache-hit != 'true'");
  });

  it('saves them once, after the lock file is checked and before a step may change them', () => {
    const all = ['start', 'packages', 'wallet', 'build'].flatMap(steps);
    const saves = all.filter((s) => /^actions\/cache(@|\/save@)/.test(s.uses ?? ''));
    const index = at('packages', 'Save installed packages');
    expect(saves).toEqual([steps('packages')[index]]);
    expect(saves[0].uses).toMatch(/^actions\/cache\/save@[0-9a-f]{40}$/);
    expect(saves[0].with).toEqual({ path: PATHS, key: KEY });
    expect(saves[0].if).toBe("steps.installed.outputs.cache-hit != 'true'");
    expect(index).toBe(at('packages', 'Check package-lock.json and workspace manifests') + 1);
  });
});

describe('the React 19 check in pr.yaml', () => {
  const index = at('packages', 'Build and test the React packages on React 19');
  // Runs the step; `selected` gives the exit code of the stand-in of pr-ci-selected.sh per package.
  const run = (mode: string, selected: Record<string, number> = {}, react = 0) => {
    mkdirSync(join(dir, 'scripts'));
    const cases = Object.entries(selected).map(([name, rc]) => `  ${name}) exit ${rc} ;;`);
    const answer = `echo "asked $1 $2"\ncase "$1" in\n${cases.join('\n')}\n  *) exit 2 ;;\nesac\n`;
    writeFileSync(join(dir, 'scripts', 'pr-ci-selected.sh'), answer);
    writeFileSync(join(dir, 'scripts', 'check-react-19.sh'), `echo "react 19"\nexit ${react}\n`);
    const env = { PATH: process.env.PATH ?? '', MODE: mode, BASE: 'develop' };
    const done = spawnSync('bash', ['-c', steps('packages')[index].run as string], { cwd: dir, encoding: 'utf8', env });
    return [done.status, done.stdout.trim().split('\n').filter(Boolean)];
  };
  const REACT = '@dfx.swiss/react';
  const COMPONENTS = '@dfx.swiss/react-components';
  const asked = (name: string) => `asked ${name} origin/develop`;

  it('is the last step and has no condition of its own', () => {
    expect(index).toBe(steps('packages').length - 1);
    expect(steps('packages')[index].if).toBeUndefined();
  });

  it('runs in every full run', () => {
    expect(run('full')).toEqual([0, ['react 19']]);
  });

  it('runs once in a reduced run that selects one of the two packages', () => {
    expect(run('changed', { [REACT]: 0, [COMPONENTS]: 0 })).toEqual([0, [asked(REACT), 'react 19']]);
  });

  it('runs when only the second package is selected', () => {
    expect(run('changed', { [REACT]: 1, [COMPONENTS]: 0 })).toEqual([0, [asked(REACT), asked(COMPONENTS), 'react 19']]);
  });

  it('is left out when neither is selected', () => {
    expect(run('changed', { [REACT]: 1, [COMPONENTS]: 1 })).toEqual([0, [asked(REACT), asked(COMPONENTS)]]);
  });

  it('fails when the decision fails', () => {
    expect(run('changed', { [REACT]: 2, [COMPONENTS]: 0 })).toEqual([1, [asked(REACT)]]);
  });

  it.each(['full', 'changed'])('fails in mode %s when the check fails', (mode) => {
    expect(run(mode, { [REACT]: 0 }, 1)[0]).toBe(1);
  });

  it('fails on an unknown mode', () => {
    expect(run('')[0]).toBe(1);
  });

  it('gives a full run to a change of the scripts it rests on', () => {
    const scope = readFileSync(join(ROOT, 'scripts', 'pr-ci-scope.sh'), 'utf8');
    for (const name of ['ci-install-key\\.mjs', 'check-react-19\\.sh', 'pr-ci-selected\\.sh']) {
      expect(scope).toContain(`|scripts/${name}|`);
    }
  });
});
