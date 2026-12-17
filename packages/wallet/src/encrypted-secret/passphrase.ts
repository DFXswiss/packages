import { argon2idAsync } from '@noble/hashes/argon2';
import { base64UrlDecode, base64UrlEncode, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { randomBytes } from '../util/random';
import { PassphraseKdf, PassphraseSlotKey, checkNewPassphraseKdf, checkPassphraseKdf } from './encrypted-secret';

/**
 * The key of a `passphrase` slot from the personal password (wallet-api `passwordWallet`, for passkeys without PRF):
 * Argon2id with the stored parameters gives 32 bytes, imported at once as a non-extractable AES-256-GCM key and wiped.
 * The password, its bytes and the Argon2id output never leave this module; only the `CryptoKey` does, and it cannot be
 * exported.
 *
 * Argon2id runs in JavaScript (`@noble/hashes`, already a dependency: no WebAssembly, no network, no worker). With the
 * default parameters it takes about one second on a desktop and several on a phone, and it occupies the thread it
 * runs on: this package may not start a `Worker` (wallet client rule), so the app either shows a busy state (the
 * derivation waits one task first so it can paint) or passes its own {@link Argon2idFunction} that runs the same
 * computation in a worker of the app.
 */

/** Parameters of new slots: the second recommended option of RFC 9106 (64 MiB, 3 passes, 1 lane), 16-byte salt. */
export const PASSPHRASE_KDF_DEFAULTS = Object.freeze({ memoryKiB: 65536, iterations: 3, saltBytes: 16 });

/** Shortest password a new slot accepts (characters after NFKC normalization). */
export const PASSWORD_MIN_LENGTH = 10;

/** Argon2id (version 0x13, one lane) of `password` and `salt`, 32 bytes; injectable to run it in a worker of the app. */
export type Argon2idFunction = (
  password: Uint8Array,
  salt: Uint8Array,
  params: { memoryKiB: number; iterations: number; parallelism: 1; dkLen: 32 },
) => Promise<Uint8Array>;

/** The default {@link Argon2idFunction}: `@noble/hashes` in this thread. */
export const nobleArgon2id: Argon2idFunction = (password, salt, params) =>
  argon2idAsync(password, salt, {
    t: params.iterations,
    m: params.memoryKiB,
    p: params.parallelism,
    dkLen: params.dkLen,
    version: 0x13,
  });

/** The bytes Argon2id gets: the password in Unicode NFKC as UTF-8, so the same password gives the same key anywhere. */
function passwordBytes(password: string): Uint8Array {
  if (typeof password !== 'string' || password.length === 0) {
    throw new WalletError('invalid-password', 'A password is required');
  }
  return utf8ToBytes(password.normalize('NFKC'));
}

/** Refuses a new password that is too short (only for new slots; an existing slot opens with what it was made with). */
export function checkNewPassword(password: string): void {
  if (typeof password !== 'string' || [...password.normalize('NFKC')].length < PASSWORD_MIN_LENGTH) {
    throw new WalletError('weak-password', `The password needs at least ${PASSWORD_MIN_LENGTH} characters`);
  }
}

/**
 * Parameters for a new slot with a fresh random salt. A memory above `PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB` (256 MiB)
 * is refused with `invalid-kdf`, as wallet-api refuses such a slot.
 */
export function newPassphraseKdf(
  options: { memoryKiB?: number; iterations?: number; random?: (length: number) => Uint8Array } = {},
): PassphraseKdf {
  const salt = (options.random ?? randomBytes)(PASSPHRASE_KDF_DEFAULTS.saltBytes);
  return checkNewPassphraseKdf({
    name: 'argon2id',
    version: 19,
    memoryKiB: options.memoryKiB ?? PASSPHRASE_KDF_DEFAULTS.memoryKiB,
    iterations: options.iterations ?? PASSPHRASE_KDF_DEFAULTS.iterations,
    parallelism: 1,
    salt: base64UrlEncode(salt),
  });
}

/** Lets the caller's busy state paint before the derivation occupies the thread. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Runs Argon2id of `password` with `kdf` (already checked against the floor) and hands a copy of its 32-byte output to
 * `use`. The password bytes, the output and the copy are wiped when `use` settles, whatever it does; `use` must not keep
 * the bytes. Shared by the slot key here and the login proof of an e-mail account, so both run the same computation
 * with the same floor.
 */
export async function withArgon2idOutput<T>(
  password: string,
  kdf: PassphraseKdf,
  argon2id: Argon2idFunction | undefined,
  use: (output: Uint8Array<ArrayBuffer>) => Promise<T>,
): Promise<T> {
  const bytes = passwordBytes(password);
  const salt = base64UrlDecode(kdf.salt);
  let output: Uint8Array | undefined;
  try {
    await nextTask();
    output = await (argon2id ?? nobleArgon2id)(bytes, salt, {
      memoryKiB: kdf.memoryKiB,
      iterations: kdf.iterations,
      parallelism: 1,
      dkLen: 32,
    });
    if (!(output instanceof Uint8Array) || output.length !== 32) {
      throw new WalletError('invalid-kdf', 'The key derivation gave no 32-byte key');
    }
    const material = new Uint8Array(32);
    material.set(output);
    try {
      return await use(material);
    } finally {
      wipeBytes(material);
    }
  } finally {
    wipeBytes(bytes, output instanceof Uint8Array ? output : undefined);
  }
}

/**
 * The key of a `passphrase` slot of `walletAccountId`: Argon2id of the password with `kdf` (checked first; parameters
 * below the floor are refused, `kdf-too-weak`), imported as a non-extractable AES-256-GCM key. A wrong password gives a
 * key that opens nothing (`slot-auth-failed` on decryption).
 */
export async function derivePassphraseKey(input: {
  password: string;
  kdf: PassphraseKdf;
  walletAccountId: string;
  argon2id?: Argon2idFunction;
}): Promise<PassphraseSlotKey> {
  const kdf = checkPassphraseKdf(input.kdf);
  if (typeof input.walletAccountId !== 'string' || input.walletAccountId.length === 0) {
    throw new WalletError('invalid-encrypted-secret', 'Invalid wallet account');
  }
  return withArgon2idOutput(input.password, kdf, input.argon2id, async (material) => {
    const key = await globalThis.crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return { kind: 'passphrase', walletAccountId: input.walletAccountId, kdf, key };
  });
}
