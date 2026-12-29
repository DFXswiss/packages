import * as path from 'path';
import * as ts from 'typescript';

// What an app compiles against: the type of `beforeSign` on both forms of `BitcoinSend`. The other tests are only
// transpiled, so this one runs the type checker itself on a consumer file that exists in memory only.

const ROOT = path.join(__dirname, '../../../..');
const CONSUMER = path.join(__dirname, 'before-sign-consumer.ts');
const HEAD = `
  import type { WalletApi } from '@dfx.swiss/core';
  import type { BitcoinAccountKeys, KeyRing } from '../derivation/keyring';
  import type { BitcoinPsbtSigner } from '../signing/psbt-signer';
  import { BitcoinSend } from '../session/bitcoin-send';
  import type { BeforeSignAccountCheck, BeforeSignCheck } from '../session/bitcoin-send';
  declare const api: WalletApi;
  declare const keys: KeyRing;
  declare const account: BitcoinAccountKeys;
  declare const signer: BitcoinPsbtSigner;
`;
const OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  esModuleInterop: true,
  target: ts.ScriptTarget.ES2020,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  lib: ['lib.dom.d.ts', 'lib.dom.iterable.d.ts', 'lib.es2022.d.ts'],
  types: [],
  baseUrl: ROOT,
  paths: {
    '@dfx.swiss/core': ['packages/core/src/index.ts'],
    '@dfx.swiss/waystone': ['packages/waystone/src/index.ts'],
  },
};

/** The messages of the type checker for each consumer source, on top of {@link HEAD}. */
function errorsOf(sources: string[]): string[][] {
  let previous: ts.Program | undefined;
  return sources.map((source) => {
    const host = ts.createCompilerHost(OPTIONS);
    const { fileExists, getSourceFile } = host;
    host.fileExists = (file) => path.resolve(file) === CONSUMER || fileExists(file);
    host.getSourceFile = (file, languageVersion, ...rest) =>
      path.resolve(file) === CONSUMER
        ? ts.createSourceFile(file, HEAD + source, languageVersion)
        : (previous?.getSourceFile(file) ?? getSourceFile(file, languageVersion, ...rest));
    const program = ts.createProgram([CONSUMER], OPTIONS, host);
    previous = program;
    const file = program.getSourceFile(CONSUMER);
    return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map(({ messageText }) =>
      ts.flattenDiagnosticMessageText(messageText, '\n'),
    );
  });
}

it('keeps the check of an app that signs with keys, and gives a signer its own payment', () => {
  const NARROWS = `(prepared) => !('request' in prepared) || prepared.request.addresses.length > 0`;
  const [declared, inline, signerForm, ...wrong] = errorsOf([
    `const check: BeforeSignCheck = ${NARROWS};
     new BitcoinSend({ api, keys, beforeSign: check });`,
    `new BitcoinSend({ api, keys, beforeSign: ${NARROWS} });
     new BitcoinSend({ api: api, keys: keys, beforeSign: async (prepared) => prepared.prepare.txid !== '' });`,
    `const check: BeforeSignAccountCheck = ({ request }) => request.importId !== '';
     new BitcoinSend({ api, account, signer, beforeSign: check });
     new BitcoinSend({ api, account, signer, beforeSign: (prepared) => prepared.request.importId !== '' });`,
    // The types are really read: neither form has the request of the other one.
    `const check: BeforeSignCheck = (prepared) => 'request' in prepared && prepared.request.importId !== '';`,
    `const check: BeforeSignAccountCheck = ({ request }) => request.addresses.length > 0;`,
  ]);
  expect(declared).toEqual([]);
  expect(inline).toEqual([]);
  expect(signerForm).toEqual([]);
  expect(wrong).toEqual([
    [expect.stringContaining("Property 'importId' does not exist")],
    [expect.stringContaining("Property 'addresses' does not exist")],
  ]);
}, 60_000);
