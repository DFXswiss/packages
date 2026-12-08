import type {
  WalletApi,
  WalletEncryptedSecret,
  WalletPassphraseSlotRequest,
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
import { randomBytes } from '../util/random';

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
  /** Parameters of new slots; default 64 MiB and 3 passes. Values below wallet-api's floor are refused. */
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

  /** Keeps the unlocked state, unless a lock came in between; then the ring is wiped and the call fails. */
  private remember(
    generation: number,
    ring: KeyRing,
    unlocked: { secret: WalletEncryptedSecret; dataKey: CryptoKey; key: PassphraseSlotKey },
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
   * Every secret of the account with a passphrase slot: the wallet seed, the imported seeds, and the private-key wallets
   * (wallet management; skipped while its switch is off).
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
    checkNewPassword(input.newPassword);
    const generation = this.generation;
    const secrets = await this.protectedSecrets();
    if (secrets.length === 0) throw new WalletError('wallet-seed-missing', 'No wallet seed is stored yet');
    const newKey = await this.derive(input.newPassword, this.newKdf());
    // One derivation per set of parameters: the slots of this device share them, each other set costs one more.
    const currentKeys = new Map<string, PassphraseSlotKey>();
    const slots: { secretId: string; slot: WalletPassphraseSlotRequest }[] = [];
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
    const options = await this.deps.api.seedPasswordBegin(this.session.token);
    const response = withoutPrfResults(await input.assert(options));
    this.stillUnlocked(generation);
    await this.deps.api.changeSeedPassword({ slots, challengeId: options.challengeId, response }, this.session.token);
    if (this.dataKey) this.passphraseKey = newKey;
  }

  /**
   * Drops the data key, the password key and the stored ciphertext (auto-lock, sign-out). It cannot take back what was
   * handed out: the caller wipes its rings and the objects made with {@link slotKey} (`ImportedWallets.wipe()`,
   * `WalletManagement.wipe()`) at the same time, as it does for the passkey's slot key.
   */
  lock(): void {
    this.generation++;
    this.dataKey = undefined;
    this.passphraseKey = undefined;
    this.secret = undefined;
  }
}
