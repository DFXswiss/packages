import { secp256k1 } from '@noble/curves/secp256k1';
import * as base from '@scure/base';
import { bytesToHex, isBytes } from '../../util/bytes';

/**
 * Test helper (no test file), for the sweeps that send the same payment thousands of times: importing it makes the
 * elliptic curve and the Base58Check coding remember their answers in this test file (Jest loads the modules anew for
 * each). The first call with an input computes for real; the same input again gets the same answer without the
 * arithmetic. Every function here depends on nothing but its input (ECDSA nonces are those of RFC 6979), so key
 * derivation, signing and verification answer as without it, and another key, digest or signature is always computed.
 * What throws is never remembered. Import it before everything else: `@scure/btc-signer` keeps a reference to
 * `getPublicKey`, and the users of Base58Check make their coder, when they are loaded.
 */

type Pure = (...args: unknown[]) => unknown;

/** `args` as a text that is the same only for the same input; `undefined` when the answer may not be remembered. */
function inputOf(args: unknown[]): string | undefined {
  const parts: string[] = [];
  for (const arg of args) {
    if (isBytes(arg)) parts.push(`bytes ${bytesToHex(arg)}`);
    else if (arg === undefined || ['string', 'bigint', 'boolean'].includes(typeof arg)) {
      parts.push(`${typeof arg} ${String(arg)}`);
    } else if (Object.getPrototypeOf(arg) === Object.prototype) {
      const options = arg as Record<string, unknown>;
      // `extraEntropy: true` asks for a random nonce.
      if (options.extraEntropy === true) return undefined;
      const inner = inputOf(Object.keys(options).flatMap((name) => [name, options[name]]));
      if (inner === undefined) return undefined;
      parts.push(`options ${inner}`);
    } else return undefined;
  }
  return JSON.stringify(parts);
}

function remember(owner: object, name: string): void {
  const functions = owner as Record<string, Pure>;
  const compute = functions[name].bind(owner);
  const answers = new Map<string, unknown>();
  functions[name] = (...args) => {
    // Before the call: the caller wipes its private key afterwards.
    const input = inputOf(args);
    if (input === undefined) return compute(...args);
    if (!answers.has(input)) answers.set(input, compute(...args));
    const answer = answers.get(input);
    // Points and signatures are frozen; bytes are handed out as a copy.
    return isBytes(answer) ? answer.slice() : answer;
  };
}

for (const name of ['getPublicKey', 'sign', 'verify']) remember(secp256k1, name);
for (const name of ['fromPrivateKey', 'fromHex']) remember(secp256k1.ProjectivePoint, name);

// Extended keys and addresses are written and read in Base58Check: every coder made from here on remembers as well.
const factory = base as unknown as { createBase58check: (sha256: unknown) => object };
const createCoder = factory.createBase58check;
factory.createBase58check = (sha256) => {
  const coder = createCoder(sha256);
  for (const name of ['encode', 'decode']) remember(coder, name);
  return coder;
};
