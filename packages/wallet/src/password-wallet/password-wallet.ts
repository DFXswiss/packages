import type {
  WalletApi,
  WalletEncryptedSecret,
  WalletPassphraseSlotRequest,
  WalletSecretSlot,
  WalletSeedPasswordBeginResponse,
  WalletSeedState,
  WalletWebAuthnResponseJSON,
} from '@dfx.swiss/core';
import { isWalletFeatureDisabled } from '@dfx.swiss/core';
import type { BitcoinNetwork, WalletEnv } from '../config/environment';
import { KeyRing } from '../derivation/keyring';
import { mnemonicFromEntropy, normalizeMnemonicV1 } from '../derivation/v1';
import {
  EncryptedSecretContext,
  EncryptedSecretPurpose,
  EncryptedSecretRandom,
  EncryptedSecretUnreadableError,
  EncryptedSlot,
  PassphraseSlotKey,
  addSlot,
  decryptPayload,
  encryptSecret,
  openDataKey,
  passphraseKdfText,
  slotRequest,
} from '../encrypted-secret/encrypted-secret';
import {
  Argon2idFunction,
  checkNewPassword,
  derivePassphraseKey,
  newPassphraseKdf,
} from '../encrypted-secret/passphrase';
import { bytesToUtf8, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import type { KeyValueStore } from '../util/kv-store';
import { randomBytes } from '../util/random';

/** Longest time the data key of a password wallet may stay on a device ({@link PasswordWallet.rememberOnDevice}). */
export const DEVICE_UNLOCK_MAX_DAYS = 7;

/** Namespace of the device unlock entries in a {@link KeyValueStore}; the key is the wallet account id. */
export const DEVICE_UNLOCK_NAMESPACE = 'password-device-unlock';

/**
 * Namespace of the last use of a device unlock entry ({@link PasswordWallet.unlockOnDevice}), kept apart from the entry
 * so that only {@link PasswordWallet.rememberOnDevice} ever writes the data key; the key is the wallet account id.
 */
export const DEVICE_UNLOCK_USE_NAMESPACE = 'password-device-unlock-use';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What {@link PasswordWallet.rememberOnDevice} stores: the data key of the wallet seed as the non-extractable
 * `CryptoKey` itself (IndexedDB keeps it as a structured clone; its bytes cannot be read or exported), the id of the
 * secret it opens, when the password was entered (`createdAt`), when it ends, and `seenAt` (the same time as
 * `createdAt`; later uses go into {@link DeviceUnlockUse}). No password, no password key, no seed and no key bytes.
 */
interface DeviceUnlockEntry {
  v: 1;
  secretId: string;
  dataKey: CryptoKey;
  createdAt: string;
  expiresAt: string;
  seenAt: string;
}

/**
 * The last use of the device unlock entry with this `createdAt`, written by {@link PasswordWallet.unlockOnDevice} so a
 * device clock set back before that use ends the entry. It holds no key: a use written after the entry was removed
 * cannot open anything, and a use of an earlier entry (another `createdAt`) is ignored.
 */
interface DeviceUnlockUse {
  createdAt: string;
  seenAt: string;
}

function isDeviceDataKey(value: unknown): value is CryptoKey {
  const key = value as Partial<CryptoKey> | null;
  return typeof key === 'object' && key !== null && key.type === 'secret' && key.extractable === false;
}

/** Whether the stored value is still the entry that was read: not removed, and not replaced by a new password entry. */
function sameDeviceEntry(current: Partial<DeviceUnlockEntry> | undefined, entry: DeviceUnlockEntry): boolean {
  return (
    current?.secretId === entry.secretId &&
    current.createdAt === entry.createdAt &&
    current.expiresAt === entry.expiresAt
  );
}

/** BIP-39 entropy of a drawn wallet seed: 16 bytes, 12 English words, as the seed of derivation v1. */
export const WALLET_SEED_ENTROPY_BYTES = 16;

/** What the device encrypts as the wallet seed of a password account. Exists only in memory. */
export interface WalletSeedPlaintext {
  t: 'wallet-seed';
  v: 1;
  /** 12 English BIP-39 words, one space apart. */
  mnemonic: string;
  createdAt: string;
}

/** UTF-8 JSON bytes; the caller wipes them after encrypting. */
export function encodeWalletSeedPlaintext(plaintext: WalletSeedPlaintext): Uint8Array {
  return utf8ToBytes(JSON.stringify(plaintext));
}

/** Parses decrypted bytes; `invalid-wallet-seed` when they are not a wallet seed. */
export function decodeWalletSeedPlaintext(bytes: Uint8Array): WalletSeedPlaintext {
  let value: Partial<WalletSeedPlaintext>;
  try {
    value = JSON.parse(bytesToUtf8(bytes));
  } catch {
    throw new WalletError('invalid-wallet-seed', 'The wallet seed is not readable');
  }
  if (value?.t !== 'wallet-seed' || value.v !== 1 || typeof value.createdAt !== 'string') {
    throw new WalletError('invalid-wallet-seed', 'The wallet seed is not readable');
  }
  try {
    return {
      t: 'wallet-seed',
      v: 1,
      mnemonic: normalizeMnemonicV1(value.mnemonic as string),
      createdAt: value.createdAt,
    };
  } catch {
    throw new WalletError('invalid-wallet-seed', 'The wallet seed is not readable');
  }
}

export interface PasswordWalletDeps {
  api: WalletApi;
  bitcoinNetwork: BitcoinNetwork;
  env?: WalletEnv;
  regtestEnvs?: readonly WalletEnv[];
  /** Runs Argon2id; default in this thread (`nobleArgon2id`). An app may pass one that runs in its own worker. */
  argon2id?: Argon2idFunction;
  /**
   * Parameters of new slots; default 64 MiB and 3 passes. Values below wallet-api's floor are refused (`kdf-too-weak`),
   * and so is a memory above 256 MiB (`invalid-kdf`, `PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB`).
   */
  kdf?: { memoryKiB?: number; iterations?: number };
  /** Injectable randomness of the format, for tests only. */
  random?: EncryptedSecretRandom;
  now?: () => Date;
}

/** The wallet session of a `password` account. */
export interface PasswordWalletSession {
  token: string;
  walletAccountId: string;
}

/** Signs the step-up of a password change: a passkey assertion on these options, PRF results stripped. */
export type PasswordChangeAssertion = (options: WalletSeedPasswordBeginResponse) => Promise<WalletWebAuthnResponseJSON>;

/**
 * Sends the re-wrapped passphrase slots of a password change ({@link PasswordWallet.changePasswordWith}) with a step-up
 * of its own. It gets the session of the wallet and `checkUnlocked`, which throws `wallet-locked` when the wallet was
 * locked since the change began; it calls it right before it sends.
 */
export type PasswordChangeCommit = (
  slots: WalletSecretSlot<WalletPassphraseSlotRequest>[],
  context: { session: PasswordWalletSession; checkUnlocked: () => void },
) => Promise<void>;

/**
 * The assertion without `clientExtensionResults.prf`: one the app serialised itself may still carry the PRF output, which
 * never leaves the device (as `credentialToJSON` does for the passkey ceremonies).
 */
function withoutPrfResults(response: WalletWebAuthnResponseJSON): WalletWebAuthnResponseJSON {
  const results = response['clientExtensionResults'];
  if (results === null || typeof results !== 'object' || Array.isArray(results)) return response;
  const { prf: _prf, ...rest } = results as Record<string, unknown>;
  return { ...response, clientExtensionResults: rest };
}

interface ProtectedSecret {
  id: string;
  purpose: EncryptedSecretPurpose;
  slots: EncryptedSlot[];
}

function passphraseSlot(slots: EncryptedSlot[] | undefined): EncryptedSlot | undefined {
  return (Array.isArray(slots) ? slots : []).find((slot) => slot?.kind === 'passphrase');
}

/**
 * The wallet of a passkey without PRF (wallet-api `passwordWallet`): the device draws the seed, encrypts it under a
 * personal password (Argon2id, AES-256-GCM envelope of `encrypted-secret.ts`, purpose `wallet-seed`) and stores only the
 * ciphertext. Unlocking derives the password key and opens the data key as a non-extractable `CryptoKey`; both stay
 * in memory until {@link lock} (the app's auto-lock, sign-out), the password itself is never kept. Nothing here sends
 * the password, a derived key, a data key or the words: every request goes through `WalletApi` and carries only
 * ciphertexts, slots and the Argon2id parameters. There is no recovery of a lost password.
 */
export class PasswordWallet {
  private dataKey?: CryptoKey;
  private secret?: WalletEncryptedSecret;
  private passphraseKey?: PassphraseSlotKey;
  /** Counts {@link lock} calls, so work that was running during a lock drops what it built. */
  private generation = 0;

  constructor(
    private readonly deps: PasswordWalletDeps,
    private readonly session: PasswordWalletSession,
  ) {}

  /** The account's seed protection and its stored ciphertext (`GET wallet/seed`). */
  state(): Promise<WalletSeedState> {
    return this.deps.api.walletSeed(this.session.token);
  }

  /** Whether the data key of the wallet seed is held in memory. */
  get unlocked(): boolean {
    return this.dataKey !== undefined;
  }

  /**
   * The password key while unlocked: the slot key of the imported seeds and private keys of this account
   * (`ImportedWallets`, `WalletManagement`), so they open without asking again. Undefined after {@link lock}.
   */
  slotKey(): PassphraseSlotKey | undefined {
    return this.passphraseKey;
  }

  private context(secretId: string, purpose: EncryptedSecretPurpose = 'wallet-seed'): EncryptedSecretContext {
    return { purpose, walletAccountId: this.session.walletAccountId, secretId };
  }

  private random(): EncryptedSecretRandom {
    return this.deps.random ?? { bytes: randomBytes, uuid: () => globalThis.crypto.randomUUID() };
  }

  private derive(password: string, kdf: unknown): Promise<PassphraseSlotKey> {
    return derivePassphraseKey({
      password,
      kdf: kdf as PassphraseSlotKey['kdf'],
      walletAccountId: this.session.walletAccountId,
      argon2id: this.deps.argon2id,
    });
  }

  private newKdf() {
    return newPassphraseKdf({ ...this.deps.kdf, random: this.deps.random?.bytes });
  }

  private stillUnlocked(generation: number): void {
    if (generation !== this.generation) throw new WalletError('wallet-locked', 'The wallet was locked');
  }

  private async passwordState(): Promise<WalletSeedState> {
    const state = await this.state();
    if (state.seedProtection !== 'password') {
      throw new WalletError('seed-protection-mismatch', 'This wallet account derives its seed from the passkey');
    }
    return state;
  }

  private async ring(secret: WalletEncryptedSecret, dataKey: CryptoKey): Promise<KeyRing> {
    const bytes = await decryptPayload({ context: this.context(secret.id), payload: secret.payload, dataKey });
    try {
      const { mnemonic } = decodeWalletSeedPlaintext(bytes);
      return KeyRing.fromMnemonic(mnemonic, {
        bitcoinNetwork: this.deps.bitcoinNetwork,
        env: this.deps.env,
        regtestEnvs: this.deps.regtestEnvs,
      });
    } finally {
      wipeBytes(bytes);
    }
  }

  /**
   * Keeps the unlocked state, unless a lock came in between; then the ring is wiped and the call fails. A device unlock
   * has no password key (`key` undefined): {@link slotKey} stays undefined until the password is entered.
   */
  private remember(
    generation: number,
    ring: KeyRing,
    unlocked: { secret: WalletEncryptedSecret; dataKey: CryptoKey; key?: PassphraseSlotKey },
  ): KeyRing {
    try {
      this.stillUnlocked(generation);
    } catch (error) {
      ring.wipe();
      throw error;
    }
    this.secret = unlocked.secret;
    this.dataKey = unlocked.dataKey;
    this.passphraseKey = unlocked.key;
    return ring;
  }

  /**
   * Sets up the wallet of a new `password` account before it shows an address: draws 16 bytes of entropy (12 words),
   * encrypts them under `password`, stores the ciphertext (`POST wallet/seed`), checks that the stored slot opens, and
   * returns the key ring. Refused for a `prf` account (`seed-protection-mismatch`), when a seed is stored already
   * (`wallet-seed-exists`), and for a password shorter than `PASSWORD_MIN_LENGTH` (`weak-password`).
   */
  async create(password: string): Promise<KeyRing> {
    checkNewPassword(password);
    const generation = this.generation;
    const state = await this.passwordState();
    if (state.walletSeed) throw new WalletError('wallet-seed-exists', 'The wallet seed is stored already');
    const random = this.random();
    const entropy = random.bytes(WALLET_SEED_ENTROPY_BYTES);
    let mnemonic: string;
    try {
      mnemonic = mnemonicFromEntropy(entropy);
    } finally {
      wipeBytes(entropy);
    }
    const key = await this.derive(password, this.newKdf());
    const id = random.uuid();
    const createdAt = (this.deps.now?.() ?? new Date()).toISOString();
    const bytes = encodeWalletSeedPlaintext({ t: 'wallet-seed', v: 1, mnemonic, createdAt });
    try {
      const { payload, slots } = await encryptSecret({
        context: this.context(id),
        plaintext: bytes,
        slotKeys: [key],
        random,
      });
      // A lock while the seed was drawn or encrypted ends the setup before anything is stored.
      this.stillUnlocked(generation);
      const stored = await this.deps.api.storeWalletSeed(
        { id, payload, slots: [slotRequest(slots[0]) as WalletPassphraseSlotRequest] },
        this.session.token,
      );
      // What the service stored must open with this password before the wallet is used.
      const dataKey = await openDataKey({
        context: this.context(id),
        slots: stored.slots as EncryptedSlot[],
        slotKey: key,
      });
      return this.remember(generation, await this.ring(stored, dataKey), { secret: stored, dataKey, key });
    } finally {
      wipeBytes(bytes);
    }
  }

  /**
   * Opens the stored wallet seed with `password`. A wrong password fails with `EncryptedSecretUnreadableError`
   * (`slot-auth-failed`); a `password` account without a stored seed with `wallet-seed-missing` (set it up with
   * {@link create}).
   */
  async unlock(password: string): Promise<KeyRing> {
    const generation = this.generation;
    const { walletSeed } = await this.passwordState();
    if (!walletSeed) throw new WalletError('wallet-seed-missing', 'No wallet seed is stored yet');
    const slot = passphraseSlot(walletSeed.slots as EncryptedSlot[]);
    if (!slot) throw new EncryptedSecretUnreadableError('no-slot');
    const key = await this.derive(password, slot.kdf);
    const dataKey = await openDataKey({
      context: this.context(walletSeed.id),
      slots: walletSeed.slots as EncryptedSlot[],
      slotKey: key,
    });
    return this.remember(generation, await this.ring(walletSeed, dataKey), { secret: walletSeed, dataKey, key });
  }

  /**
   * The password key from `password` alone, without opening the wallet seed: Argon2id with the parameters of the
   * stored seed's passphrase slot (as {@link unlock}), checked against that slot, whose data key opens as a
   * non-extractable `CryptoKey` and is dropped; the seed's payload is not decrypted. For a wallet opened with
   * {@link unlockOnDevice}, which holds no password key: the app gets the slot key of new imports and private keys
   * (`ImportedWallets`, `WalletManagement`) without a lock and a new unlock. While this instance holds the same seed,
   * {@link slotKey} answers the key afterwards (and {@link rememberOnDevice} may renew the entry). A wrong password fails
   * as in {@link unlock} (`EncryptedSecretUnreadableError`, `slot-auth-failed`), as do `wallet-seed-missing`,
   * `seed-protection-mismatch` and a seed without a passphrase slot (`no-slot`); a lock meanwhile with `wallet-locked`.
   * Argon2id wipes the password bytes and its output (`derivePassphraseKey`); no key bytes stay in memory.
   */
  async slotKeyFromPassword(password: string): Promise<PassphraseSlotKey> {
    const generation = this.generation;
    const { walletSeed } = await this.passwordState();
    if (!walletSeed) throw new WalletError('wallet-seed-missing', 'No wallet seed is stored yet');
    const slot = passphraseSlot(walletSeed.slots as EncryptedSlot[]);
    if (!slot) throw new EncryptedSecretUnreadableError('no-slot');
    const key = await this.derive(password, slot.kdf);
    // The check: the stored slot opens with this key (a wrong password fails here); its data key is not kept.
    await openDataKey({
      context: this.context(walletSeed.id),
      slots: walletSeed.slots as EncryptedSlot[],
      slotKey: key,
    });
    this.stillUnlocked(generation);
    // Held only while this instance is unlocked with this very seed (`secret` and `dataKey` are set together).
    if (this.secret?.id === walletSeed.id) this.passphraseKey = key;
    return key;
  }

  /** A new key ring from the held data key, without the password (e.g. after the app wiped its ring). */
  async keys(): Promise<KeyRing> {
    const { secret, dataKey } = this;
    if (!secret || !dataKey) throw new WalletError('wallet-locked', 'The wallet is locked');
    const generation = this.generation;
    const ring = await this.ring(secret, dataKey);
    try {
      this.stillUnlocked(generation);
    } catch (error) {
      ring.wipe();
      throw error;
    }
    return ring;
  }

  /**
   * Whether wallet-api offers wallet management: false only when `features.walletManagement` of `GET /wallet/config`
   * says so. An older wallet-api without `features`, a feature list without the switch and a config that cannot be read
   * count as offered, so the wallet list is asked as before: a password change must never leave out a private key that
   * wallet-api holds (409 `PassphraseSlotsMismatch`).
   */
  private async walletManagementOffered(): Promise<boolean> {
    try {
      return (await this.deps.api.config()).features?.walletManagement !== false;
    } catch {
      return true;
    }
  }

  /**
   * Every secret of the account with a passphrase slot: the wallet seed, the imported seeds, and the private-key wallets
   * (wallet management; not asked while wallet-api's config switches it off, and skipped on its 403
   * `WalletFeatureDisabled`). The imported seeds are always read: wallet-api answers them whatever the app shows.
   */
  private async protectedSecrets(): Promise<ProtectedSecret[]> {
    const { token } = this.session;
    const secrets: ProtectedSecret[] = [];
    const add = (id: string, purpose: EncryptedSecretPurpose, slots: EncryptedSlot[]) => {
      if (passphraseSlot(slots) && !secrets.some((entry) => entry.id === id)) secrets.push({ id, purpose, slots });
    };
    const { walletSeed } = await this.passwordState();
    if (walletSeed) add(walletSeed.id, 'wallet-seed', walletSeed.slots as EncryptedSlot[]);
    for (const seed of (await this.deps.api.importedSeeds(token)).items) {
      add(seed.id, 'imported-seed', seed.slots as EncryptedSlot[]);
    }
    if (!(await this.walletManagementOffered())) return secrets;
    try {
      for (const wallet of (await this.deps.api.wallets(token)).items) {
        if (wallet.kind === 'private-key' && wallet.secret) {
          add(wallet.id, 'private-key', wallet.secret.slots as EncryptedSlot[]);
        }
      }
    } catch (error) {
      if (!isWalletFeatureDisabled(error)) throw error;
    }
    return secrets;
  }

  /**
   * Changes the password of every passphrase slot of the account at once (`POST wallet/seed/password`): each data key
   * is opened with `currentPassword` and wrapped again under `newPassword` with a fresh salt; no payload changes. The
   * service needs a fresh passkey assertion (`assert`), asked only after every slot opened, so a wrong current password
   * fails (`slot-auth-failed`) before the passkey prompt and changes nothing. While unlocked, {@link slotKey} is the new
   * password key afterwards; objects made with the old one (`ImportedWallets`, `WalletManagement`) are made again with it.
   */
  async changePassword(input: {
    currentPassword: string;
    newPassword: string;
    assert: PasswordChangeAssertion;
  }): Promise<void> {
    await this.changePasswordWith({
      currentPassword: input.currentPassword,
      newPassword: input.newPassword,
      commit: async (slots, { session, checkUnlocked }) => {
        const options = await this.deps.api.seedPasswordBegin(session.token);
        const response = withoutPrfResults(await input.assert(options));
        checkUnlocked();
        await this.deps.api.changeSeedPassword({ slots, challengeId: options.challengeId, response }, session.token);
      },
    });
  }

  /**
   * The password change with a step-up of the caller's own: every passphrase slot of the account is re-wrapped as in
   * {@link changePassword} (a wrong `currentPassword` fails with `slot-auth-failed` before `commit` runs and changes
   * nothing), then `commit` sends the new slots with its step-up; it calls `checkUnlocked` right before it sends, so a
   * lock meanwhile ends it with `wallet-locked`. `EmailPasswordWallet.changePassword` uses it with the login proof of an
   * e-mail account; a passkey account uses {@link changePassword}. While unlocked, {@link slotKey} is the new password
   * key afterwards.
   */
  async changePasswordWith(input: {
    currentPassword: string;
    newPassword: string;
    commit: PasswordChangeCommit;
  }): Promise<void> {
    checkNewPassword(input.newPassword);
    const generation = this.generation;
    const secrets = await this.protectedSecrets();
    if (secrets.length === 0) throw new WalletError('wallet-seed-missing', 'No wallet seed is stored yet');
    const newKey = await this.derive(input.newPassword, this.newKdf());
    // One derivation per set of parameters: the slots of this device share them, each other set costs one more.
    const currentKeys = new Map<string, PassphraseSlotKey>();
    const slots: WalletSecretSlot<WalletPassphraseSlotRequest>[] = [];
    for (const secret of secrets) {
      const kdf = (passphraseSlot(secret.slots) as EncryptedSlot).kdf;
      const text = passphraseKdfText(kdf as PassphraseSlotKey['kdf']);
      let current = currentKeys.get(text);
      if (!current) {
        current = await this.derive(input.currentPassword, kdf);
        currentKeys.set(text, current);
      }
      const slot = await addSlot({
        context: this.context(secret.id, secret.purpose),
        slots: secret.slots,
        slotKey: current,
        newKey,
        random: this.deps.random,
      });
      slots.push({ secretId: secret.id, slot: slotRequest(slot) as WalletPassphraseSlotRequest });
    }
    this.stillUnlocked(generation);
    await input.commit(slots, {
      session: this.session,
      checkUnlocked: () => this.stillUnlocked(generation),
    });
    if (this.dataKey) this.passphraseKey = newKey;
  }

  private now(): number {
    return (this.deps.now?.() ?? new Date()).getTime();
  }

  /**
   * The valid device unlock entry of this account, or undefined. An entry is removed when it is malformed, has ended,
   * spans more than {@link DEVICE_UNLOCK_MAX_DAYS}, or when the device clock now reads earlier than the password entry or
   * the entry's last use (a clock set back; a malformed use of this entry counts as such). A clock set back between two
   * uses within the span is not detected: the expiry is a promise of this device's clock, not of wallet-api.
   */
  private async deviceEntry(store: KeyValueStore): Promise<DeviceUnlockEntry | undefined> {
    const account = this.session.walletAccountId;
    const entry = await store.get<Partial<DeviceUnlockEntry>>(DEVICE_UNLOCK_NAMESPACE, account);
    if (entry === undefined) return undefined;
    const use = await store.get<Partial<DeviceUnlockUse>>(DEVICE_UNLOCK_USE_NAMESPACE, account);
    const time = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : NaN);
    const createdAt = time(entry?.createdAt);
    const expiresAt = time(entry?.expiresAt);
    const usedAt = use?.createdAt === entry?.createdAt ? time(use?.seenAt) : -Infinity;
    const seenAt = Math.max(time(entry?.seenAt), usedAt);
    const now = this.now();
    const valid =
      entry?.v === 1 &&
      typeof entry.secretId === 'string' &&
      isDeviceDataKey(entry.dataKey) &&
      createdAt <= seenAt &&
      seenAt <= now &&
      now < expiresAt &&
      expiresAt - createdAt <= DEVICE_UNLOCK_MAX_DAYS * DAY_MS;
    if (valid) return entry as DeviceUnlockEntry;
    await this.forgetOnDevice(store);
    return undefined;
  }

  /**
   * Keeps the wallet unlocked on this device (opt-in, off unless the app calls this): stores the held data key of the
   * wallet seed in `store` (the app's IndexedDB) for `days` (a whole number from 1 to {@link DEVICE_UNLOCK_MAX_DAYS})
   * and returns when it ends. The key stays a non-extractable `CryptoKey`: neither the app nor a script on the page can
   * read its bytes, and nothing is sent. {@link unlockOnDevice} opens the wallet with it after the app's passkey sign-in.
   * Only after the password was entered on this instance ({@link create}, {@link unlock}, {@link changePassword}): a
   * wallet opened from the device cannot renew its own entry (`password-required`). Refused while locked
   * (`wallet-locked`) and for another number of days (`invalid-device-unlock-days`).
   */
  async rememberOnDevice(input: { store: KeyValueStore; days: number }): Promise<Date> {
    const { secret, dataKey } = this;
    if (!secret || !dataKey) throw new WalletError('wallet-locked', 'The wallet is locked');
    if (!this.passphraseKey) {
      throw new WalletError('password-required', 'Enter the password to keep the wallet unlocked on this device');
    }
    const { days } = input;
    if (!Number.isInteger(days) || days < 1 || days > DEVICE_UNLOCK_MAX_DAYS) {
      throw new WalletError(
        'invalid-device-unlock-days',
        `The wallet stays unlocked for 1 to ${DEVICE_UNLOCK_MAX_DAYS} days`,
      );
    }
    const now = this.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + days * DAY_MS);
    const entry: DeviceUnlockEntry = {
      v: 1,
      secretId: secret.id,
      dataKey,
      createdAt,
      expiresAt: expiresAt.toISOString(),
      seenAt: createdAt,
    };
    await input.store.set(DEVICE_UNLOCK_NAMESPACE, this.session.walletAccountId, entry);
    return expiresAt;
  }

  /**
   * Opens the wallet with the data key {@link rememberOnDevice} kept on this device, without the password. The app calls
   * it only after a passkey sign-in of this account (wallet-api checked the passkey's user verification). Undefined
   * when no valid entry exists, when it has ended, or when the stored seed is another one or does not open with it;
   * such an entry is removed and the password is needed. Refused for a `prf` account (`seed-protection-mismatch`).
   * Opened this way, {@link slotKey} is undefined (the password key exists only after the password was entered), unless
   * this instance already held the same seed with its password key, which it keeps. Each use records its time in a
   * record of its own without the key ({@link DEVICE_UNLOCK_USE_NAMESPACE}); the entry with the key is never written
   * here, so a removed entry is never written back. An entry removed ({@link forgetOnDevice}, also in another tab) or
   * written anew while the seed was read opens nothing; a lock in that time fails with `wallet-locked`.
   */
  async unlockOnDevice(store: KeyValueStore): Promise<KeyRing | undefined> {
    const generation = this.generation;
    const entry = await this.deviceEntry(store);
    if (!entry) return undefined;
    const { walletSeed } = await this.passwordState();
    let ring: KeyRing | undefined;
    if (walletSeed?.id === entry.secretId) {
      try {
        ring = await this.ring(walletSeed, entry.dataKey);
      } catch {
        ring = undefined;
      }
    }
    if (!walletSeed || !ring) {
      await this.forgetOnDevice(store);
      return undefined;
    }
    try {
      // While the seed was read, a lock or a forgetOnDevice (also of another tab) may have come: then nothing opens. A
      // removal after this check leaves at most a use record without a key behind.
      this.stillUnlocked(generation);
      const current = await store.get<Partial<DeviceUnlockEntry>>(
        DEVICE_UNLOCK_NAMESPACE,
        this.session.walletAccountId,
      );
      if (!sameDeviceEntry(current, entry)) {
        ring.wipe();
        return undefined;
      }
      const use: DeviceUnlockUse = { createdAt: entry.createdAt, seenAt: new Date(this.now()).toISOString() };
      await store.set(DEVICE_UNLOCK_USE_NAMESPACE, this.session.walletAccountId, use);
    } catch (error) {
      ring.wipe();
      throw error;
    }
    const key = this.dataKey && this.secret?.id === walletSeed.id ? this.passphraseKey : undefined;
    return this.remember(generation, ring, { secret: walletSeed, dataKey: entry.dataKey, key });
  }

  /** When the device unlock of this account ends, or undefined when there is none (an invalid one is removed). */
  async deviceUnlockUntil(store: KeyValueStore): Promise<Date | undefined> {
    const entry = await this.deviceEntry(store);
    return entry ? new Date(entry.expiresAt) : undefined;
  }

  /**
   * Removes the device unlock of this account from `store` (switched off, sign-out of this device, revoke): the entry
   * with the key first, then its use record.
   */
  async forgetOnDevice(store: KeyValueStore): Promise<void> {
    await store.delete(DEVICE_UNLOCK_NAMESPACE, this.session.walletAccountId);
    await store.delete(DEVICE_UNLOCK_USE_NAMESPACE, this.session.walletAccountId);
  }

  /**
   * Drops the data key, the password key and the stored ciphertext (auto-lock, sign-out). It cannot take back what was
   * handed out: the caller wipes its rings and the objects made with {@link slotKey} (`ImportedWallets.wipe()`,
   * `WalletManagement.wipe()`) at the same time, as it does for the passkey's slot key. A device unlock entry stays
   * ({@link forgetOnDevice} removes it).
   */
  lock(): void {
    this.generation++;
    this.dataKey = undefined;
    this.passphraseKey = undefined;
    this.secret = undefined;
  }
}
