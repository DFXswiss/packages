import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

// `useSparkWallet` takes the device's Spark session as a structural interface (`SparkWalletSession` of
// `@dfx.swiss/core`). This package must not depend on `@dfx.swiss/wallet` and must stay free of the Breez SDK: an app
// that only shows DFX account data must not pull the wallet or its WebAssembly in.
const ROOT = join(__dirname, '..', '..');
const SOURCE = join(ROOT, 'src');
const FORBIDDEN = [/^@dfx\.swiss\/wallet(?:\/|$)/, /^@breeztech\//];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Every module a source text names in an import, export, `import()` or `require`. */
function modulesOf(source: string): string[] {
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g;
  return Array.from(source.matchAll(pattern), (match) => match[2]);
}

function forbidden(modules: string[]): string[] {
  return modules.filter((name) => FORBIDDEN.some((pattern) => pattern.test(name)));
}

describe('@dfx.swiss/react stays independent of the wallet package and the Breez SDK', () => {
  it('finds the modules a source names', () => {
    const source = [
      "import { a } from '@dfx.swiss/core';",
      "import type { B } from '@dfx.swiss/wallet';",
      "import '@breeztech/breez-sdk-spark/web';",
      "export { c } from './c';",
      "const d = await import('@dfx.swiss/wallet/hardware');",
      'const e = require("@breeztech/breez-sdk-spark");',
    ].join('\n');
    expect(modulesOf(source)).toEqual([
      '@dfx.swiss/core',
      '@dfx.swiss/wallet',
      '@breeztech/breez-sdk-spark/web',
      './c',
      '@dfx.swiss/wallet/hardware',
      '@breeztech/breez-sdk-spark',
    ]);
    expect(forbidden(modulesOf(source))).toHaveLength(4);
    expect(forbidden(['@dfx.swiss/wallet-api-client', '@dfx.swiss/core', 'react'])).toEqual([]);
  });

  it('names neither of them in a source file', () => {
    const files = sourceFiles(SOURCE);
    expect(files.map((file) => relative(SOURCE, file))).toEqual(
      expect.arrayContaining(['hooks/spark-wallet.hook.ts', 'spark-wallet/spark-wallet.store.ts']),
    );
    const found = files.flatMap((file) =>
      forbidden(modulesOf(readFileSync(file, 'utf8'))).map((name) => `${relative(SOURCE, file)}: ${name}`),
    );
    expect(found).toEqual([]);
  });

  it('declares neither of them as a dependency of any kind', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
    const declared = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies'].flatMap((field) =>
      Object.keys((manifest[field] as Record<string, string> | undefined) ?? {}),
    );
    expect(declared).toContain('@dfx.swiss/core');
    expect(forbidden(declared)).toEqual([]);
  });
});
