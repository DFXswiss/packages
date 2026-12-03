import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/**
 * Release consistency of the workspace (CONTRIBUTING.md, "Versioning & releases"). Versions and the ranges between
 * the packages are written by `lerna version`, and by hand when a release is recorded by hand (#272, #288). Whoever
 * writes them, the manifests and `package-lock.json` must agree:
 *
 * - every dependency on another package of this workspace names the current version of that package, as `lerna
 *   version` writes it (`^1.2.3`, `~1.2.3` or `1.2.3`), so no package is built or published against an older one;
 * - a released (non-prerelease) package does not depend on a prerelease of another one;
 * - `package-lock.json` has the same name, version and internal ranges for every workspace package.
 *
 * The check reads the whole workspace, so it also guards core and react. PR CI runs this file in every run, also a
 * reduced one, right after `npm install`, and fails first when `npm install` had to rewrite `package-lock.json`: it
 * does so for a stale lockfile, which this test would then no longer see.
 */

const ROOT = join(__dirname, '..', '..', '..', '..');
const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
/** The fields that reach a consumer of the published package. */
const SHIPPED = ['dependencies', 'peerDependencies', 'optionalDependencies'];

interface Manifest {
  name: string;
  version: string;
  [field: string]: unknown;
}

interface Workspace {
  dir: string;
  manifest: Manifest;
}

const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

const isPrerelease = (version: string) => /^\d+\.\d+\.\d+-/.test(version);

function workspaces(): Workspace[] {
  return readdirSync(join(ROOT, 'packages'))
    .filter((dir) => existsSync(join(ROOT, 'packages', dir, 'package.json')))
    .sort()
    .map((dir) => ({ dir: `packages/${dir}`, manifest: readJson(join(ROOT, 'packages', dir, 'package.json')) }));
}

/** The dependencies of `manifest` on packages of the workspace, per field. */
function internalRanges(manifest: Record<string, unknown>, names: Set<string>): [string, string, string][] {
  return FIELDS.flatMap((field) =>
    Object.entries((manifest[field] as Record<string, string>) ?? {})
      .filter(([name]) => names.has(name))
      .map(([name, range]): [string, string, string] => [field, name, range]),
  );
}

/** Problems of the internal ranges: each must name the current version of its package. */
function rangeProblems(packages: Workspace[]): string[] {
  const versions = new Map(packages.map(({ manifest }) => [manifest.name, manifest.version]));
  const names = new Set(versions.keys());
  return packages.flatMap(({ dir, manifest }) =>
    internalRanges(manifest, names).flatMap(([field, name, range]) => {
      const version = versions.get(name);
      const problems: string[] = [];
      if (![version, `^${version}`, `~${version}`].includes(range)) {
        problems.push(`${dir}/package.json ${field} ${name}: ${range} does not name the current version ${version}`);
      }
      if (SHIPPED.includes(field) && !isPrerelease(manifest.version) && isPrerelease(version)) {
        problems.push(`${dir}/package.json: release ${manifest.version} ${field} on prerelease ${name}@${version}`);
      }
      return problems;
    }),
  );
}

/** Problems of `package-lock.json`: each workspace package must appear there as in its manifest. */
function lockProblems(packages: Workspace[], lock: { packages?: Record<string, Record<string, unknown>> }): string[] {
  const names = new Set(packages.map(({ manifest }) => manifest.name));
  return packages.flatMap(({ dir, manifest }) => {
    const locked = lock.packages?.[dir];
    if (!locked) return [`package-lock.json: no entry for ${dir}`];
    const problems: string[] = [];
    for (const key of ['name', 'version']) {
      if (locked[key] !== manifest[key]) {
        problems.push(`package-lock.json ${dir} ${key}: ${locked[key]} but package.json has ${manifest[key]}`);
      }
    }
    const want = internalRanges(manifest, names)
      .map((entry) => entry.join(' '))
      .sort();
    const have = internalRanges(locked, names)
      .map((entry) => entry.join(' '))
      .sort();
    if (JSON.stringify(want) !== JSON.stringify(have)) {
      problems.push(
        `package-lock.json ${dir} internal ranges: [${have.join(', ')}] but package.json has [${want.join(', ')}]`,
      );
    }
    return problems;
  });
}

describe('workspace manifests', () => {
  const packages = workspaces();

  it('reads the published packages and their internal dependencies', () => {
    const names = packages.map(({ manifest }) => manifest.name);
    expect(names).toEqual(expect.arrayContaining(['@dfx.swiss/core', '@dfx.swiss/react', '@dfx.swiss/wallet']));
    const wallet = packages.find(({ manifest }) => manifest.name === '@dfx.swiss/wallet');
    expect(internalRanges(wallet.manifest, new Set(names)).map(([, name]) => name)).toContain('@dfx.swiss/core');
  });

  it('names the current version of every internal dependency', () => {
    expect(rangeProblems(packages)).toEqual([]);
  });

  it('keeps package-lock.json in line with the manifests', () => {
    expect(lockProblems(packages, readJson(join(ROOT, 'package-lock.json')))).toEqual([]);
  });
});

describe('workspace manifest checks', () => {
  const core = (version: string): Workspace => ({
    dir: 'packages/core',
    manifest: { name: '@dfx.swiss/core', version },
  });
  const react = (version: string, field: string, range: string): Workspace => ({
    dir: 'packages/react',
    manifest: { name: '@dfx.swiss/react', version, [field]: { '@dfx.swiss/core': range, other: '^1.0.0' } },
  });

  it.each(['^0.10.0', '~0.10.0', '0.10.0'])('accepts %s for core 0.10.0', (range) => {
    expect(rangeProblems([core('0.10.0'), react('1.11.0', 'dependencies', range)])).toEqual([]);
  });

  it.each([
    ['an older version', '1.11.0', '^0.9.0', '0.10.0'],
    ['the earlier prerelease', '1.11.0-beta.0', '^0.10.0-beta.0', '0.10.0-beta.1'],
    ['a newer version', '1.11.0', '^0.11.0', '0.10.0'],
    ['a wider range', '1.11.0', '>=0.10.0', '0.10.0'],
  ])('refuses a range on %s', (_case, reactVersion, range, coreVersion) => {
    expect(rangeProblems([core(coreVersion), react(reactVersion, 'dependencies', range)])).toEqual([
      `packages/react/package.json dependencies @dfx.swiss/core: ${range} does not name the current version ${coreVersion}`,
    ]);
  });

  it('refuses a release that depends on a prerelease, but not as a dev dependency', () => {
    expect(rangeProblems([core('0.11.0-beta.0'), react('1.11.0', 'peerDependencies', '^0.11.0-beta.0')])).toEqual([
      'packages/react/package.json: release 1.11.0 peerDependencies on prerelease @dfx.swiss/core@0.11.0-beta.0',
    ]);
    expect(rangeProblems([core('0.11.0-beta.0'), react('1.11.0', 'devDependencies', '^0.11.0-beta.0')])).toEqual([]);
    expect(rangeProblems([core('0.11.0-beta.0'), react('1.11.1-beta.0', 'dependencies', '^0.11.0-beta.0')])).toEqual(
      [],
    );
  });

  it('compares package-lock.json with the manifests', () => {
    const packages = [core('0.10.0'), react('1.11.0', 'dependencies', '^0.10.0')];
    const locked = (coreVersion: string, range: string) => ({
      packages: {
        'packages/core': { name: '@dfx.swiss/core', version: coreVersion },
        'packages/react': { name: '@dfx.swiss/react', version: '1.11.0', dependencies: { '@dfx.swiss/core': range } },
      },
    });
    expect(lockProblems(packages, locked('0.10.0', '^0.10.0'))).toEqual([]);
    expect(lockProblems(packages, locked('0.10.0-beta.1', '^0.10.0-beta.1'))).toEqual([
      'package-lock.json packages/core version: 0.10.0-beta.1 but package.json has 0.10.0',
      'package-lock.json packages/react internal ranges: [dependencies @dfx.swiss/core ^0.10.0-beta.1] but package.json has [dependencies @dfx.swiss/core ^0.10.0]',
    ]);
    expect(lockProblems(packages, { packages: {} })).toEqual([
      'package-lock.json: no entry for packages/core',
      'package-lock.json: no entry for packages/react',
    ]);
  });
});
