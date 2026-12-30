import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import * as ts from 'typescript';

// Wallet client rule (packages/wallet/README.md, "Wallet client rule"): the passkey wallet talks to wallet-api only. No source file
// of @dfx.swiss/wallet may call another service itself: no network global (fetch, WebSocket, ...), no network module,
// no third-party SDK that opens its own connections (Breez/Spark, WalletConnect), and no DFX API client other than
// WalletApi of @dfx.swiss/core (ChainApi, WalletDataApi, EsploraApi, PasskeyApi, DfxApiClient, ...). Every wallet
// call goes through WalletApi, which @dfx.swiss/core checks to address only `<api>/v1/wallet/`. There is no exception
// for Spark: the Breez SDK loader is reported like any other SDK with its own connections.

const SRC = join(__dirname, '..');
const CORE_CLIENTS = join(__dirname, '../../../core/src/client');

const NETWORK_GLOBALS = new Set([
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'EventSource',
  'sendBeacon',
  'WebTransport',
  'RTCPeerConnection',
  'WebSocketStream',
  'fetchLater',
  // Loading from a URL: images, workers, service workers, the cache API.
  'Image',
  'Worker',
  'SharedWorker',
  'importScripts',
  'serviceWorker',
  'caches',
]);

/** Globals that run code given as a string, which the check cannot read. */
const CODE_GLOBALS = new Set(['eval', 'Function']);

/** Timers that run their first argument as code when it is a string. */
const TIMER_GLOBALS = new Set(['setTimeout', 'setInterval']);

/** A module specifier with a URL scheme (`https:`, `data:`, `blob:`); `node:` names a built-in module. */
const URL_SPECIFIER = /^(?!node:)[a-z][a-z0-9+.-]*:/i;

const NETWORK_MODULES: RegExp[] = [
  /^(node:)?(http|https|http2|net|tls|dgram|dns)(\/|$)/,
  /^(axios|undici|node-fetch|cross-fetch|isomorphic-fetch|ky|got|ws|isomorphic-ws|socket\.io-client)(\/|$)/,
  /^(ethers|viem|web3)(\/|$)/,
  /^@breeztech\//,
  /^@(reown|walletconnect)\//,
  // Hardware wallet SDKs: device transports, and Trezor Connect also Trezor's own page or Suite.
  /^@ledgerhq\//,
  /^ledger-bitcoin(\/|$)/,
  /^@trezor\//,
  /^@bitboxswiss\//,
  /^bitbox-api(\/|$)/,
];

/**
 * The one extension of the rule (CONTRIBUTING.md and README, "Wallet client rule" and "Hardware wallets"): the device
 * transport of the hardware signers. Exactly these findings are not violations: each module of `hardware/sdk/` loads
 * exactly its one SDK (one module per SDK, so an app bundles only the SDKs of the signers it imports). Every other
 * finding in `src/hardware/` (a network global, another module, a DFX API client) counts as before, and so does an
 * import of these modules anywhere else, also in another `hardware/sdk/` module. Wallet data still comes only from
 * wallet-api. An entry that is not found fails the test, so the list holds only what is used; it lists files of
 * `src/hardware/` only.
 */
export const HARDWARE_TRANSPORT_EXEMPTIONS: ReadonlyArray<readonly [file: string, module: string]> = [
  ['hardware/sdk/ledger-webhid.ts', '@ledgerhq/hw-transport-webhid'],
  ['hardware/sdk/ledger-webble.ts', '@ledgerhq/hw-transport-web-ble'],
  ['hardware/sdk/ledger-app.ts', 'ledger-bitcoin'],
  ['hardware/sdk/trezor-connect.ts', '@trezor/connect-web'],
  ['hardware/sdk/bitbox.ts', '@bitboxswiss/bitbox-api'],
];

const HARDWARE_TRANSPORT = /^(hardware\/[^:]+):\d+: imports '([^']+)', which opens its own connections$/;

/** Whether a finding is one of {@link HARDWARE_TRANSPORT_EXEMPTIONS}. */
export function isHardwareTransport(finding: string): boolean {
  const match = HARDWARE_TRANSPORT.exec(finding);
  return Boolean(
    match && HARDWARE_TRANSPORT_EXEMPTIONS.some(([file, module]) => file === match[1] && module === match[2]),
  );
}

/**
 * Every client class of @dfx.swiss/core except WalletApi. They address other DFX API routes; `DfxHttpClient` is one of
 * them, since its `request` reaches any DFX API route and its `requestAbsolute` any URL. The wallet gets its WalletApi
 * from the app and builds no client itself.
 */
export function otherDfxClients(): Set<string> {
  const names = readdirSync(CORE_CLIENTS)
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) =>
      [...readFileSync(join(CORE_CLIENTS, file), 'utf8').matchAll(/^export class (\w+)/gm)].map((match) => match[1]),
    );
  return new Set(names.filter((name) => name !== 'WalletApi'));
}

const CORE = '@dfx.swiss/core';

/** `@dfx.swiss/core` and every subpath of it (`@dfx.swiss/core/dist/...` resolves, the package has no `exports`). */
const CORE_MODULE = /^@dfx\.swiss\/core(\/|$)/;

/** `@dfx.swiss/react` and every subpath: its hooks reach the DFX API; the wallet package uses no React. */
const REACT_MODULE = /^@dfx\.swiss\/react(\/|$)/;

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
    if (!specifier || !ts.isStringLiteralLike(specifier)) return;
    if (URL_SPECIFIER.test(specifier.text)) {
      report(node, `loads the module '${specifier.text}' from a URL`);
    }
    if (NETWORK_MODULES.some((pattern) => pattern.test(specifier.text))) {
      report(node, `imports '${specifier.text}', which opens its own connections`);
    }
    if (REACT_MODULE.test(specifier.text)) {
      report(node, `imports '${specifier.text}', whose hooks reach the DFX API`);
    }
  };

  const isCore = (specifier: ts.Expression | undefined) =>
    Boolean(specifier && ts.isStringLiteralLike(specifier) && CORE_MODULE.test(specifier.text));
  // A type-only use and a value use get different texts, so turning a listed type-only import into a value import on
  // the same line is a new finding, not the listed one.
  const reportClients = (node: ts.Node, names: { name: string; typeOnly: boolean }[]) =>
    names
      .filter(({ name }) => dfxClients.has(name))
      .forEach(({ name, typeOnly }) =>
        report(node, `uses the DFX API client ${typeOnly ? 'type ' : ''}${name} instead of WalletApi`),
      );

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) checkModule(node, node.moduleSpecifier);
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (isCore(node.moduleSpecifier) && clause) {
        if (bindings && ts.isNamedImports(bindings)) {
          reportClients(
            node,
            bindings.elements.map((element) => ({
              name: (element.propertyName ?? element.name).text,
              typeOnly: clause.isTypeOnly || element.isTypeOnly,
            })),
          );
        }
        // A namespace or default import of @dfx.swiss/core reaches every client; type-only ones open nothing.
        if (!clause.isTypeOnly && (clause.name || (bindings && ts.isNamespaceImport(bindings)))) {
          report(node, `imports all of ${CORE}, not only WalletApi`);
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) checkModule(node, node.moduleSpecifier);
      if (isCore(node.moduleSpecifier)) {
        const clause = node.exportClause;
        if (clause && ts.isNamedExports(clause)) {
          reportClients(
            node,
            clause.elements.map((element) => ({
              name: (element.propertyName ?? element.name).text,
              typeOnly: node.isTypeOnly || element.isTypeOnly,
            })),
          );
        } else if (!node.isTypeOnly) {
          report(node, `re-exports all of ${CORE}, not only WalletApi`);
        }
      }
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isRequire || node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = node.arguments[0];
        if (!specifier || !ts.isStringLiteralLike(specifier)) {
          // A computed name (a variable, a template with `${}`) could load any module; it cannot be checked.
          report(node, 'loads a computed module');
        } else {
          checkModule(node, specifier);
          if (isCore(specifier)) report(node, `loads ${CORE} at runtime, not only WalletApi`);
        }
      }
    }
    if (ts.isIdentifier(node) && NETWORK_GLOBALS.has(node.text) && isGlobalReference(node)) {
      report(node, `uses the network global ${node.text}`);
    }
    if (ts.isPropertyAccessExpression(node) && NETWORK_GLOBALS.has(node.name.text)) {
      // `globalThis.fetch`, also through a cast: `(globalThis as { fetch?: FetchLike }).fetch`.
      const owner = globalOwner(node.expression);
      if (owner) report(node, `uses the network global ${owner}.${node.name.text}`);
    }
    if (ts.isPropertyAccessExpression(node) && CODE_GLOBALS.has(node.name.text)) {
      // `globalThis.eval(…)`, `window.Function(…)`.
      const owner = globalOwner(node.expression);
      if (owner) report(node, `runs code from a string with ${owner}.${node.name.text}`);
    }
    if (ts.isElementAccessExpression(node)) {
      // `globalThis['fetch']`; a computed key (`globalThis['Web' + 'Socket']`) could name any global.
      const owner = globalOwner(node.expression);
      const key = node.argumentExpression;
      if (owner && ts.isStringLiteralLike(key)) {
        if (NETWORK_GLOBALS.has(key.text)) report(node, `uses the network global ${owner}.${key.text}`);
        if (CODE_GLOBALS.has(key.text)) report(node, `runs code from a string with ${owner}.${key.text}`);
      } else if (owner && !ts.isNumericLiteral(key)) {
        // A numeric key (`window[0]`, a frame) names no network global.
        report(node, `reads a computed property of ${owner}`);
      }
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      // `import http = require('http')`: refused by the build (module esnext), checked all the same.
      const specifier = node.moduleReference.expression;
      if (!node.isTypeOnly) {
        if (!ts.isStringLiteralLike(specifier)) report(node, 'loads a computed module');
        checkModule(node, specifier);
        if (isCore(specifier)) report(node, `loads ${CORE} at runtime, not only WalletApi`);
      }
    }
    // Reading properties of a global object by destructuring: `const { fetch } = globalThis`, a parameter default,
    // `for (const { fetch } of [globalThis])`, nested patterns, and `({ fetch: f } = globalThis)` in an assignment.
    const checkDestructured = (owner: string, element: ts.Node, key: ts.Node | undefined, rest: boolean) => {
      const name = key && staticKey(key);
      if (rest) report(element, `copies the properties of ${owner}`);
      else if (name === undefined) report(element, `reads a computed property of ${owner}`);
      else if (NETWORK_GLOBALS.has(name)) report(element, `uses the network global ${owner}.${name}`);
      else if (CODE_GLOBALS.has(name)) report(element, `runs code from a string with ${owner}.${name}`);
    };
    if (ts.isObjectBindingPattern(node)) {
      const owner = destructuredOwner(node);
      if (owner) {
        node.elements.forEach((element) =>
          checkDestructured(owner, element, element.propertyName ?? element.name, Boolean(element.dotDotDotToken)),
        );
      }
    }
    // The same in an assignment: `({ fetch: f } = globalThis)`, nested `({ navigator: { sendBeacon: s } } = window)`,
    // from an array `[{ fetch: f }] = [globalThis]`, and `for ({ fetch: f } of [globalThis])`.
    const checkAssigned = (target: ts.Expression, source: ts.Expression | undefined, owner?: string) => {
      const pattern = unwrap(target);
      if (ts.isObjectLiteralExpression(pattern)) {
        const from = owner ?? (source && (globalOwner(source) ?? documentOwner(source)));
        if (!from) return;
        pattern.properties.forEach((property) => {
          const key = property.name && staticKey(property.name);
          // A default (`{ navigator: { sendBeacon: s } = {} }`) does not change what the pattern reads.
          let value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : undefined;
          if (value && ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            value = unwrap(value.left);
          }
          if (key && value && (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value))) {
            // A nested pattern under another global object is followed; under any other key (`{ fetch: { bind } }`,
            // `{ caches: { open } }`) the key itself is what the pattern reads, as in a declaration.
            if (nestedOwnerKey(from, key)) checkAssigned(value, undefined, `${from}.${key}`);
            else checkDestructured(from, property, property.name, false);
            return;
          }
          checkDestructured(from, property, property.name, ts.isSpreadAssignment(property));
        });
      } else if (ts.isArrayLiteralExpression(pattern) && source && ts.isArrayLiteralExpression(unwrap(source))) {
        const values = (unwrap(source) as ts.ArrayLiteralExpression).elements;
        pattern.elements.forEach((element, index) => {
          // A default (`[{ fetch: f } = {}] = [globalThis]`) does not change what the element reads.
          const target =
            ts.isBinaryExpression(element) && element.operatorToken.kind === ts.SyntaxKind.EqualsToken
              ? element.left
              : element;
          if (values[index]) checkAssigned(target, values[index]);
        });
      }
    };
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      checkAssigned(node.left, node.right);
    }
    if (ts.isForOfStatement(node) && !ts.isVariableDeclarationList(node.initializer)) {
      const iterated = unwrap(node.expression);
      if (ts.isArrayLiteralExpression(iterated)) {
        iterated.elements.forEach((element) => checkAssigned(node.initializer as ts.Expression, element));
      }
    }
    // Spreading a global object copies its properties: `const g = { ...globalThis }`.
    if (ts.isSpreadAssignment(node) && ts.isObjectLiteralExpression(node.parent)) {
      const owner = globalOwner(node.expression);
      const isPattern =
        ts.isBinaryExpression(node.parent.parent) &&
        node.parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        unwrap(node.parent.parent.left) === node.parent;
      if (owner && !isPattern) report(node, `copies the properties of ${owner}`);
    }
    // Code from a string runs unchecked: `eval` in any use (`(0, eval)(…)`, `const e = eval`), `Function` as a call or
    // constructor, and a timer given a string, also through a global object (`window.setTimeout('…')`).
    if (ts.isIdentifier(node) && node.text === 'eval' && isGlobalReference(node)) {
      report(node, 'runs code from a string with eval');
    }
    if (ts.isIdentifier(node) && node.text === 'Function' && isGlobalReference(node)) {
      // In any use as a value: a call, `new`, `const F = Function`, `Function.call(…)`.
      report(node, 'runs code from a string with Function');
    }
    if (ts.isCallExpression(node) && node.arguments[0]) {
      const callee = unwrap(node.expression);
      const timer = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) && globalOwner(callee.expression)
          ? callee.name.text
          : ts.isElementAccessExpression(callee) && globalOwner(callee.expression)
            ? staticKey(callee.argumentExpression)
            : undefined;
      // A string, a template, a `+` of strings, or a call that returns one (`String(x)`). A variable or a property
      // passed as the callback is not judged: the check cannot tell a function from a string there.
      const first = unwrap(node.arguments[0]);
      const stringy =
        ts.isStringLiteralLike(first) ||
        ts.isTemplateExpression(first) ||
        ts.isTaggedTemplateExpression(first) ||
        (ts.isBinaryExpression(first) && first.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
        ts.isCallExpression(first);
      if (timer && TIMER_GLOBALS.has(timer) && stringy) {
        report(node, `runs code from a string with ${timer}`);
      }
    }
    // `require` other than called directly (`const r = require; r('http')`, `require.cache`) loads modules unchecked,
    // and so do `module.require`, `globalThis.require` and `createRequire`.
    if (ts.isIdentifier(node) && node.text === 'require' && isGlobalReference(node)) {
      const parent = node.parent;
      if (!(ts.isCallExpression(parent) && parent.expression === node)) {
        report(node, 'uses require other than as a direct call');
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'require') {
      const owner = unwrap(node.expression);
      const name = ts.isIdentifier(owner) ? owner.text : undefined;
      if (name === 'module' || globalOwner(node.expression)) report(node, `uses ${node.getText(source)}`);
    }
    // `createRequire` by name, as a property of the module object (`m.createRequire`, `m['createRequire']`) and as an
    // imported name (`import { createRequire as cr } from 'node:module'`).
    if (
      (ts.isIdentifier(node) &&
        node.text === 'createRequire' &&
        (isGlobalReference(node) ||
          (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
          (ts.isImportSpecifier(node.parent) && (node.parent.propertyName ?? node.parent.name) === node))) ||
      (ts.isElementAccessExpression(node) && staticKey(node.argumentExpression) === 'createRequire')
    ) {
      report(node, 'uses createRequire, which loads modules unchecked');
    }
    // Read by destructuring (`const { createRequire: cr } = require('module')`, also in an assignment) or imported
    // under a string name (`import { 'createRequire' as cr } from 'module'`).
    const createRequireKey = (key: ts.Node | undefined) => key !== undefined && staticKey(key) === 'createRequire';
    if (
      (ts.isBindingElement(node) &&
        ts.isObjectBindingPattern(node.parent) &&
        createRequireKey(node.propertyName ?? node.name)) ||
      ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ts.isObjectLiteralExpression(node.parent) &&
        isAssignmentPattern(node.parent) &&
        createRequireKey(node.name)) ||
      (ts.isImportSpecifier(node) &&
        node.propertyName &&
        ts.isStringLiteral(node.propertyName) &&
        createRequireKey(node.propertyName))
    ) {
      report(node, 'uses createRequire, which loads modules unchecked');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

/**
 * Whether an object or array literal is (part of) the target of an assignment: the left of `=`, the target of a
 * `for … of`, nested in such a target, also behind a default (`{ a: { createRequire: cr } = {} }`).
 */
function isAssignmentPattern(node: ts.Expression): boolean {
  let current: ts.Node = node;
  for (;;) {
    const parent: ts.Node = current.parent;
    if (ts.isParenthesizedExpression(parent)) {
      current = parent;
    } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (parent.left !== current) return false;
      // The left of `=` is a target; a `=` inside a pattern is a default, so go on from there.
      const above = parent.parent;
      if (ts.isPropertyAssignment(above) || ts.isArrayLiteralExpression(above)) current = parent;
      else return true;
    } else if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
      return parent.initializer === current;
    } else if (ts.isPropertyAssignment(parent) && parent.initializer === current) {
      current = parent.parent;
    } else if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) {
      current = ts.isSpreadElement(parent) ? parent.parent : parent;
    } else {
      return false;
    }
  }
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken)
  ) {
    // `(0, globalThis)` evaluates to its last operand.
    current = ts.isBinaryExpression(current) ? current.right : current.expression;
  }
  return current;
}

/** The built-in names of the global object (and its `navigator`), in the browser and in Node.js. */
const GLOBAL_OWNERS = ['globalThis', 'window', 'self', 'navigator', 'global', 'top', 'parent', 'frames', 'opener'];

/** Whether the property `key` of the object `outer` is again a global object (or the `document` leading to one). */
function nestedOwnerKey(outer: string, key: string): boolean {
  if (key === 'defaultView') return outer === 'document' || outer.endsWith('.document');
  return GLOBAL_OWNERS.includes(key) || /^\d+$/.test(key) || (key === 'document' && !outer.endsWith('document'));
}

/** `document`, also reached through a global object (`window.document`). */
function documentOwner(expression: ts.Expression): string | undefined {
  const owner = unwrap(expression);
  if (ts.isIdentifier(owner)) return owner.text === 'document' ? 'document' : undefined;
  const key = ts.isPropertyAccessExpression(owner)
    ? owner.name.text
    : ts.isElementAccessExpression(owner)
      ? staticKey(owner.argumentExpression)
      : undefined;
  const outer = key === 'document' ? globalOwner((owner as ts.PropertyAccessExpression).expression) : undefined;
  return outer ? `${outer}.document` : undefined;
}

/** The text of a property key that is written out (`fetch`, `'fetch'`, `['fetch']`), or undefined when computed. */
function staticKey(key: ts.Node): string | undefined {
  // `[name]` is a variable; only a literal inside brackets is written out.
  const literal = ts.isComputedPropertyName(key) ? key.expression : undefined;
  if (literal) return ts.isStringLiteralLike(literal) || ts.isNumericLiteral(literal) ? literal.text : undefined;
  return ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) ? key.text : undefined;
}

/**
 * The name of the global object `expression` is (through parentheses, casts, `!`, `satisfies` and `(0, x)`), also
 * reached through another global object (`window.navigator`, `globalThis['window']`, a frame `window[0]`,
 * `window.document.defaultView`), or undefined.
 */
function globalOwner(expression: ts.Expression): string | undefined {
  const owner = unwrap(expression);
  if (ts.isIdentifier(owner)) return GLOBAL_OWNERS.includes(owner.text) ? owner.text : undefined;
  if (!ts.isPropertyAccessExpression(owner) && !ts.isElementAccessExpression(owner)) return undefined;
  const argument = ts.isElementAccessExpression(owner) ? owner.argumentExpression : undefined;
  const name = ts.isPropertyAccessExpression(owner) ? owner.name.text : staticKey(argument as ts.Expression);
  if (name === 'defaultView') {
    const document = documentOwner(owner.expression);
    return document ? `${document}.defaultView` : undefined;
  }
  const outer = globalOwner(owner.expression);
  // A frame: `window[0]`, also `window['0']`.
  if (outer && argument && (ts.isNumericLiteral(argument) || /^\d+$/.test(name ?? ''))) {
    return `${outer}[${name ?? (argument as ts.NumericLiteral).text}]`;
  }
  return outer && name && GLOBAL_OWNERS.includes(name) ? `${outer}.${name}` : undefined;
}

/**
 * The array literals an array pattern may destructure: the initializer of its declaration or parameter, the matching
 * element of the arrays an outer array pattern destructures, or every element of the array a `for … of` iterates.
 */
function arraySources(pattern: ts.ArrayBindingPattern): ts.ArrayLiteralExpression[] {
  const parent = pattern.parent;
  let sources: ts.Expression[] = [];
  if (ts.isBindingElement(parent) && ts.isArrayBindingPattern(parent.parent)) {
    // `const [[{ fetch }] = []] = [[globalThis]]`: the outer arrays, and the default as one more place to look.
    const index = parent.parent.elements.indexOf(parent);
    sources = arraySources(parent.parent).flatMap((array) => (array.elements[index] ? [array.elements[index]] : []));
    if (parent.initializer) sources.push(parent.initializer);
  } else if (
    (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) &&
    parent.initializer
  ) {
    sources = [parent.initializer];
  } else if (ts.isVariableDeclaration(parent) && ts.isVariableDeclarationList(parent.parent)) {
    // `for (const [{ fetch }] of [[a], [globalThis]])`: every element of the iterated array is a candidate.
    const loop = parent.parent.parent;
    const iterated = loop && ts.isForOfStatement(loop) ? unwrap(loop.expression) : undefined;
    sources = iterated && ts.isArrayLiteralExpression(iterated) ? [...iterated.elements] : [];
  }
  return sources
    .map((source) => unwrap(source))
    .filter((array): array is ts.ArrayLiteralExpression => ts.isArrayLiteralExpression(array));
}

/**
 * The global object a destructuring pattern reads from: its initializer, the matching element of an array initializer,
 * the elements of an array a `for … of` iterates, or a global object one level up (`{ navigator: { sendBeacon } }`).
 */
function destructuredOwner(pattern: ts.BindingPattern): string | undefined {
  const parent = pattern.parent;
  if (
    (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) &&
    parent.initializer
  ) {
    const owner = globalOwner(parent.initializer) ?? documentOwner(parent.initializer);
    if (owner) return owner;
  }
  if (ts.isBindingElement(parent)) {
    const outerPattern = parent.parent;
    if (ts.isObjectBindingPattern(outerPattern)) {
      // `const { navigator: { sendBeacon } } = window`, `const { defaultView: { fetch } } = document`
      const outer = destructuredOwner(outerPattern);
      const key = staticKey(parent.propertyName ?? parent.name);
      return outer && key && nestedOwnerKey(outer, key) ? `${outer}.${key}` : undefined;
    }
    // `const [{ fetch }] = [globalThis]`, also nested: `const [[{ fetch }]] = [[globalThis]]`.
    const index = outerPattern.elements.indexOf(parent);
    return arraySources(outerPattern)
      .map((array) => array.elements[index] && globalOwner(array.elements[index]))
      .find((owner) => owner !== undefined);
  }
  // `for (const { fetch } of [globalThis])`
  if (ts.isVariableDeclaration(parent) && ts.isVariableDeclarationList(parent.parent)) {
    const loop = parent.parent.parent;
    if (loop && ts.isForOfStatement(loop)) {
      const iterated = unwrap(loop.expression);
      if (ts.isArrayLiteralExpression(iterated)) {
        return iterated.elements.map((element) => globalOwner(element)).find((owner) => owner !== undefined);
      }
    }
  }
  return undefined;
}

function isGlobalReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  // `const { fetch: f } = source`: the property name, reported with its owner when the source is a global object.
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  // An imported name or a class of that name is not the global: `import { fetch } from './api'`, `class WebSocket {}`.
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false;
  if ((ts.isClassDeclaration(parent) || ts.isClassExpression(parent)) && parent.name === node) return false;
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

/**
 * The one list of today's violations: each entry is the exact `file:line: finding` that `findViolations` returns, with
 * the inventory number of the migration plan in DFXswiss/wallet-api (docs/sync-migration-plan.md, C1 to C5 and C7).
 * Step 10 of that plan removes C1 to C5; C7 stays while the device imports the SDK module for its signers (whether
 * Spark runs is the switch `families.spark` of wallet-api). Found and listed violations are compared as multisets: the
 * check fails on a violation that is not listed (also a second one of a listed kind, or the same one on another line)
 * and on a listed one that is gone, so the list only shrinks. Nothing may be added; an edit that moves a listed line updates its entry.
 * `DfxData`, `PricePolicy` and `Blocklists` stay violations under the DFX login exception of the rule: wallet data
 * never comes through the DFX API.
 */
export const KNOWN_VIOLATIONS: ReadonlyArray<readonly [violation: string, inventory: string]> = [
  ['providers/esplora.ts:83: uses the network global globalThis.fetch', 'C1'],
  ['providers/dfx-data.ts:1: uses the DFX API client type ChainApi instead of WalletApi', 'C2'],
  ['providers/dfx-data.ts:1: uses the DFX API client type WalletDataApi instead of WalletApi', 'C2'],
  ['providers/price.ts:1: uses the DFX API client type WalletDataApi instead of WalletApi', 'C3'],
  ['providers/blocklist.ts:1: uses the DFX API client type WalletDataApi instead of WalletApi', 'C4'],
  ['session/passkey-auth.ts:1: uses the DFX API client type DfxApiClient instead of WalletApi', 'C5'],
  // Spark: switch `families.spark` of wallet-api. The SDK itself runs in the sync service of wallet-api; the device
  // loads the module only for its local signers (`defaultExternalSigners`), which compute and open no connection
  // (`spark/spark-real-sdk.test.ts` proves it with the real SDK). The entry stays: the module is still imported.
  ["spark/loader.ts:11: imports '@breeztech/breez-sdk-spark/web', which opens its own connections", 'C7'],
];

/** Multiset difference: every entry of `from` that `minus` does not cover by count. */
function multisetMinus(from: readonly string[], minus: readonly string[]): string[] {
  const counts = new Map<string, number>();
  minus.forEach((item) => counts.set(item, (counts.get(item) ?? 0) + 1));
  return from.filter((item) => {
    const left = counts.get(item) ?? 0;
    if (left === 0) return true;
    counts.set(item, left - 1);
    return false;
  });
}

/** Compares found and known violations as multisets. */
export function compareWithKnown(
  found: readonly string[],
  known: readonly string[],
): { newViolations: string[]; fixedButStillListed: string[] } {
  return {
    newViolations: multisetMinus(found, known).sort(),
    fixedButStillListed: multisetMinus(known, found).sort(),
  };
}

describe('wallet client rule: @dfx.swiss/wallet talks to wallet-api only', () => {
  it('has no source file that calls another service itself, except the known ones', () => {
    const clients = otherDfxClients();
    const found = sourceFiles(SRC).flatMap((path) =>
      findViolations(relative(SRC, path).split(sep).join('/'), readFileSync(path, 'utf8'), clients),
    );
    expect(
      compareWithKnown(
        found.filter((finding) => !isHardwareTransport(finding)),
        KNOWN_VIOLATIONS.map(([violation]) => violation),
      ),
    ).toEqual({ newViolations: [], fixedButStillListed: [] });
    // Every exemption is used exactly once: the list holds only the hardware loader's SDK imports.
    expect(
      HARDWARE_TRANSPORT_EXEMPTIONS.map(
        ([file, module]) =>
          found.filter((finding) => finding.startsWith(`${file}:`) && finding.includes(` imports '${module}',`)).length,
      ),
    ).toEqual(HARDWARE_TRANSPORT_EXEMPTIONS.map(() => 1));
  });

  it('exempts exactly the listed SDK imports of src/hardware/, nothing else', () => {
    expect(HARDWARE_TRANSPORT_EXEMPTIONS.every(([file]) => file.startsWith('hardware/'))).toBe(true);
    const clients = otherDfxClients();
    const loader = [
      "const a = () => import('@ledgerhq/hw-transport-webhid');",
      "const b = () => import('@ledgerhq/hw-transport-node-hid');",
      "const c = () => import('axios');",
      'const d = () => fetch(url);',
      "const e = () => import('ledger-bitcoin');",
    ].join('\n');
    const found = findViolations('hardware/sdk/ledger-webhid.ts', loader, clients);
    expect(found.filter((finding) => !isHardwareTransport(finding))).toEqual([
      "hardware/sdk/ledger-webhid.ts:2: imports '@ledgerhq/hw-transport-node-hid', which opens its own connections",
      "hardware/sdk/ledger-webhid.ts:3: imports 'axios', which opens its own connections",
      'hardware/sdk/ledger-webhid.ts:4: uses the network global fetch',
      // Another SDK in this module: each module loads its own SDK only.
      "hardware/sdk/ledger-webhid.ts:5: imports 'ledger-bitcoin', which opens its own connections",
    ]);
    // The same import in another file, also inside src/hardware/ or outside it, stays a violation.
    for (const file of ['hardware/ledger.ts', 'hardware/loader.ts', 'hardware/sdk/ledger-webble.ts', 'session/a.ts']) {
      const other = findViolations(file, "const a = () => import('@ledgerhq/hw-transport-webhid');", clients);
      expect(other).toHaveLength(1);
      expect(other.filter((finding) => !isHardwareTransport(finding))).toEqual(other);
    }
    for (const module of ['ledger-bitcoin', '@trezor/connect-web', '@bitboxswiss/bitbox-api', '@trezor/connect']) {
      expect(findViolations('a.ts', `import x from '${module}';`, clients)).toEqual([
        `a.ts:1: imports '${module}', which opens its own connections`,
      ]);
    }
    // The BitBox02 library under its old name has no loader, not even the module of the new one.
    for (const module of ['bitbox-api', 'bitbox-api/webhid']) {
      const old = findViolations('hardware/sdk/bitbox.ts', `const a = () => import('${module}');`, clients);
      expect(old).toHaveLength(1);
      expect(old.filter((finding) => !isHardwareTransport(finding))).toEqual(old);
    }
  });

  it('reports a second finding of a listed kind in a listed file as new', () => {
    const known = ['providers/esplora.ts:83: uses the network global globalThis.fetch'];
    const text = [
      ...Array.from({ length: 82 }, () => ''),
      'const a = (globalThis as { fetch?: F }).fetch;',
      'const b = (globalThis as { fetch?: F }).fetch;',
    ].join('\n');
    const found = findViolations('providers/esplora.ts', text, otherDfxClients());
    expect(compareWithKnown(found, known)).toEqual({
      newViolations: ['providers/esplora.ts:84: uses the network global globalThis.fetch'],
      fixedButStillListed: [],
    });
  });

  it('reports a type-only import of a listed client turned into a value import as new', () => {
    const known = ['providers/dfx-data.ts:1: uses the DFX API client type ChainApi instead of WalletApi'];
    const text = "import type { ChainApi } from '@dfx.swiss/core';\nimport { ChainApi as C } from '@dfx.swiss/core';";
    expect(compareWithKnown(findViolations('providers/dfx-data.ts', text, otherDfxClients()), known)).toEqual({
      newViolations: ['providers/dfx-data.ts:2: uses the DFX API client ChainApi instead of WalletApi'],
      fixedButStillListed: [],
    });
  });

  it('reports the listed type-only import turned into a value import on the same line as new', () => {
    const known = [
      'providers/dfx-data.ts:1: uses the DFX API client type ChainApi instead of WalletApi',
      'providers/dfx-data.ts:1: uses the DFX API client type WalletDataApi instead of WalletApi',
    ];
    for (const line of [
      "import { ChainApi, WalletDataApi } from '@dfx.swiss/core';",
      "import { type ChainApi, WalletDataApi } from '@dfx.swiss/core';",
    ]) {
      const result = compareWithKnown(findViolations('providers/dfx-data.ts', line, otherDfxClients()), known);
      expect(result.newViolations).toContain(
        'providers/dfx-data.ts:1: uses the DFX API client WalletDataApi instead of WalletApi',
      );
      expect(result.fixedButStillListed).toContain(
        'providers/dfx-data.ts:1: uses the DFX API client type WalletDataApi instead of WalletApi',
      );
    }
  });

  it('counts equal findings: one more is new, one fewer is fixed', () => {
    const entry = 'a.ts:1: uses the network global fetch';
    expect(compareWithKnown([entry, entry], [entry])).toEqual({ newViolations: [entry], fixedButStillListed: [] });
    expect(compareWithKnown([entry], [entry, entry])).toEqual({ newViolations: [], fixedButStillListed: [entry] });
    expect(compareWithKnown([entry], [entry])).toEqual({ newViolations: [], fixedButStillListed: [] });
  });

  it('reports a listed violation on another line as new and the listed one as fixed', () => {
    expect(
      compareWithKnown(['a.ts:2: uses the network global fetch'], ['a.ts:1: uses the network global fetch']),
    ).toEqual({
      newViolations: ['a.ts:2: uses the network global fetch'],
      fixedButStillListed: ['a.ts:1: uses the network global fetch'],
    });
  });

  it('knows the other DFX API clients of @dfx.swiss/core', () => {
    const clients = otherDfxClients();
    expect(clients.has('WalletDataApi')).toBe(true);
    expect(clients.has('ChainApi')).toBe(true);
    expect(clients.has('DfxHttpClient')).toBe(true);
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
      'a.ts:1: uses the DFX API client type WalletDataApi instead of WalletApi',
    ],
    [
      "export type { ChainApi } from '@dfx.swiss/core';",
      'a.ts:1: uses the DFX API client type ChainApi instead of WalletApi',
    ],
    ["const f = globalThis['fetch'];", 'a.ts:1: uses the network global globalThis.fetch'],
    ["const f = (window as any)['fetch'];", 'a.ts:1: uses the network global window.fetch'],
    ["const W = globalThis['Web' + 'Socket'];", 'a.ts:1: reads a computed property of globalThis'],
    ['const f = self[name];', 'a.ts:1: reads a computed property of self'],
    ['const { fetch } = globalThis;', 'a.ts:1: uses the network global globalThis.fetch'],
    ['const { fetch: f } = window;', 'a.ts:1: uses the network global window.fetch'],
    ["const { ['fetch']: f } = globalThis;", 'a.ts:1: uses the network global globalThis.fetch'],
    ['const { [name]: f } = globalThis;', 'a.ts:1: reads a computed property of globalThis'],
    ['window.navigator.sendBeacon(u, b);', 'a.ts:1: uses the network global window.navigator.sendBeacon'],
    ['globalThis.window.fetch(u);', 'a.ts:1: uses the network global globalThis.window.fetch'],
    ['self.globalThis.fetch(u);', 'a.ts:1: uses the network global self.globalThis.fetch'],
    ['globalThis!.fetch(u);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['(globalThis satisfies object as any).fetch(u);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['function f({ fetch: g } = globalThis) { return g(u); }', 'a.ts:1: uses the network global globalThis.fetch'],
    ['for (const { fetch: g } of [globalThis]) g(u);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['const { navigator: { sendBeacon } } = window;', 'a.ts:1: uses the network global window.navigator.sendBeacon'],
    ['const { window: { fetch } } = globalThis;', 'a.ts:1: uses the network global globalThis.window.fetch'],
    ['const [{ fetch }] = [globalThis];', 'a.ts:1: uses the network global globalThis.fetch'],
    ['const [[{ fetch }] = []] = [[globalThis]];', 'a.ts:1: uses the network global globalThis.fetch'],
    ['function g([[{ fetch }] = []] = [[globalThis]]) {}', 'a.ts:1: uses the network global globalThis.fetch'],
    ['for (const [[{ fetch }] = []] of [[[globalThis]]]) {}', 'a.ts:1: uses the network global globalThis.fetch'],
    ['const [[[{ fetch }]] = []] = [[[globalThis]]];', 'a.ts:1: uses the network global globalThis.fetch'],
    [
      'const [[{ navigator: { sendBeacon } = {} }] = []] = [[window]];',
      'a.ts:1: uses the network global window.navigator.sendBeacon',
    ],
    ['const [[{ eval: e }] = []] = [[globalThis]];', 'a.ts:1: runs code from a string with globalThis.eval'],
    [
      'let r; ({ navigator: { serviceWorker: { register: r } } } = window);',
      'a.ts:1: uses the network global window.navigator.serviceWorker',
    ],
    [
      'let r; for ({ navigator: { serviceWorker: { register: r } } } of [window]) {}',
      'a.ts:1: uses the network global window.navigator.serviceWorker',
    ],
    [
      'let r; [{ navigator: { serviceWorker: { register: r } } }] = [window];',
      'a.ts:1: uses the network global window.navigator.serviceWorker',
    ],
    ['let o; ({ caches: { open: o } = {} } = globalThis);', 'a.ts:1: uses the network global globalThis.caches'],
    ['let b; ({ fetch: { bind: b } } = globalThis);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['let a; ({ fetch: [a] } = globalThis);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['let c; ({ eval: { call: c } } = globalThis);', 'a.ts:1: runs code from a string with globalThis.eval'],
    ['let f; ({ fetch: f } = globalThis);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['const { ...rest } = globalThis;', 'a.ts:1: copies the properties of globalThis'],
    ["window['navigator'].sendBeacon(u, b);", 'a.ts:1: uses the network global window.navigator.sendBeacon'],
    ["globalThis['window'].fetch(u);", 'a.ts:1: uses the network global globalThis.window.fetch'],
    ['global.fetch(u);', 'a.ts:1: uses the network global global.fetch'],
    ['top.fetch(u);', 'a.ts:1: uses the network global top.fetch'],
    ['parent.fetch(u);', 'a.ts:1: uses the network global parent.fetch'],
    ['frames.fetch(u);', 'a.ts:1: uses the network global frames.fetch'],
    ['window.top.fetch(u);', 'a.ts:1: uses the network global window.top.fetch'],
    ['document.defaultView.fetch(u);', 'a.ts:1: uses the network global document.defaultView.fetch'],
    ["const f = new Function('return fetch');", 'a.ts:1: runs code from a string with Function'],
    ["eval('fetch(u)');", 'a.ts:1: runs code from a string with eval'],
    ["globalThis.eval('fetch(u)');", 'a.ts:1: runs code from a string with globalThis.eval'],
    ["window.Function('return fetch')();", 'a.ts:1: runs code from a string with window.Function'],
    ["globalThis['eval']('fetch(u)');", 'a.ts:1: runs code from a string with globalThis.eval'],
    ["window['Function']('return fetch')();", 'a.ts:1: runs code from a string with window.Function'],
    ['const { eval: e } = globalThis;', 'a.ts:1: runs code from a string with globalThis.eval'],
    ['const { Function: F } = window;', 'a.ts:1: runs code from a string with window.Function'],
    ["(0, eval)('fetch(u)');", 'a.ts:1: runs code from a string with eval'],
    ["setTimeout('fetch(u)', 0);", 'a.ts:1: runs code from a string with setTimeout'],
    ["window.setInterval('fetch(u)', 1000);", 'a.ts:1: runs code from a string with setInterval'],
    ['window.document.defaultView.fetch(u);', 'a.ts:1: uses the network global window.document.defaultView.fetch'],
    ["document['defaultView'].fetch(u);", 'a.ts:1: uses the network global document.defaultView.fetch'],
    ['const { defaultView: { fetch: f } } = document;', 'a.ts:1: uses the network global document.defaultView.fetch'],
    ['window[0].fetch(u);', 'a.ts:1: uses the network global window[0].fetch'],
    ['frames[0].fetch(u);', 'a.ts:1: uses the network global frames[0].fetch'],
    ['opener.fetch(u);', 'a.ts:1: uses the network global opener.fetch'],
    ['window.opener.fetch(u);', 'a.ts:1: uses the network global window.opener.fetch'],
    ['(0, globalThis).fetch(u);', 'a.ts:1: uses the network global globalThis.fetch'],
    [
      'let s; ({ navigator: { sendBeacon: s } } = window);',
      'a.ts:1: uses the network global window.navigator.sendBeacon',
    ],
    ['let f; for ({ fetch: f } of [globalThis]) f(u);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['let f; [{ fetch: f }] = [globalThis];', 'a.ts:1: uses the network global globalThis.fetch'],
    ['const g = { ...globalThis };', 'a.ts:1: copies the properties of globalThis'],
    ["const F = Function; new F('return fetch');", 'a.ts:1: runs code from a string with Function'],
    ["Function.call(null, 'return fetch');", 'a.ts:1: runs code from a string with Function'],
    ['setTimeout(String(x), 0);', 'a.ts:1: runs code from a string with setTimeout'],
    ["module.require('http');", 'a.ts:1: uses module.require'],
    ["globalThis.require('http');", 'a.ts:1: uses globalThis.require'],
    ["createRequire(import.meta.url)('http');", 'a.ts:1: uses createRequire, which loads modules unchecked'],
    ["require('module').createRequire(u)('http');", 'a.ts:1: uses createRequire, which loads modules unchecked'],
    [
      "const r = (await import('node:module')).createRequire(u);",
      'a.ts:1: uses createRequire, which loads modules unchecked',
    ],
    ["const r = m['createRequire'](u);", 'a.ts:1: uses createRequire, which loads modules unchecked'],
    ["import { createRequire as cr } from 'node:module';", 'a.ts:1: uses createRequire, which loads modules unchecked'],
    ['setTimeout(String.raw`fetch(u)`, 0);', 'a.ts:1: runs code from a string with setTimeout'],
    [
      'let s; ({ navigator: { sendBeacon: s } = {} } = window);',
      'a.ts:1: uses the network global window.navigator.sendBeacon',
    ],
    ['const [[{ fetch }]] = [[globalThis]];', 'a.ts:1: uses the network global globalThis.fetch'],
    ['for (const [{ fetch: g }] of [[globalThis]]) g(u);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['for (const [{ fetch: g }] of [[a], [globalThis]]) g(u);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['let f; [{ fetch: f } = {}] = [globalThis];', 'a.ts:1: uses the network global globalThis.fetch'],
    ['let f; [[{ fetch: f }] = []] = [[globalThis]];', 'a.ts:1: uses the network global globalThis.fetch'],
    ['let f; for ([{ fetch: f } = {}] of [[globalThis]]) {}', 'a.ts:1: uses the network global globalThis.fetch'],
    ['let e; [{ eval: e } = {}] = [globalThis];', 'a.ts:1: runs code from a string with globalThis.eval'],
    ['let cr; for ({ createRequire: cr } of [m]) {}', 'a.ts:1: uses createRequire, which loads modules unchecked'],
    ['let cr; ({ a: { createRequire: cr } } = m);', 'a.ts:1: uses createRequire, which loads modules unchecked'],
    ['let cr; [{ createRequire: cr }] = [m];', 'a.ts:1: uses createRequire, which loads modules unchecked'],
    ["window['0'].fetch(u);", 'a.ts:1: uses the network global window[0].fetch'],
    [
      'for (const [[{ fetch: g }]] of [[[a]], [[globalThis]]]) g(u);',
      'a.ts:1: uses the network global globalThis.fetch',
    ],
    [
      'for (const [{ navigator: { sendBeacon: s } }] of [[a], [window]]) s(u);',
      'a.ts:1: uses the network global window.navigator.sendBeacon',
    ],
    ["const { createRequire } = require('module');", 'a.ts:1: uses createRequire, which loads modules unchecked'],
    [
      "const { createRequire: cr } = await import('node:module');",
      'a.ts:1: uses createRequire, which loads modules unchecked',
    ],
    ['let cr; ({ createRequire: cr } = m);', 'a.ts:1: uses createRequire, which loads modules unchecked'],
    ["import { 'createRequire' as cr } from 'module';", 'a.ts:1: uses createRequire, which loads modules unchecked'],
    ['import x = require(name);', 'a.ts:1: loads a computed module'],
    ["new Image().src = 'https://x.example/?a=' + a;", 'a.ts:1: uses the network global Image'],
    ["const w = new Worker('https://x.example/w.js');", 'a.ts:1: uses the network global Worker'],
    ["navigator.serviceWorker.register('/sw.js');", 'a.ts:1: uses the network global navigator.serviceWorker'],
    ["caches.open('c').then((c) => c.add(u));", 'a.ts:1: uses the network global caches'],
    ['const s = new WebSocketStream(u);', 'a.ts:1: uses the network global WebSocketStream'],
    ['const t = new WebTransport(url);', 'a.ts:1: uses the network global WebTransport'],
    ['const pc = new RTCPeerConnection();', 'a.ts:1: uses the network global RTCPeerConnection'],
    [
      "const m = await import('https://cdn.example/x.js');",
      "a.ts:1: loads the module 'https://cdn.example/x.js' from a URL",
    ],
    [
      "const m = await import('data:text/javascript,export default 1');",
      "a.ts:1: loads the module 'data:text/javascript,export default 1' from a URL",
    ],
    ["const r = require; r('http');", 'a.ts:1: uses require other than as a direct call'],
    ["import http = require('http');", "a.ts:1: imports 'http', which opens its own connections"],
    ["import core = require('@dfx.swiss/core');", 'a.ts:1: loads @dfx.swiss/core at runtime, not only WalletApi'],
    ["import r = require('@dfx.swiss/react');", "a.ts:1: imports '@dfx.swiss/react', whose hooks reach the DFX API"],
    [
      "import { ChainApi as Chains } from '@dfx.swiss/core';",
      'a.ts:1: uses the DFX API client ChainApi instead of WalletApi',
    ],
    ['await fetch(url);', 'a.ts:1: uses the network global fetch'],
    ['globalThis.fetch.bind(globalThis);', 'a.ts:1: uses the network global globalThis.fetch'],
    ['const f = (globalThis as { fetch?: F }).fetch;', 'a.ts:1: uses the network global globalThis.fetch'],
    ['new WebSocket(url);', 'a.ts:1: uses the network global WebSocket'],
    ['navigator.sendBeacon(url, body);', 'a.ts:1: uses the network global navigator.sendBeacon'],
    [
      "import { DfxHttpClient } from '@dfx.swiss/core';",
      'a.ts:1: uses the DFX API client DfxHttpClient instead of WalletApi',
    ],
    ["import * as core from '@dfx.swiss/core';", 'a.ts:1: imports all of @dfx.swiss/core, not only WalletApi'],
    ["import core from '@dfx.swiss/core';", 'a.ts:1: imports all of @dfx.swiss/core, not only WalletApi'],
    ["export { ChainApi } from '@dfx.swiss/core';", 'a.ts:1: uses the DFX API client ChainApi instead of WalletApi'],
    ["export * from '@dfx.swiss/core';", 'a.ts:1: re-exports all of @dfx.swiss/core, not only WalletApi'],
    ["const core = await import('@dfx.swiss/core');", 'a.ts:1: loads @dfx.swiss/core at runtime, not only WalletApi'],
    [
      "const { ChainApi } = require('@dfx.swiss/core');",
      'a.ts:1: loads @dfx.swiss/core at runtime, not only WalletApi',
    ],
    [
      "import { ChainApi } from '@dfx.swiss/core/dist/client/ChainApi';",
      'a.ts:1: uses the DFX API client ChainApi instead of WalletApi',
    ],
    [
      "import { DfxHttpClient } from '@dfx.swiss/core/dist';",
      'a.ts:1: uses the DFX API client DfxHttpClient instead of WalletApi',
    ],
    [
      "export { ChainApi } from '@dfx.swiss/core/dist/client/ChainApi';",
      'a.ts:1: uses the DFX API client ChainApi instead of WalletApi',
    ],
    ["import * as c from '@dfx.swiss/core/dist';", 'a.ts:1: imports all of @dfx.swiss/core, not only WalletApi'],
    [
      "const c = await import('@dfx.swiss/core/dist/client/ChainApi');",
      'a.ts:1: loads @dfx.swiss/core at runtime, not only WalletApi',
    ],
    ["const c = require('@dfx.swiss/core/dist');", 'a.ts:1: loads @dfx.swiss/core at runtime, not only WalletApi'],
    ["import { useApi } from '@dfx.swiss/react';", "a.ts:1: imports '@dfx.swiss/react', whose hooks reach the DFX API"],
    [
      "import { useApi } from '@dfx.swiss/react/dist/index';",
      "a.ts:1: imports '@dfx.swiss/react/dist/index', whose hooks reach the DFX API",
    ],
    [
      "export * from '@dfx.swiss/react/dist';",
      "a.ts:1: imports '@dfx.swiss/react/dist', whose hooks reach the DFX API",
    ],
    [
      "const r = await import('@dfx.swiss/react');",
      "a.ts:1: imports '@dfx.swiss/react', whose hooks reach the DFX API",
    ],
    ['const m = await import(name);', 'a.ts:1: loads a computed module'],
    ['const m = await import(`../providers/${name}`);', 'a.ts:1: loads a computed module'],
    ["const m = require('../' + name);", 'a.ts:1: loads a computed module'],
  ])('reports %s', (text, violation) => {
    expect(findViolations('a.ts', text, otherDfxClients())).toContain(violation);
  });

  it.each([
    "import type { WalletApi, WalletBitcoinPrepare } from '@dfx.swiss/core';",
    "import { ApiException } from '@dfx.swiss/core';",
    'const options = { fetch: undefined };',
    'this.deps.api.fetch(url);',
    "import { sha256 } from '@noble/hashes/sha2';",
    "import type * as core from '@dfx.swiss/core';",
    "export type { WalletApi } from '@dfx.swiss/core';",
    "import type { WalletApi } from '@dfx.swiss/core/dist/client/WalletApi';",
    'const m = await import(`./fixed-name`);',
    "const c = globalThis['crypto'];",
    'const { crypto } = globalThis;',
    'const { fetch: f } = options;',
    'const frame = window[0];',
    'setTimeout(() => done(), 0);',
    'setTimeout(resolve, wait);',
    'setTimeout(cb ?? noop, 0);',
    'class WebSocket {}',
    "import { fetch as f } from './api';",
    'const { body } = document;',
    'const o = { a: { createRequire: x } };',
    'x = { createRequire: y };',
    "import { sha256 } from 'node:crypto';",
    'function f({ fetch: g } = options) { return g; }',
    "import type { useApi } from '@dfx.swiss/react';",
  ])('accepts %s', (text) => {
    expect(findViolations('a.ts', text, otherDfxClients())).toEqual([]);
  });
});
