import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { PassphraseKdf, checkPassphraseKdf } from '../encrypted-secret/encrypted-secret';
import { Argon2idFunction, withArgon2idOutput } from '../encrypted-secret/passphrase';
import { base64UrlEncode, bytesToHex, concatBytes, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * The keys of an e-mail account, all from one Argon2id output of the wallet password (`loginKey = Argon2id(password,
 * authSalt, authKdf)`, the floor of the password wallet, its own salt apart from the passphrase slot's):
 *
 * - the login proof: `HKDF-SHA-256(loginKey, salt = empty, info = "dfx-wallet-email-login-v1")`, 32 bytes, base64url;
 *   wallet-api keeps an HMAC of it and compares it at the sign-in;
 * - the confirmation key: `confirmSeed = HKDF-SHA-256(loginKey, salt = empty, info = "dfx-wallet-email-confirm-v1")`,
 *   read as a big-endian number modulo the secp256k1 order n (0 is refused) as a secp256k1 private key; wallet-api keeps
 *   its BIP340 x-only public key (`confirmKey`) and checks with it the signature of a transaction confirmation, which
 *   it cannot replay: each signs a one-time challenge.
 *
 * Neither opens the seed (another salt, another derivation). The password, `loginKey`, `confirmSeed` and the private key
 * never leave the device and are wiped once used; only the proof, the public key and signatures do.
 */

/** HKDF info of the login proof. */
export const EMAIL_LOGIN_PROOF_INFO = 'dfx-wallet-email-login-v1';

/** HKDF info of the confirmation key, and the domain of the message it signs. */
export const EMAIL_CONFIRM_INFO = 'dfx-wallet-email-confirm-v1';

const EMPTY = new Uint8Array(0);

function proofOf(loginKey: Uint8Array): string {
  const proof = hkdf(sha256, loginKey, EMPTY, utf8ToBytes(EMAIL_LOGIN_PROOF_INFO), 32);
  try {
    return base64UrlEncode(proof);
  } finally {
    wipeBytes(proof);
  }
}

/**
 * The secp256k1 private key of a confirmation seed: the 32 bytes as a big-endian number modulo n, as 32 bytes;
 * `invalid-confirm-key` for 0 (a seed of 0 or n, which HKDF gives with negligible chance). The caller wipes both.
 */
export function confirmPrivateKey(seed: Uint8Array): Uint8Array {
  const scalar = BigInt(`0x${bytesToHex(seed)}`) % secp256k1.CURVE.n;
  if (scalar === 0n) throw new WalletError('invalid-confirm-key', 'The confirmation key is not a valid key');
  const hex = scalar.toString(16).padStart(64, '0');
  return Uint8Array.from({ length: 32 }, (_, index) => parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}

/** Runs `use` with the confirmation private key of `loginKey`; the seed and the key are wiped afterwards. */
function withConfirmKey<T>(loginKey: Uint8Array, use: (privateKey: Uint8Array) => T): T {
  const seed = hkdf(sha256, loginKey, EMPTY, utf8ToBytes(EMAIL_CONFIRM_INFO), 32);
  let privateKey: Uint8Array | undefined;
  try {
    privateKey = confirmPrivateKey(seed);
    return use(privateKey);
  } finally {
    wipeBytes(seed, privateKey);
  }
}

/**
 * The login proof of `password` under `kdf` (checked first: below the floor `kdf-too-weak`, otherwise malformed
 * `invalid-kdf`, so a server cannot make the proof cheap to guess). Argon2id runs as for a passphrase slot
 * (`derivePassphraseKey`, the same {@link Argon2idFunction}); its output and the HKDF output are wiped before this
 * returns, also on error. Only the base64url proof leaves this function.
 */
export async function deriveEmailLoginProof(input: {
  password: string;
  kdf: PassphraseKdf;
  argon2id?: Argon2idFunction;
}): Promise<string> {
  const kdf = checkPassphraseKdf(input.kdf);
  return withArgon2idOutput(input.password, kdf, input.argon2id, async (loginKey) => proofOf(loginKey));
}

/**
 * The login proof and the confirmation public key (`confirmKey`, BIP340 x-only, 32 bytes, base64url) of `password`
 * under `kdf`, from one Argon2id run: what register and a password change send. `kdf` is checked as in
 * {@link deriveEmailLoginProof}; every secret is wiped before this returns.
 */
export async function deriveEmailCredentials(input: {
  password: string;
  kdf: PassphraseKdf;
  argon2id?: Argon2idFunction;
}): Promise<{ loginProof: string; confirmKey: string }> {
  const kdf = checkPassphraseKdf(input.kdf);
  return withArgon2idOutput(input.password, kdf, input.argon2id, async (loginKey) => ({
    loginProof: proofOf(loginKey),
    confirmKey: withConfirmKey(loginKey, (privateKey) => base64UrlEncode(schnorr.getPublicKey(privateKey))),
  }));
}

/**
 * The message a confirmation key signs: SHA-256 of the UTF-8 domain `dfx-wallet-email-confirm-v1`, the 64 bytes of the
 * challenge of `confirm/begin` and the 32-byte digest of the prepared payment (`transactionConfirmationDigest`),
 * concatenated.
 */
export function emailConfirmationMessage(challenge: Uint8Array, digest: Uint8Array): Uint8Array {
  return sha256(concatBytes(utf8ToBytes(EMAIL_CONFIRM_INFO), challenge, digest));
}

/**
 * The BIP340 Schnorr signature (64 bytes, base64url) of {@link emailConfirmationMessage} with the confirmation key of
 * `password` under `kdf` (checked as in {@link deriveEmailLoginProof}). `auxRand` (32 bytes) is BIP340's auxiliary
 * randomness, fresh by default; tests fix it. Every secret is wiped before this returns.
 */
export async function signEmailConfirmation(input: {
  password: string;
  kdf: PassphraseKdf;
  challenge: Uint8Array;
  digest: Uint8Array;
  argon2id?: Argon2idFunction;
  auxRand?: Uint8Array;
}): Promise<string> {
  const kdf = checkPassphraseKdf(input.kdf);
  const message = emailConfirmationMessage(input.challenge, input.digest);
  return withArgon2idOutput(input.password, kdf, input.argon2id, async (loginKey) =>
    withConfirmKey(loginKey, (privateKey) => base64UrlEncode(schnorr.sign(message, privateKey, input.auxRand))),
  );
}
