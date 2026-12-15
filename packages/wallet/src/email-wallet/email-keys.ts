import { ed25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { PassphraseKdf, checkPassphraseKdf } from '../encrypted-secret/encrypted-secret';
import { Argon2idFunction, withArgon2idOutput } from '../encrypted-secret/passphrase';
import { base64UrlEncode, concatBytes, utf8ToBytes, wipeBytes } from '../util/bytes';

/**
 * The keys of an e-mail account, all from one Argon2id output of the wallet password (`loginKey = Argon2id(password,
 * authSalt, authKdf)`, the floor of the password wallet, its own salt apart from the passphrase slot's); wallet-api
 * README, "Transaction confirmation", "E-mail accounts" (wallet-api#176):
 *
 * - the login proof: `HKDF-SHA-256(loginKey, salt = empty, info = "dfx-wallet-email-login-v1")`, 32 bytes, base64url;
 *   wallet-api keeps an HMAC of it and compares it at the sign-in;
 * - the confirmation key: the 32-byte Ed25519 private key `HKDF-SHA-256(loginKey, salt = empty, info =
 *   "dfx-wallet-email-confirm-v1")`; wallet-api keeps its public key (`confirmPublicKey`) and checks with it the
 *   signature of a transaction confirmation, which signs a one-time challenge and cannot be replayed.
 *
 * Neither opens the seed (another salt, another derivation). Ed25519 comes from `@noble/curves`, a dependency of this
 * package. The password, `loginKey` and the private key never leave the device and are wiped once used; only the
 * proof, the public key and signatures do.
 */

/** HKDF info of the login proof. */
export const EMAIL_LOGIN_PROOF_INFO = 'dfx-wallet-email-login-v1';

/** HKDF info of the confirmation key (`keyInfo` of wallet-api's `keyParameters`). */
export const EMAIL_CONFIRM_INFO = 'dfx-wallet-email-confirm-v1';

/** The domain of the message the confirmation key signs (`EMAIL_CONFIRMATION_SIGNATURE_DOMAIN` of wallet-api). */
export const EMAIL_CONFIRMATION_SIGNATURE_DOMAIN = 'dfx-wallet-email-transaction-confirmation:v1';

const EMPTY = new Uint8Array(0);

function proofOf(loginKey: Uint8Array): string {
  const proof = hkdf(sha256, loginKey, EMPTY, utf8ToBytes(EMAIL_LOGIN_PROOF_INFO), 32);
  try {
    return base64UrlEncode(proof);
  } finally {
    wipeBytes(proof);
  }
}

/** Runs `use` with the Ed25519 private key of `loginKey`; the key is wiped afterwards. */
function withConfirmKey<T>(loginKey: Uint8Array, use: (privateKey: Uint8Array) => T): T {
  const privateKey = hkdf(sha256, loginKey, EMPTY, utf8ToBytes(EMAIL_CONFIRM_INFO), 32);
  try {
    return use(privateKey);
  } finally {
    wipeBytes(privateKey);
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
 * The login proof and the Ed25519 public key of the confirmation key (`confirmPublicKey`, 32 bytes, base64url) of
 * `password` under `kdf`, from one Argon2id run: what register, a login and a password change send. `kdf` is checked as
 * in {@link deriveEmailLoginProof}; every secret is wiped before this returns.
 */
export async function deriveEmailCredentials(input: {
  password: string;
  kdf: PassphraseKdf;
  argon2id?: Argon2idFunction;
}): Promise<{ loginProof: string; confirmPublicKey: string }> {
  const kdf = checkPassphraseKdf(input.kdf);
  return withArgon2idOutput(input.password, kdf, input.argon2id, async (loginKey) => ({
    loginProof: proofOf(loginKey),
    confirmPublicKey: withConfirmKey(loginKey, (privateKey) => base64UrlEncode(ed25519.getPublicKey(privateKey))),
  }));
}

/**
 * The message the confirmation key signs (`emailConfirmationMessage` of wallet-api): the UTF-8 text
 * `dfx-wallet-email-transaction-confirmation:v1`, a line feed, then the 64 bytes of the challenge of `confirm/begin`.
 */
export function emailConfirmationMessage(challenge: Uint8Array): Uint8Array {
  return concatBytes(utf8ToBytes(`${EMAIL_CONFIRMATION_SIGNATURE_DOMAIN}\n`), challenge);
}

/**
 * The Ed25519 signature (64 bytes, base64url) of {@link emailConfirmationMessage} of `challenge` with the confirmation
 * key of `password` under `kdf` (checked as in {@link deriveEmailLoginProof}). Ed25519 is deterministic: the same key
 * and challenge give the same signature. Every secret is wiped before this returns.
 */
export async function signEmailConfirmation(input: {
  password: string;
  kdf: PassphraseKdf;
  challenge: Uint8Array;
  argon2id?: Argon2idFunction;
}): Promise<string> {
  const kdf = checkPassphraseKdf(input.kdf);
  const message = emailConfirmationMessage(input.challenge);
  return withArgon2idOutput(input.password, kdf, input.argon2id, async (loginKey) =>
    withConfirmKey(loginKey, (privateKey) => base64UrlEncode(ed25519.sign(message, privateKey))),
  );
}
