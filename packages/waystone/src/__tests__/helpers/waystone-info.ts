import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The files copied from waystoneinfo/waystone.info, which defines the standard. `scripts/waystone-info.mjs` writes them
 * and the manifest, which names their commit.
 */
export const FIXTURES = join(__dirname, '../fixtures');

const json = (name: string) => JSON.parse(readFileSync(join(FIXTURES, 'waystone.info', name), 'utf8'));

export interface WaystoneInfoManifest {
  repository: string;
  commit: string;
  files: { source: string; copy: string; sha256: string }[];
}

export interface WaystoneInfoCases {
  network: string;
  rulesVersion: number;
  nodeErrors: Record<string, string>;
  cases: {
    id: string;
    group: string;
    rule: string;
    /** `valid`, or the id in `nodeErrors` of the rule input `input` breaks. */
    expect: string;
    input: number;
    tx: string;
    prevouts: { amountSats: number; scriptPubKey: string }[];
  }[];
}

export const manifest = (): WaystoneInfoManifest => json('manifest.json');
/** The machine-readable definition of the standard, `harness/sources.json`. */
export const standard = () => json('sources.json');
export const cases = (): WaystoneInfoCases => json('wayscript-cases.json');
