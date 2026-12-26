// scripts/pr-ci-selected.sh decides whether a reduced PR CI run selects a package, as the one job's `lerna run --since`
// did: the package changed or a package it depends on did. It runs here with the Lerna of this repository on a small
// workspace in a temporary git repository (core and waystone, the wallet that depends on both, an unrelated package
// and a private one that depends on core). Needs bash, git and jq, as the GitHub-hosted runner has them.
import { spawnSync } from 'child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { load } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'pr-ci-selected.sh');
const ENV = {
  PATH: process.env.PATH ?? '',
  HOME: tmpdir(),
  NX_DAEMON: 'false',
  NX_NO_CLOUD: 'true',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

let dir: string;

function run(command: string, args: string[]) {
  const done = spawnSync(command, args, { cwd: dir, encoding: 'utf8', env: ENV });
  return { code: done.status, output: `${done.stdout}${done.stderr}` };
}

function git(...args: string[]) {
  const done = run('git', args);
  if (done.code !== 0) throw new Error(`git ${args.join(' ')}: ${done.output}`);
}

function pkg(name: string, dependencies: string[] = [], isPrivate = false) {
  mkdirSync(join(dir, 'packages', name, 'src'), { recursive: true });
  const deps = Object.fromEntries(dependencies.map((d) => [`@x/${d}`, '1.0.0']));
  writeFileSync(
    join(dir, 'packages', name, 'package.json'),
    JSON.stringify({ name: `@x/${name}`, version: '1.0.0', private: isPrivate, dependencies: deps }),
  );
  writeFileSync(join(dir, 'packages', name, 'src', 'index.ts'), 'export {};\n');
}

// A commit on its own branch from main that changes one file; returns what the script answers for the package.
function change(file: string, name = '@x/wallet') {
  git('checkout', '--quiet', '-B', 'change', 'main');
  appendFileSync(join(dir, file), '// changed\n');
  git('commit', '--quiet', '-am', `change ${file}`);
  return run('bash', [SCRIPT, name, 'main']);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr-ci-selected-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ws', private: true, workspaces: ['packages/*'] }));
  writeFileSync(join(dir, 'lerna.json'), JSON.stringify({ version: 'independent' }));
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n.nx\n');
  writeFileSync(join(dir, 'README.md'), 'workspace\n');
  pkg('core');
  pkg('waystone');
  pkg('other');
  pkg('wallet', ['core', 'waystone']);
  // a private package as `lerna run` selects it, though `lerna ls` without --all leaves it out
  pkg('vault', ['core'], true);
  // the Lerna of this repository
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  git('init', '--quiet', '--initial-branch=main');
  git('add', '.');
  git('commit', '--quiet', '-m', 'start');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('pr-ci-selected.sh', () => {
  it('selects the wallet when a package it depends on changed', () => {
    for (const file of ['packages/core/src/index.ts', 'packages/waystone/src/index.ts']) {
      const done = change(file);
      expect([file, done.code]).toEqual([file, 0]);
      expect(done.output).toContain('@x/wallet is selected');
    }
  });

  it('selects the wallet when it changed itself', () => {
    expect(change('packages/wallet/src/index.ts').code).toBe(0);
  });

  it('does not select the wallet for an unrelated package or a change outside the packages', () => {
    for (const file of ['packages/other/src/index.ts', 'README.md']) {
      const done = change(file);
      expect([file, done.code]).toEqual([file, 1]);
      expect(done.output).toContain('@x/wallet is not selected');
    }
  });

  it('selects a private package as `lerna run --since` does', () => {
    for (const file of ['packages/core/src/index.ts', 'packages/vault/src/index.ts']) {
      const done = change(file, '@x/vault');
      expect([file, done.code]).toEqual([file, 0]);
      expect(done.output).toContain('@x/vault is selected');
    }
    expect(change('packages/waystone/src/index.ts', '@x/vault').code).toBe(1);
    // a change of the private package selects nothing else
    expect(change('packages/vault/src/index.ts').code).toBe(1);
  });

  it('fails, never "not selected", when Lerna fails or it is called wrongly', () => {
    git('checkout', '--quiet', 'main');
    const done = run('bash', [SCRIPT, '@x/wallet', 'no-such-ref']);
    expect(done.code).toBe(2);
    expect(done.output).toContain('::error::lerna ls --all --since no-such-ref failed');
    expect(run('bash', [SCRIPT, '@x/wallet']).code).toBe(2);
  });
});

describe('the reduced run of the part wallet in pr.yaml', () => {
  const doc = load(readFileSync(join(ROOT, '.github', 'workflows', 'pr.yaml'), 'utf8')) as any;
  const step = doc.jobs.wallet.steps.find((s: { name?: string }) => s.name === 'Run tests');

  it('decides with the script, tests on 0, ends green on 1 and fails on anything else', () => {
    const text = step.run as string;
    expect(text).toContain('set -euo pipefail');
    expect(text).toContain('bash scripts/pr-ci-selected.sh @dfx.swiss/wallet "origin/$BASE" || rc=$?');
    expect(text).toMatch(/0\) npx lerna run test --scope @dfx\.swiss\/wallet ;;/);
    expect(text).toMatch(/1\) ;;/);
    expect(text).toMatch(/\*\) exit 1 ;;/);
    // never --scope together with --since: Lerna would apply --since to the wallet alone
    expect(text).not.toMatch(/--scope[^\n]*--since/);
  });

  // The part packages runs `lerna run test --ignore @dfx.swiss/wallet --since`; that selects every other package as
  // `--since` alone only while no package depends on the wallet.
  it('has no package that depends on the wallet', () => {
    const packages = join(ROOT, 'packages');
    const dependents = readdirSync(packages).filter((name) => {
      const manifest = JSON.parse(readFileSync(join(packages, name, 'package.json'), 'utf8'));
      const all = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies };
      return '@dfx.swiss/wallet' in all;
    });
    expect(dependents).toEqual([]);
  });
});
