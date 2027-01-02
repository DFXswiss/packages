import { mapHashToField } from '@noble/curves/abstract/modular';
import { p521 } from '@noble/curves/p521';
import { secp256k1 } from '@noble/curves/secp256k1';
import { hkdf } from '@noble/hashes/hkdf';
import { sha512 } from '@noble/hashes/sha2';
import { isBytes, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * Version 2 of the wallet's stable Waystone test keys (shared test network, `WaystoneTripleWallet`): three independent
 * keys, secp256k1, secp521r1 and a SHRINCS seed. Frozen: changing any value gives every wallet another Waystone address.
 * Known-answer vectors: `__tests__/fixtures/waystone-triple-v2.json`. This derivation is the
 * wallet's own; the form of the public key and the address is that of the standard (https://waystone.info/standard/). The
 * test network before this one used the same keys in another public encoding, so with another address. Version 1, a
 * single secp521r1 key of the first test network, is gone with that network and its key type.
 *
 * - Input: the wallet's 64-byte BIP-39 seed, so the keys survive a lock and unlock, a reload and a recovery of the same
 *   wallet, and differ from wallet to wallet.
 * - HKDF-SHA-512 with its own salt (`.../v2`) and one info per key, so the three keys are independent of each other and
 *   of every BIP-32 key of the ring: no key of a real chain is used, and none can be computed from these keys.
 * - secp256k1: 64 bytes of output reduced to a scalar in [1, n-1] (`mapHashToField`), 32 bytes big-endian.
 *   secp521r1: 128 bytes reduced the same way, 66 bytes big-endian; `secp521r1SecretKeyFromScalar` of
 *   `@dfx.swiss/waystone` gives the encoding of the draft.
 *   SHRINCS: the 48-byte seed of SHRINCS key generation.
 *
 * Every input is a constant or the seed; nothing of an origin, host, device or environment enters it.
 */
export const WAYSTONE_TRIPLE_V2 = Object.freeze({
  version: 'waystone-triple/v2',
  hkdfSalt: 'dfx.swiss/waystone-triple/hkdf/v2',
  hkdfInfo: Object.freeze({
    secp256k1: 'regtest|secp256k1+secp521r1+shrincs|secp256k1|0',
    secp521r1: 'regtest|secp256k1+secp521r1+shrincs|secp521r1|0',
    shrincs: 'regtest|secp256k1+secp521r1+shrincs|shrincs-seed|0',
  }),
  hkdfBytes: Object.freeze({ secp256k1: 64, secp521r1: 128, shrincs: 48 }),
  keyType: 'secp256k1+secp521r1+shrincs',
} as const);

/** The secrets of version 2; the caller wipes all three. */
export interface WaystoneTripleSecretsV2 {
  secp256k1SecretKey: Uint8Array;
  secp521r1SecretKey: Uint8Array;
  /** The 48-byte seed of SHRINCS key generation. */
  shrincsSeed: Uint8Array;
}

const SEED_BYTES = 64;

function expand(seed: Uint8Array, key: keyof typeof WAYSTONE_TRIPLE_V2.hkdfInfo): Uint8Array {
  return hkdf(
    sha512,
    seed,
    utf8ToBytes(WAYSTONE_TRIPLE_V2.hkdfSalt),
    utf8ToBytes(WAYSTONE_TRIPLE_V2.hkdfInfo[key]),
    WAYSTONE_TRIPLE_V2.hkdfBytes[key],
  );
}

function scalar(okm: Uint8Array, order: bigint): Uint8Array {
  try {
    return mapHashToField(okm, order);
  } finally {
    wipeBytes(okm);
  }
}

/**
 * The secrets of version 2 from a 64-byte BIP-39 seed. Package-internal: only the key ring calls it
 * (`withWaystoneTripleSecrets`), which wipes them after use.
 */
export function waystoneTripleSecretsV2(seed: Uint8Array): WaystoneTripleSecretsV2 {
  if (!isBytes(seed) || seed.length !== SEED_BYTES) {
    throw new WalletError('invalid-seed', `The seed must be ${SEED_BYTES} bytes`);
  }
  return {
    secp256k1SecretKey: scalar(expand(seed, 'secp256k1'), secp256k1.CURVE.n),
    secp521r1SecretKey: scalar(expand(seed, 'secp521r1'), p521.CURVE.n),
    shrincsSeed: expand(seed, 'shrincs'),
  };
}
