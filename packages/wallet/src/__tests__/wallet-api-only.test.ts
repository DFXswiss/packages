import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import * as ts from 'typescript';

// Wallet client rule (packages/wallet/README.md, "Wallet client rule"): the passkey wallet talks to wallet-api only. No source file
// of @dfx.swiss/wallet may call another service itself: no network global (fetch, WebSocket, ...), no network module,
// no third-party SDK that opens its own connections (Breez/Spark, WalletConnect), and no DFX API client other than
// WalletApi of @dfx.swiss/core (ChainApi, WalletDataApi, EsploraApi, PasskeyApi, DfxApiClient, ...). Every wallet
// call goes through WalletApi, which @dfx.swiss/core checks to address only `<api>/v1/wallet/`.

const SRC = join(__dirname, '..');
const CORE_CLIENTS = join(__dirname, '../../../core/src/client');

const NETWORK_GLOBALS = new Set(['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource', 'sendBeacon']);

const NETWORK_MODULES: RegExp[] = [
  /^(node:)?(http|https|http2|net|tls|dgram|dns)(\/|$)/,
  /^(axios|undici|node-fetch|cross-fetch|isomorphic-fetch|ky|got|ws|isomorphic-ws|socket\.io-client)(\/|$)/,
  /^(ethers|viem|web3)(\/|$)/,
  /^@breeztech\//,
  /^@(reown|walletconnect)\//,
];

/** Every client class of @dfx.swiss/core except WalletApi and its transport: they address other DFX API routes. */
export function otherDfxClients(): Set<string> {
  const names = readdirSync(CORE_CLIENTS)
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) =>
      [...readFileSync(join(CORE_CLIENTS, file), 'utf8').matchAll(/^export class (\w+)/gm)].map((match) => match[1]),
    );
  return new Set(names.filter((name) => name !== 'WalletApi' && name !== 'DfxHttpClient'));
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

export function findViolations(file: string, text: string, dfxClients: Set<string>): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  const report = (node: ts.Node, finding: string) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push(`${file}:${line + 1}: ${finding}`);
  };
  const checkModule = (node: ts.Node, specifier: ts.Expression | undefined) => {
    if (
      specifier &&
      ts.isStringLiteralLike(specifier) &&
      NETWORK_MODULES.some((pattern) => pattern.test(specifier.text))
    ) {
      report(node, `imports '${specifier.text}', which opens its own connections`);
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) checkModule(node, node.moduleSpecifier);
      const bindings = node.importClause?.namedBindings;
      if (ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === '@dfx.swiss/core' && bindings) {
        if (ts.isNamedImports(bindings)) {
          bindings.elements
            .map((element) => (element.propertyName ?? element.name).text)
            .filter((name) => dfxClients.has(name))
            .forEach((name) => report(node, `uses the DFX API client ${name} instead of WalletApi`));
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) checkModule(node, node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isRequire || node.expression.kind === ts.SyntaxKind.ImportKeyword) checkModule(node, node.arguments[0]);
    }
    if (ts.isIdentifier(node) && NETWORK_GLOBALS.has(node.text) && isGlobalReference(node)) {
      report(node, `uses the network global ${node.text}`);
    }
    if (ts.isPropertyAccessExpression(node) && NETWORK_GLOBALS.has(node.name.text)) {
      // `globalThis.fetch`, also through a cast: `(globalThis as { fetch?: FetchLike }).fetch`.
      const owner = unwrap(node.expression);
      if (ts.isIdentifier(owner) && ['globalThis', 'window', 'self', 'navigator'].includes(owner.text)) {
        report(node, `uses the network global ${owner.text}.${node.name.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isTypeAssertionExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isGlobalReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  return !(ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent) || ts.isQualifiedName(parent));
}

describe('wallet client rule: @dfx.swiss/wallet talks to wallet-api only', () => {
  it('has no source file that calls another service itself', () => {
    const clients = otherDfxClients();
    const violations = sourceFiles(SRC).flatMap((path) =>
      findViolations(relative(SRC, path).split(sep).join('/'), readFileSync(path, 'utf8'), clients),
    );
    expect(violations).toEqual([]);
  });

  it('knows the other DFX API clients of @dfx.swiss/core', () => {
    const clients = otherDfxClients();
    expect(clients.has('WalletDataApi')).toBe(true);
    expect(clients.has('ChainApi')).toBe(true);
    expect(clients.has('WalletApi')).toBe(false);
  });

  it.each([
    ["import { request } from 'https';", "a.ts:1: imports 'https', which opens its own connections"],
    ["import axios from 'axios';", "a.ts:1: imports 'axios', which opens its own connections"],
    [
      "const sdk = await import('@breeztech/breez-sdk-spark');",
      "a.ts:1: imports '@breeztech/breez-sdk-spark', which opens its own connections",
    ],
    [
      "import type { WalletDataApi } from '@dfx.swiss/core';",
      'a.ts:1: uses the DFX API client WalletDataApi instead of WalletApi',
    ],
    [
      "import { ChainApi as Chains } from '@dfx.swiss/core';",
      'a.ts:1: uses the DFX API client ChainApi instead of WalletApi',
    ],
    ['await fetch(url);', 'a.ts:1: uses the network global fetch'],
    ['globalThis.fetch.bind(globalThis);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['const f = (globalThis as { fetch?: F }).fetch;', 'a.ts:1: uses the network global globalThis.fetch'],
    ['new WebSocket(url);', 'a.ts:1: uses the network global WebSocket'],
    ['navigator.sendBeacon(url, body);', 'a.ts:1: uses the network global navigator.sendBeacon'],
  ])('reports %s', (text, violation) => {
    expect(findViolations('a.ts', text, otherDfxClients())).toContain(violation);
  });

  it.each([
    "import type { WalletApi, WalletBitcoinPrepare } from '@dfx.swiss/core';",
    "import { ApiException } from '@dfx.swiss/core';",
    'const options = { fetch: undefined };',
    'this.deps.api.fetch(url);',
    "import { sha256 } from '@noble/hashes/sha2';",
  ])('accepts %s', (text) => {
    expect(findViolations('a.ts', text, otherDfxClients())).toEqual([]);
  });
});
