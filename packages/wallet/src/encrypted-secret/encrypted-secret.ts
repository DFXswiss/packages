import type { WalletSlotRequest } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { base64UrlDecode, base64UrlEncode, isBytes, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { randomBytes } from '../util/random';

/**
 * Secrets the device encrypts before they are stored on wallet-api (M-03 part B, decisions E-24, E-25, E-32 of
 * 2026-12-07). Envelope encryption with AES-256-GCM over WebCrypto: a random 256-bit data key encrypts the secret
 * (`payload`), and that data key is wrapped once per key slot. A `passkey-prf` slot's key comes from the second PRF
 * output of the passkey (its own PRF input, never the one the passkey wallet derives its seed from) through HKDF with
 * the wallet account and the credential in its info. A `passphrase` slot's key comes from the personal password with
 * Argon2id (`passphrase.ts`, wallet-api `passwordWallet`). The associated data binds the format version, the purpose, the
 * wallet account, the secret id, and for a slot also the slot id, kind, and the credential (`passkey-prf`) or the
 * Argon2id parameters as JSON text (`passphrase`), so a ciphertext cannot be moved to another account, secret, or slot
 * unnoticed:
 *
 *   payload: `dfx.swiss/encrypted-secret|v1|payload|<purpose>|<wallet account>|<secret id>`
 *   slot:    `dfx.swiss/encrypted-secret|v1|slot|<purpose>|<wallet account>|<secret id>|<slot id>|<kind>|<binding>`
 *
 * Nothing here sends anything anywhere; wallet-api stores the result and can open none of it.
 */

export const ENCRYPTED_SECRET_FORMAT_VERSION = 1;
export const ENCRYPTED_SECRET_ALG = 'A256GCM';
export const ENCRYPTED_SECRET_NONCE_BYTES = 12;
export const ENCRYPTED_SECRET_KEY_BYTES = 32;
export const ENCRYPTED_SECRET_WRAPPED_KEY_BYTES = 48;
export const ENCRYPTED_SECRET_MIN_CIPHERTEXT_BYTES = 32;
export const ENCRYPTED_SECRET_MAX_CIPHERTEXT_BYTES = 4096;
export const ENCRYPTED_SECRET_MAX_SLOTS = 10;

/** Label of the PRF input of the slot keys; the input is SHA-256 of it (`prf.eval.second`). */
export const ENCRYPTED_SECRET_PRF_LABEL = 'dfx.swiss/encrypted-secret/prf/v1';
/** HKDF-SHA-256 salt of the slot keys (UTF-8). */
export const ENCRYPTED_SECRET_KEK_SALT = 'dfx.swiss/encrypted-secret/kek/v1';

/**
 * `imported-seed`: BIP-39 words of another wallet; `wallet-seed`: the own seed of a password account (wallet-api
 * `passwordWallet`); `private-key`: an imported private key (wallet-api `walletManagement`).
 */
export type EncryptedSecretPurpose = 'imported-seed' | 'wallet-seed' | 'private-key';
export type EncryptedSlotKind = 'passkey-prf' | 'passphrase';

export interface EncryptedPayload {
  v: 1;
  alg: 'A256GCM';
  nonce: string;
  ciphertext: string;
}

/**
 * The Argon2id parameters of a `passphrase` slot, as wallet-api stores and answers them. Their JSON text without white
 * space, fields in exactly this order, is part of the slot's associated data (`passphraseKdfText`).
 */
export interface PassphraseKdf {
  name: 'argon2id';
  version: 19;
  memoryKiB: number;
  iterations: number;
  parallelism: 1;
  /** Base64url without padding. */
  salt: string;
}

export interface EncryptedSlot {
  v: 1;
  id: string;
  kind: EncryptedSlotKind;
  credentialId: string | null;
  /** Set exactly on a `passphrase` slot. */
  kdf?: PassphraseKdf | null;
  nonce: string;
  wrappedKey: string;
}

/** Where a secret belongs; every part goes into the associated data. */
export interface EncryptedSecretContext {
  purpose: EncryptedSecretPurpose;
  walletAccountId: string;
  secretId: string;
}

/**
 * The key of one `passkey-prf` slot, held only in memory: a non-extractable AES-GCM key and the identity it was
 * derived for. It cannot be exported, so a script that gets the object still cannot carry the key away.
 */
export interface SlotKey {
  kind: 'passkey-prf';
  walletAccountId: string;
  /** WebAuthn credential id, base64url. */
  credentialId: string;
  key: CryptoKey;
}

/**
 * The key of a `passphrase` slot, held only in memory: a non-extractable AES-GCM key derived from the personal password
 * with Argon2id (`derivePassphraseKey`), and the parameters it was derived with. The password is not kept.
 */
export interface PassphraseSlotKey {
  kind: 'passphrase';
  walletAccountId: string;
  kdf: PassphraseKdf;
  key: CryptoKey;
}

/** Any key that opens or adds a slot. */
export type SecretSlotKey = SlotKey | PassphraseSlotKey;

export type EncryptedSecretUnreadableReason =
  | 'no-slot'
  | 'slot-auth-failed'
  | 'payload-auth-failed'
  | 'unsupported-version'
  | 'malformed';

/** A secret that cannot be opened with the given key. Never carries key material or plaintext. */
export class EncryptedSecretUnreadableError extends WalletError {
  constructor(readonly reason: EncryptedSecretUnreadableReason) {
    super('encrypted-secret-unreadable', `The encrypted secret cannot be opened: ${reason}`);
  }
}

/** The PRF input of the slot keys, `prf.eval.second` of the login ceremony: SHA-256(UTF-8 label), 32 bytes. */
export function prfInputEncryptedSecretV1(): Uint8Array {
  return sha256(utf8ToBytes(ENCRYPTED_SECRET_PRF_LABEL));
}

function subtle(): SubtleCrypto {
  const value = globalThis.crypto?.subtle;
  if (!value) throw new WalletError('webcrypto-unavailable', 'WebCrypto (crypto.subtle) is not available');
  return value;
}

/** An `ArrayBuffer`-backed copy, the `BufferSource` WebCrypto takes. */
function buffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out;
}

/**
 * Runs `use` with a copy of secret bytes and wipes the copy afterwards, also on error. WebCrypto copies its input when
 * it is called, so the copy is not needed once the returned promise settles.
 */
async function withCopy<T>(bytes: Uint8Array, use: (copy: Uint8Array<ArrayBuffer>) => Promise<T>): Promise<T> {
  const copy = buffer(bytes);
  try {
    return await use(copy);
  } finally {
    wipeBytes(copy);
  }
}

function checkPart(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('|')) {
    throw new WalletError('invalid-encrypted-secret', `Invalid ${name}`);
  }
  return value;
}

function payloadAad(context: EncryptedSecretContext): Uint8Array {
  return utf8ToBytes(
    [
      'dfx.swiss/encrypted-secret',
      `v${ENCRYPTED_SECRET_FORMAT_VERSION}`,
      'payload',
      checkPart(context.purpose, 'purpose'),
      checkPart(context.walletAccountId, 'wallet account'),
      checkPart(context.secretId, 'secret id'),
    ].join('|'),
  );
}

/**
 * Floors and ceilings of the Argon2id parameters a stored slot may have, so a device opens every slot wallet-api has
 * ever accepted. A new slot has the lower memory ceiling {@link PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB}.
 */
export const PASSPHRASE_KDF_LIMITS = Object.freeze({
  minMemoryKiB: 65536,
  maxMemoryKiB: 1048576,
  minIterations: 3,
  maxIterations: 64,
  minSaltBytes: 16,
  maxSaltBytes: 64,
});

/**
 * Checks Argon2id parameters and returns them with exactly the fields of wallet-api in its order. Below a floor:
 * `kdf-too-weak`; any other deviation (another name, version or parallelism, a missing or extra field, a value that is
 * no integer, above a ceiling): `invalid-kdf`. A device never derives a key from parameters that fail here, so a
 * stored slot cannot weaken the derivation or make it unbounded.
 */
export function checkPassphraseKdf(value: unknown): PassphraseKdf {
  const kdf = value as Partial<PassphraseKdf> | null;
  const invalid = () => new WalletError('invalid-kdf', 'Invalid key derivation parameters');
  const keys = typeof kdf === 'object' && kdf !== null ? Object.keys(kdf).sort().join(',') : '';
  if (
    keys !== 'iterations,memoryKiB,name,parallelism,salt,version' ||
    kdf?.name !== 'argon2id' ||
    kdf.version !== 19 ||
    kdf.parallelism !== 1 ||
    !Number.isSafeInteger(kdf.memoryKiB) ||
    !Number.isSafeInteger(kdf.iterations) ||
    typeof kdf.salt !== 'string'
  ) {
    throw invalid();
  }
  let salt: Uint8Array;
  try {
    salt = base64UrlDecode(kdf.salt);
  } catch {
    throw invalid();
  }
  // Only the canonical spelling: the text enters the associated data, and wallet-api refuses any other.
  if (base64UrlEncode(salt) !== kdf.salt) throw invalid();
  const { memoryKiB, iterations } = kdf as PassphraseKdf;
  const limits = PASSPHRASE_KDF_LIMITS;
  if (memoryKiB > limits.maxMemoryKiB || iterations > limits.maxIterations || salt.length > limits.maxSaltBytes) {
    throw invalid();
  }
  if (memoryKiB < limits.minMemoryKiB || iterations < limits.minIterations || salt.length < limits.minSaltBytes) {
    throw new WalletError('kdf-too-weak', 'The key derivation parameters are below the floor');
  }
  return { name: 'argon2id', version: 19, memoryKiB, iterations, parallelism: 1, salt: kdf.salt as string };
}

/**
 * Memory ceiling of the Argon2id parameters of a new `passphrase` slot: 256 MiB, as wallet-api checks every slot it is
 * sent (README.md of wallet-api, "Password wallet"). Argon2id runs single-threaded in JavaScript on the device; a phone,
 * a browser extension or another later client must still unlock with the parameters a desktop chose, so no new slot asks
 * for more. A stored slot with more memory (up to {@link PASSPHRASE_KDF_LIMITS}) still opens.
 */
export const PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB = 262144;

/**
 * {@link checkPassphraseKdf} for the parameters of a new slot: also `invalid-kdf` when the memory is above
 * {@link PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB}, which wallet-api would refuse.
 */
export function checkNewPassphraseKdf(value: unknown): PassphraseKdf {
  const kdf = checkPassphraseKdf(value);
  if (kdf.memoryKiB > PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB) {
    throw new WalletError('invalid-kdf', 'The key derivation parameters are above the ceiling of a new slot');
  }
  return kdf;
}

/** The JSON text of Argon2id parameters without white space, fields in wallet-api's order (associated data). */
export function passphraseKdfText(kdf: PassphraseKdf): string {
  return JSON.stringify(checkPassphraseKdf(kdf));
}

/** What binds a slot to its key: the passkey of a `passkey-prf` slot, the parameters of a `passphrase` slot. */
function slotBinding(key: SecretSlotKey): string {
  return key.kind === 'passkey-prf' ? key.credentialId : passphraseKdfText(key.kdf);
}

function slotAad(context: EncryptedSecretContext, slotId: string, kind: EncryptedSlotKind, binding: string) {
  return utf8ToBytes(
    [
      'dfx.swiss/encrypted-secret',
      `v${ENCRYPTED_SECRET_FORMAT_VERSION}`,
      'slot',
      checkPart(context.purpose, 'purpose'),
      checkPart(context.walletAccountId, 'wallet account'),
      checkPart(context.secretId, 'secret id'),
      checkPart(slotId, 'slot id'),
      kind,
      checkPart(binding, kind === 'passkey-prf' ? 'credential' : 'key derivation'),
    ].join('|'),
  );
}

/**
 * The key of a `passkey-prf` slot from the second PRF output of a passkey: HKDF-SHA-256 with the salt
 * {@link ENCRYPTED_SECRET_KEK_SALT} and the info `passkey-prf|<walletAccountId>|<credentialId>`, imported as a
 * non-extractable AES-256-GCM key. The PRF output is wiped before this returns, also on error.
 */
export async function deriveSlotKey(input: {
  prfOutput: Uint8Array;
  walletAccountId: string;
  credentialId: string;
}): Promise<SlotKey> {
  const { prfOutput } = input;
  try {
    if (!isBytes(prfOutput) || prfOutput.length !== 32) {
      throw new WalletError('invalid-prf-output', 'The PRF output must be 32 bytes');
    }
    const walletAccountId = checkPart(input.walletAccountId, 'wallet account');
    const credentialId = checkPart(input.credentialId, 'credential');
    const crypto = subtle();
    const material = await withCopy(prfOutput, (copy) => crypto.importKey('raw', copy, 'HKDF', false, ['deriveKey']));
    const key = await crypto.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: buffer(utf8ToBytes(ENCRYPTED_SECRET_KEK_SALT)),
        info: buffer(utf8ToBytes(`passkey-prf|${walletAccountId}|${credentialId}`)),
      },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    return { kind: 'passkey-prf', walletAccountId, credentialId, key };
  } finally {
    wipeBytes(isBytes(prfOutput) ? prfOutput : undefined);
  }
}

/** Randomness of the format; injectable for the known-answer tests only. */
export interface EncryptedSecretRandom {
  bytes(length: number): Uint8Array;
  uuid(): string;
}

const SYSTEM_RANDOM: EncryptedSecretRandom = {
  bytes: randomBytes,
  uuid: () => globalThis.crypto.randomUUID(),
};

async function seal(key: CryptoKey, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const sealed = await withCopy(plaintext, (copy) =>
    subtle().encrypt({ name: 'AES-GCM', iv: buffer(nonce), additionalData: buffer(aad), tagLength: 128 }, key, copy),
  );
  return new Uint8Array(sealed);
}

async function open(
  key: CryptoKey,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
  reason: EncryptedSecretUnreadableReason,
): Promise<Uint8Array> {
  try {
    const opened = await subtle().decrypt(
      { name: 'AES-GCM', iv: buffer(nonce), additionalData: buffer(aad), tagLength: 128 },
      key,
      buffer(ciphertext),
    );
    return new Uint8Array(opened);
  } catch {
    throw new EncryptedSecretUnreadableError(reason);
  }
}

async function dataKey(raw: Uint8Array): Promise<CryptoKey> {
  return withCopy(raw, (copy) => subtle().importKey('raw', copy, 'AES-GCM', false, ['encrypt', 'decrypt']));
}

async function wrapSlot(
  context: EncryptedSecretContext,
  raw: Uint8Array,
  slotKey: SecretSlotKey,
  random: EncryptedSecretRandom,
): Promise<EncryptedSlot> {
  if (slotKey.walletAccountId !== context.walletAccountId) {
    throw new WalletError('invalid-encrypted-secret', 'The slot key belongs to another wallet account');
  }
  // Every slot this wraps is a new slot for wallet-api, so it takes the ceiling of a new slot before anything is sealed.
  const kdf = slotKey.kind === 'passphrase' ? checkNewPassphraseKdf(slotKey.kdf) : null;
  const binding = slotBinding(slotKey);
  const id = random.uuid();
  const nonce = random.bytes(ENCRYPTED_SECRET_NONCE_BYTES);
  const wrapped = await seal(slotKey.key, nonce, slotAad(context, id, slotKey.kind, binding), raw);
  const sealed = { nonce: base64UrlEncode(nonce), wrappedKey: base64UrlEncode(wrapped) };
  return slotKey.kind === 'passkey-prf'
    ? { v: 1, id, kind: 'passkey-prf', credentialId: slotKey.credentialId, ...sealed }
    : { v: 1, id, kind: 'passphrase', credentialId: null, kdf: kdf as PassphraseKdf, ...sealed };
}

/**
 * Encrypts `plaintext` for wallet-api: a fresh data key and nonce, one slot per given slot key (1 to 10). The data
 * key's bytes are wiped before this returns; the caller wipes `plaintext`.
 */
export async function encryptSecret(input: {
  context: EncryptedSecretContext;
  plaintext: Uint8Array;
  slotKeys: SecretSlotKey[];
  random?: EncryptedSecretRandom;
}): Promise<{ payload: EncryptedPayload; slots: EncryptedSlot[] }> {
  const { context, plaintext, slotKeys } = input;
  const random = input.random ?? SYSTEM_RANDOM;
  if (slotKeys.length === 0 || slotKeys.length > ENCRYPTED_SECRET_MAX_SLOTS) {
    throw new WalletError('invalid-encrypted-secret', 'An encrypted secret needs 1 to 10 slots');
  }
  if (slotKeys.filter((key) => key.kind === 'passphrase').length > 1) {
    throw new WalletError('invalid-encrypted-secret', 'An encrypted secret has at most one passphrase slot');
  }
  if (plaintext.length + 16 > ENCRYPTED_SECRET_MAX_CIPHERTEXT_BYTES) {
    throw new WalletError('invalid-encrypted-secret', 'The secret is too large');
  }
  const raw = random.bytes(ENCRYPTED_SECRET_KEY_BYTES);
  try {
    const nonce = random.bytes(ENCRYPTED_SECRET_NONCE_BYTES);
    const ciphertext = await seal(await dataKey(raw), nonce, payloadAad(context), plaintext);
    const slots: EncryptedSlot[] = [];
    for (const slotKey of slotKeys) slots.push(await wrapSlot(context, raw, slotKey, random));
    return {
      payload: { v: 1, alg: 'A256GCM', nonce: base64UrlEncode(nonce), ciphertext: base64UrlEncode(ciphertext) },
      slots,
    };
  } finally {
    wipeBytes(raw);
  }
}

/**
 * A slot as wallet-api takes it: a `passkey-prf` slot with its passkey, a `passphrase` slot with its parameters and
 * without `credentialId`. wallet-api checks every slot it is sent as a new slot, so the parameters take the ceiling of a
 * new slot ({@link checkNewPassphraseKdf}).
 */
export function slotRequest(slot: EncryptedSlot): WalletSlotRequest {
  const { id, nonce, wrappedKey } = slot;
  return slot.kind === 'passphrase'
    ? { v: 1, id, kind: 'passphrase', kdf: checkNewPassphraseKdf(slot.kdf), nonce, wrappedKey }
    : { v: 1, id, kind: 'passkey-prf', credentialId: slot.credentialId as string, nonce, wrappedKey };
}

function decode(value: unknown, length?: number): Uint8Array {
  try {
    if (typeof value !== 'string') throw new Error('not a string');
    const bytes = base64UrlDecode(value);
    if (length !== undefined && bytes.length !== length) throw new Error('length');
    return bytes;
  } catch {
    throw new EncryptedSecretUnreadableError('malformed');
  }
}

/** Whether a stored slot is one `slotKey` may open: its passkey, or a passphrase slot with the key's parameters. */
function slotOf(entry: EncryptedSlot | undefined, slotKey: SecretSlotKey): boolean {
  if (entry?.kind !== slotKey.kind) return false;
  if (slotKey.kind === 'passkey-prf') return entry.credentialId === slotKey.credentialId;
  try {
    return passphraseKdfText(entry.kdf as PassphraseKdf) === passphraseKdfText(slotKey.kdf);
  } catch {
    return false;
  }
}

/** The data key of the slot of `slotKey`; the caller wipes the returned bytes. */
async function unwrap(
  context: EncryptedSecretContext,
  slots: EncryptedSlot[],
  slotKey: SecretSlotKey,
): Promise<Uint8Array> {
  const candidates = (Array.isArray(slots) ? slots : []).filter((entry) => slotOf(entry, slotKey));
  if (candidates.length === 0 || slotKey.walletAccountId !== context.walletAccountId) {
    throw new EncryptedSecretUnreadableError('no-slot');
  }
  const binding = slotBinding(slotKey);
  // Every slot of this key is tried, so a bogus slot placed first cannot hide a valid one. When none opens, the
  // failure of the last slot tried is reported.
  let failure: EncryptedSecretUnreadableError = new EncryptedSecretUnreadableError('slot-auth-failed');
  for (const slot of candidates) {
    try {
      if (slot.v !== ENCRYPTED_SECRET_FORMAT_VERSION) throw new EncryptedSecretUnreadableError('unsupported-version');
      // A wrapped key of exactly 48 bytes opens to exactly the 32 bytes of a data key.
      return await open(
        slotKey.key,
        decode(slot.nonce, ENCRYPTED_SECRET_NONCE_BYTES),
        slotAad(context, slot.id, slotKey.kind, binding),
        decode(slot.wrappedKey, ENCRYPTED_SECRET_WRAPPED_KEY_BYTES),
        'slot-auth-failed',
      );
    } catch (error) {
      failure =
        error instanceof EncryptedSecretUnreadableError ? error : new EncryptedSecretUnreadableError('malformed');
    }
  }
  throw failure;
}

/**
 * The data key of a secret as a non-extractable AES-GCM key: its bytes exist only while it is imported and are wiped
 * at once, so the unlocked key can be kept in memory (until lock) without a way to read it out.
 */
export async function openDataKey(input: {
  context: EncryptedSecretContext;
  slots: EncryptedSlot[];
  slotKey: SecretSlotKey;
}): Promise<CryptoKey> {
  const raw = await unwrap(input.context, input.slots, input.slotKey);
  try {
    return await dataKey(raw);
  } finally {
    wipeBytes(raw);
  }
}

/** Opens a payload with an unlocked data key ({@link openDataKey}); the caller wipes the returned plaintext. */
export async function decryptPayload(input: {
  context: EncryptedSecretContext;
  payload: EncryptedPayload;
  dataKey: CryptoKey;
}): Promise<Uint8Array> {
  const { context, payload } = input;
  if (payload?.v !== ENCRYPTED_SECRET_FORMAT_VERSION || payload.alg !== ENCRYPTED_SECRET_ALG) {
    throw new EncryptedSecretUnreadableError('unsupported-version');
  }
  return open(
    input.dataKey,
    decode(payload.nonce, ENCRYPTED_SECRET_NONCE_BYTES),
    payloadAad(context),
    decode(payload.ciphertext),
    'payload-auth-failed',
  );
}

/**
 * Opens a secret with the key of one of its slots. Every failure is an {@link EncryptedSecretUnreadableError}: no slot
 * of this passkey (`no-slot`), a slot or payload that does not authenticate under this account, secret, and slot
 * (`slot-auth-failed`, `payload-auth-failed`), another format version, or a malformed field. The caller wipes the
 * returned plaintext.
 */
export async function decryptSecret(input: {
  context: EncryptedSecretContext;
  payload: EncryptedPayload;
  slots: EncryptedSlot[];
  slotKey: SecretSlotKey;
}): Promise<Uint8Array> {
  const { context, payload, slots, slotKey } = input;
  if (payload?.v !== ENCRYPTED_SECRET_FORMAT_VERSION || payload.alg !== ENCRYPTED_SECRET_ALG) {
    throw new EncryptedSecretUnreadableError('unsupported-version');
  }
  return decryptPayload({ context, payload, dataKey: await openDataKey({ context, slots, slotKey }) });
}

/**
 * A slot for another key of the same account (another passkey, or a new password): opens the data key with `slotKey`
 * and wraps it again with `newKey`. The payload stays as it is.
 */
export async function addSlot(input: {
  context: EncryptedSecretContext;
  slots: EncryptedSlot[];
  slotKey: SecretSlotKey;
  newKey: SecretSlotKey;
  random?: EncryptedSecretRandom;
}): Promise<EncryptedSlot> {
  const raw = await unwrap(input.context, input.slots, input.slotKey);
  try {
    return await wrapSlot(input.context, raw, input.newKey, input.random ?? SYSTEM_RANDOM);
  } finally {
    wipeBytes(raw);
  }
}
