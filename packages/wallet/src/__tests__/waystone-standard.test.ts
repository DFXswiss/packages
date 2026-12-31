import { readFileSync } from 'fs';
import { join } from 'path';
import { WAYSTONE_RULES_VERSION } from '../index';

/** The definition of the standard by waystoneinfo/waystone.info, as `@dfx.swiss/waystone` pins it for its tests. */
const DEFINITION = join(__dirname, '../../../waystone/src/__tests__/fixtures/waystone.info/sources.json');

describe('the Waystone standard of waystone.info', () => {
  it('has the rules version the wallets follow', () => {
    expect(WAYSTONE_RULES_VERSION).toBe(JSON.parse(readFileSync(DEFINITION, 'utf8')).rulesVersion);
  });
});
