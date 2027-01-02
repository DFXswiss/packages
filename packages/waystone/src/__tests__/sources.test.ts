import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { SHRINCS_C_SOURCE, SHRINCS_SPEC, WAYSTONE_SPECS, WAYSTONE_UNSUPPORTED } from '../index';

const VENDOR = join(__dirname, '../../shrincs/vendor/shrincs-c');
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

// waystone-info.test.ts compares the commits with the definition of the standard.
describe('sources', () => {
  it('links to the definition of the standard in the README, which names no commit of its own', () => {
    const readme = readFileSync(join(__dirname, '../../README.md'), 'utf8');
    expect(readme).toContain('https://waystone.info/standard/');
    expect(readme).not.toMatch(/\b[0-9a-f]{40}\b/);
  });

  it('names the same commits in the links of SHRINCS_SPEC', () => {
    const { repository, commit } = SHRINCS_C_SOURCE;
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
