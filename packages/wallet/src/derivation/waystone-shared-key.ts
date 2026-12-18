import { mapHashToField } from '@noble/curves/abstract/modular';
import { p521 } from '@noble/curves/p521';
import { hkdf } from '@noble/hashes/hkdf';
import { sha512 } from '@noble/hashes/sha2';
import { isBytes, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * Version 1 of the wallet's stable Waystone test key (DEV shared network, `WaystoneSharedWallet`). Frozen: changing any
 * value gives every wallet another Waystone address, and its test coins stay behind on the old one. A change comes only
 * as a new version beside this one, with its own known-answer vectors (`__tests__/fixtures/waystone-shared-v1.json`).
 *
 * - Input: the wallet's 64-byte BIP-39 seed, the same seed the key ring derives every other key from. So the key is
 *   the same after a lock and unlock, a reload, and a recovery of the same passkey or password wallet, and differs
 *   from wallet to wallet.
 * - HKDF-SHA-512 (`@noble/hashes`) with its own salt and info, so the output is independent of every BIP-32 key of
 *   the ring (Bitcoin, EVM, Spark): no spending key of a real chain is used, and none can be computed from this key.
 * - The 128 bytes of output become a secp521r1 scalar in [1, n-1] with `mapHashToField` of `@noble/curves` (the
 *   reduction of FIPS 186-5 A.4.1 / RFC 9380 `hash_to_field`), 66 bytes big-endian: the secret key format of the
 *   demo leaf's secp521r1 scheme (`P521_DEMO_SECRET_KEY_BYTES`).
 *
 * Every input is a constant or the seed; nothing of an origin, host, device or environment enters it.
 */
export const WAYSTONE_SHARED_V1 = Object.freeze({
  version: 'waystone-shared/v1',
  /** HKDF-SHA-512 salt (UTF-8). */
  hkdfSalt: 'dfx.swiss/waystone-shared/hkdf/v1',
  /** HKDF-SHA-512 info (UTF-8): the network, the one key type and the key index of the identity. */
  hkdfInfo: 'regtest|secp521r1|0',
  /** HKDF output length before the reduction; at least the 99 bytes `mapHashToField` needs for the P-521 order. */
  hkdfBytes: 128,
  /** The only key type of the stable identity. */
  keyType: 'secp521r1',
} as const);

/** BIP-39 seed length. */
const SEED_BYTES = 64;

/**
 * The 66-byte secp521r1 secret key of version 1 from a 64-byte BIP-39 seed. Package-internal: only the key ring calls
 * it (`withWaystoneSharedKey`), which wipes the answer after its use; the caller of this function must wipe it too.
 */
export function waystoneSharedSecretKeyV1(seed: Uint8Array): Uint8Array {
  if (!isBytes(seed) || seed.length !== SEED_BYTES) {
    throw new WalletError('invalid-seed', `The seed must be ${SEED_BYTES} bytes`);
  }
  const okm = hkdf(
    sha512,
    seed,
    utf8ToBytes(WAYSTONE_SHARED_V1.hkdfSalt),
    utf8ToBytes(WAYSTONE_SHARED_V1.hkdfInfo),
    WAYSTONE_SHARED_V1.hkdfBytes,
  );
  try {
    return mapHashToField(okm, p521.CURVE.n);
  } finally {
    wipeBytes(okm);
  }
}
