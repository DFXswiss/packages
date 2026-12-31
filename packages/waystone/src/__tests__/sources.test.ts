import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { SHRINCS_C_SOURCE, SHRINCS_SPEC, WAYSTONE_SPECS, WAYSTONE_UNSUPPORTED } from '../index';

const VENDOR = join(__dirname, '../../shrincs/vendor/shrincs-c');
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

describe('pinned sources', () => {
  it('names a full commit for every draft', () => {
    for (const spec of Object.values(WAYSTONE_SPECS)) expect(spec.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('follows the same drafts as the copied node, explorer and site', () => {
    const { drafts, rulesVersion } = JSON.parse(readFileSync(join(__dirname, '../../harness/sources.json'), 'utf8'));
    expect(rulesVersion).toBe(3);
    const { waystone, wayscript, secp521r1, shrincs } = WAYSTONE_SPECS;
    for (const [name, spec] of Object.entries({ waystone, wayscript, secp521r1_schnorr: secp521r1, shrincs }))
      expect(drafts[name]).toMatchObject({ repository: spec.repository, commit: spec.commit, file: spec.path });
    expect(Object.keys(drafts)).toHaveLength(4);
  });

  it('names the same commits in the README and in the links of SHRINCS_SPEC', () => {
    const readme = readFileSync(join(__dirname, '../../README.md'), 'utf8');
    const rows = [...readme.matchAll(/^\|[^|]+\| `([^`]+)@([^`]+)` +\| `([^`]+)` +\|$/gm)].map((row) => row.slice(1));
    const pinned = Object.values(WAYSTONE_SPECS).map((spec) => [spec.repository, spec.commit, spec.path]);
    expect(rows.sort()).toEqual(pinned.sort());
    const { repository, commit } = SHRINCS_C_SOURCE;
    expect(readme).toContain(`shrincs-c of 21 Fruits at\n\`${commit}\``);
    const bip = WAYSTONE_SPECS.shrincs;
    expect(SHRINCS_SPEC.implementation).toBe(`https://github.com/${repository}/tree/${commit}`);
    expect(SHRINCS_SPEC.reference).toContain(`/${bip.repository}/blob/${bip.commit}/`);
  });

  it('says what it does not do', () => {
    expect(WAYSTONE_UNSUPPORTED.map(({ part }) => part)).toEqual(['consensus', 'statefulSigning']);
    expect(WAYSTONE_UNSUPPORTED[0].reason).toContain('not active on any Bitcoin network');
  });

  it('pins every vendored file of shrincs-c, and nothing else is there', () => {
    expect(readdirSync(VENDOR).sort()).toEqual(Object.keys(SHRINCS_C_SOURCE.files).sort());
    for (const [name, digest] of Object.entries(SHRINCS_C_SOURCE.files))
      expect(sha256(join(VENDOR, name))).toBe(digest);
  });

  it('builds the WebAssembly module from the pinned commit', () => {
    const script = readFileSync(join(__dirname, '../../shrincs/build-wasm.sh'), 'utf8');
    for (const digest of Object.values(SHRINCS_C_SOURCE.files)) expect(script).toContain(digest);
  });
});
