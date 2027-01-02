import { secp256k1 } from '@noble/curves/secp256k1';
import * as base from '@scure/base';
import { remember } from './remember';

/**
 * Test helper (no test file), for the sweeps that send the same payment thousands of times: importing it makes the
 * elliptic curve and the Base58Check coding remember their answers in this test file (`remember`). Every function here
 * depends on nothing but its input (ECDSA nonces are those of RFC 6979), so key derivation, signing and verification
 * answer as without it, and another key, digest or signature is always computed. Import it before everything else:
 * `@scure/btc-signer` keeps a reference to `getPublicKey`, and the users of Base58Check make their coder, when they are
 * loaded.
 */

for (const name of ['getPublicKey', 'sign', 'verify']) remember(secp256k1, name);
for (const name of ['fromPrivateKey', 'fromHex']) remember(secp256k1.ProjectivePoint, name);

// Extended keys and addresses are written and read in Base58Check: every coder made from here on remembers as well, also
// what it refuses, for the search for a private key inside a text tries every part of the account key for each payment.
const factory = base as unknown as { createBase58check: (sha256: unknown) => object };
const createCoder = factory.createBase58check;
factory.createBase58check = (sha256) => {
  const coder = createCoder(sha256);
  for (const name of ['encode', 'decode']) remember(coder, name, { failures: true });
  return coder;
};
