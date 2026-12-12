import type {
  WalletApi,
  WalletBitcoinBlockchain,
  WalletEncryptedPayload,
  WalletListEntry,
  WalletPrivateKeyWalletRequest,
  WalletXpubCandidates,
} from '@dfx.swiss/core';
import type { BitcoinNetwork, WalletEnv } from '../config/environment';
import {
  EncryptedSecretContext,
  EncryptedSecretRandom,
  EncryptedSecretUnreadableError,
  EncryptedSlot,
  SecretSlotKey,
  decryptSecret,
  encryptSecret,
  slotRequest,
} from '../encrypted-secret/encrypted-secret';
import { ImportedWalletEntry, ImportedWallets } from '../imported-seed/imported-wallets';
import { decodeImportedSeedPlaintext, normalizeImportName } from '../imported-seed/payload';
import type { ImportScriptType } from '../imported-seed/script-types';
import { bytesToHex, bytesToUtf8, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { looksLikePlaintextSecret, parseExtendedPublicKey, parseWif } from './keys';
import { parseAccountDescriptor } from './recognize';

/** What the device encrypts for one private-key wallet. Exists only in memory; the service stores it encrypted. */
export interface PrivateKeyPlaintext {
  t: 'private-key';
  v: 1;
  /** The key as the user gave it (WIF), so its network and compression stay with it. */
  wif: string;
  name: string;
  createdAt: string;
}

/** UTF-8 JSON bytes; the caller wipes them after encrypting. */
export function encodePrivateKeyPlaintext(plaintext: PrivateKeyPlaintext): Uint8Array {
  return utf8ToBytes(JSON.stringify(plaintext));
}

/** Parses decrypted bytes; `invalid-private-key-wallet` when they are not a private-key wallet. */
export function decodePrivateKeyPlaintext(bytes: Uint8Array): PrivateKeyPlaintext {
  let value: Partial<PrivateKeyPlaintext>;
  try {
    value = JSON.parse(bytesToUtf8(bytes));
  } catch {
    throw new WalletError('invalid-private-key-wallet', 'The private key is not readable');
  }
  if (
    value?.t !== 'private-key' ||
    value.v !== 1 ||
    typeof value.wif !== 'string' ||
    typeof value.createdAt !== 'string'
  ) {
    throw new WalletError('invalid-private-key-wallet', 'The private key is not readable');
  }
  return {
    t: 'private-key',
    v: 1,
    wif: value.wif,
    name: normalizeImportName(value.name as string),
    createdAt: value.createdAt,
  };
}

function context(walletAccountId: string, secretId: string): EncryptedSecretContext {
  return { purpose: 'private-key', walletAccountId, secretId };
}

/**
 * The request of `POST wallet/wallets/private-key` for a WIF key: the key, its name and the time are encrypted on this
 * device under `slotKeys` (purpose `private-key`, the envelope of the imported seeds; a passkey PRF key or a password
 * key); only the public key goes in plaintext. The key is checked against `network` first.
 */
export async function buildPrivateKeyWalletRequest(input: {
  wif: string;
  name: string;
  blockchain: WalletBitcoinBlockchain;
  bitcoinNetwork: BitcoinNetwork;
  walletAccountId: string;
  slotKeys: SecretSlotKey[];
  random?: EncryptedSecretRandom;
  now?: Date;
}): Promise<WalletPrivateKeyWalletRequest> {
  // Passkey (PRF) and password keys alike; wallet-api answers 400 `SlotKindNotSupported` for a passphrase slot while
  // its switch `passwordWallet` is off.
  const wif = typeof input.wif === 'string' ? input.wif.trim() : '';
  const { privateKey, publicKey } = parseWif(wif, input.bitcoinNetwork);
  wipeBytes(privateKey);
  const name = normalizeImportName(input.name);
  const id = input.random ? input.random.uuid() : globalThis.crypto.randomUUID();
  const createdAt = (input.now ?? new Date()).toISOString();
  const bytes = encodePrivateKeyPlaintext({ t: 'private-key', v: 1, wif, name, createdAt });
  try {
    const { payload, slots } = await encryptSecret({
      context: context(input.walletAccountId, id),
      plaintext: bytes,
      slotKeys: input.slotKeys,
      random: input.random,
    });
    return {
      id,
      payload,
      slots: slots.map(slotRequest),
      blockchain: input.blockchain,
      publicKey: bytesToHex(publicKey),
    };
  } finally {
    wipeBytes(bytes);
  }
}

/** Opens the ciphertext of a private-key wallet with one of its slot keys; the caller drops the result after use. */
export async function decryptPrivateKeyWallet(input: {
  walletAccountId: string;
  id: string;
  secret: { payload: WalletEncryptedPayload; slots: EncryptedSlot[] };
  slotKey: SecretSlotKey;
}): Promise<PrivateKeyPlaintext> {
  const bytes = await decryptSecret({
    context: context(input.walletAccountId, input.id),
    payload: input.secret.payload,
    slots: input.secret.slots,
    slotKey: input.slotKey,
  });
  try {
    return decodePrivateKeyPlaintext(bytes);
  } finally {
    wipeBytes(bytes);
  }
}

export interface WalletManagementDeps {
  api: WalletApi;
  blockchain: WalletBitcoinBlockchain;
  bitcoinNetwork: BitcoinNetwork;
  /** For `addSeed` on regtest, as `ImportedWalletsDeps` (the gate of `KeyRing`). */
  env?: WalletEnv;
  regtestEnvs?: readonly WalletEnv[];
  /** Injectable randomness of the format, for tests only. */
  random?: EncryptedSecretRandom;
  now?: () => Date;
}

/** The session: the wallet token and the key that opens this account's secrets (passkey PRF or password). */
export interface WalletManagementSession {
  token: string;
  walletAccountId: string;
  slotKey?: SecretSlotKey;
}

/**
 * One wallet of the list with the name this device can read: a `seed` or `private-key` wallet's name from its
 * ciphertext (`readable` false when the key of this session opens none of its slots); an `address` or `xpub` wallet's
 * name as wallet-api stores it (feature `walletNames`), null without one, while the feature is off and for the passkey
 * wallet.
 */
export interface ManagedWallet {
  wallet: WalletListEntry;
  name: string | null;
  readable: boolean;
}

/** Options of a new watch-only wallet. */
export interface WatchOnlyWalletOptions {
  /**
   * The name wallet-api stores with the wallet (feature `walletNames`): it trims it and takes 1 to 64 characters
   * without control characters (400 `WalletNameInvalid` otherwise); null or absent for none.
   */
  name?: string | null;
}

/** The `name` field of a create request: only when the caller gave one, so an older wallet-api sees the old body. */
function watchOnlyName(name: string | null | undefined): { name?: string | null } {
  return name === undefined ? {} : { name };
}

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown })?.code;
}

/**
 * The wallets of an account (wallet-api `walletManagement`): watch-only wallets from addresses or an account extended
 * public key, and private keys encrypted on this device. Every input is checked here before anything is sent, and a
 * secret pasted where a watch-only key belongs is refused on the device. Nothing here opens a connection except
 * through `WalletApi`.
 */
export class WalletManagement {
  private slotKey?: SecretSlotKey;
  private readonly session: Omit<WalletManagementSession, 'slotKey'>;
  /** Counts {@link wipe} calls, so work that was running during a lock hands out and stores nothing. */
  private generation = 0;
  /** The seeds of `addSeed`; wiped with this object. */
  private readonly imports: ImportedWallets;

  constructor(
    private readonly deps: WalletManagementDeps,
    session: WalletManagementSession,
  ) {
    this.session = { token: session.token, walletAccountId: session.walletAccountId };
    this.slotKey = session.slotKey;
    this.imports = new ImportedWallets(deps, session);
  }

  private key(): SecretSlotKey {
    if (!this.slotKey) throw new WalletError('wallet-locked', 'The wallet is locked');
    return this.slotKey;
  }

  private stillUnlocked(generation: number): void {
    if (generation !== this.generation) throw new WalletError('wallet-locked', 'The wallet was locked');
  }

  private async name(wallet: WalletListEntry): Promise<string> {
    const secret = wallet.secret as { payload: WalletEncryptedPayload; slots: EncryptedSlot[] };
    if (wallet.kind === 'private-key') {
      const plaintext = await decryptPrivateKeyWallet({
        walletAccountId: this.session.walletAccountId,
        id: wallet.id,
        secret,
        slotKey: this.key(),
      });
      return plaintext.name;
    }
    const bytes = await decryptSecret({
      context: { purpose: 'imported-seed', walletAccountId: this.session.walletAccountId, secretId: wallet.id },
      payload: secret.payload,
      slots: secret.slots,
      slotKey: this.key(),
    });
    try {
      return decodeImportedSeedPlaintext(bytes).name;
    } finally {
      wipeBytes(bytes);
    }
  }

  /** The wallets of the account, the passkey wallet first, with the names this session can decrypt. */
  async list(): Promise<ManagedWallet[]> {
    const generation = this.generation;
    const { items } = await this.deps.api.wallets(this.session.token);
    const result: ManagedWallet[] = [];
    for (const wallet of items) {
      if (!wallet.secret) {
        result.push({ wallet, name: wallet.name ?? null, readable: true });
        continue;
      }
      try {
        result.push({ wallet, name: await this.name(wallet), readable: true });
      } catch (error) {
        if (!(error instanceof EncryptedSecretUnreadableError) && !(error instanceof WalletError)) throw error;
        result.push({ wallet, name: null, readable: false });
      }
    }
    // Names decrypted before a lock are not handed out after it.
    this.stillUnlocked(generation);
    return result;
  }

  /**
   * A watch-only wallet of 1 to 50 addresses. A pasted secret is refused here (`plaintext-secret-refused`). `name` is
   * stored by wallet-api with the new wallet (feature `walletNames`; ignored while it is off).
   */
  async addAddresses(addresses: string[], options?: WatchOnlyWalletOptions): Promise<WalletListEntry> {
    const list = (Array.isArray(addresses) ? addresses : []).map((address) => String(address).trim());
    if (list.length === 0 || list.length > 50) {
      throw new WalletError('invalid-address', 'A watch-only wallet needs 1 to 50 addresses');
    }
    // The list as a whole: words split over several entries are a mnemonic as well.
    if (looksLikePlaintextSecret(list)) {
      throw new WalletError('plaintext-secret-refused', 'This is a secret, not an address: it is not sent');
    }
    const name = watchOnlyName(options?.name);
    return this.deps.api.createAddressWallet(
      { blockchain: this.deps.blockchain, addresses: list, ...name },
      this.session.token,
    );
  }

  /**
   * A watch-only wallet of an account extended public key; a private key is refused here and never sent. `name` as for
   * {@link addAddresses}; an xpub wallet that exists already keeps its name.
   */
  async addExtendedKey(
    extendedKey: string,
    scriptType?: ImportScriptType,
    options?: WatchOnlyWalletOptions,
  ): Promise<WalletListEntry> {
    const parsed = parseExtendedPublicKey(extendedKey, this.deps.bitcoinNetwork, scriptType);
    const name = watchOnlyName(options?.name);
    return this.deps.api.createXpubWallet(
      {
        blockchain: this.deps.blockchain,
        extendedKey: parsed.extendedKey,
        ...(scriptType ? { scriptType } : {}),
        ...name,
      },
      this.session.token,
    );
  }

  /**
   * Sets or clears (null) the name of an `address` or `xpub` wallet on wallet-api (feature `walletNames`) and answers
   * the wallet. A seed or private-key wallet keeps its name inside its ciphertext: wallet-api refuses those with 409
   * `WalletNameNotSupported`, passed on as `wallet-name-not-supported`; a name it refuses (400 `WalletNameInvalid`) as
   * `invalid-wallet-name`. Every other failure is passed on as it is.
   */
  async rename(id: string, name: string | null): Promise<WalletListEntry> {
    try {
      return await this.deps.api.renameWallet(id, { name }, this.session.token);
    } catch (error) {
      const code = codeOf(error);
      if (code === 'WalletNameInvalid') {
        throw new WalletError('invalid-wallet-name', 'This wallet name is not accepted', { cause: error });
      }
      if (code === 'WalletNameNotSupported') {
        throw new WalletError('wallet-name-not-supported', 'This wallet keeps its name on the device', {
          cause: error,
        });
      }
      throw error;
    }
  }

  /**
   * A watch-only wallet of a single-key account descriptor (`wpkh`, `tr`, `sh(wpkh)`, `pkh`), checked here first
   * (`parseAccountDescriptor`); a private key in it is refused and never sent. `name` as for {@link addExtendedKey}; an
   * xpub wallet that exists already keeps its name.
   */
  async addDescriptor(descriptor: string, options?: WatchOnlyWalletOptions): Promise<WalletListEntry> {
    const parsed = parseAccountDescriptor(descriptor, this.deps.bitcoinNetwork);
    const name = watchOnlyName(options?.name);
    return this.deps.api.createDescriptorWallet(
      { blockchain: this.deps.blockchain, descriptor: parsed.descriptor, ...name },
      this.session.token,
    );
  }

  /**
   * The script types of an account key whose origin and version fix none, with their use on the chain, so the user
   * can choose (`addDescriptor` with the chosen candidate's descriptor). Stores nothing; ask again while `!complete`.
   */
  async xpubCandidates(extendedKey: string): Promise<WalletXpubCandidates> {
    const parsed = parseExtendedPublicKey(extendedKey, this.deps.bitcoinNetwork);
    return this.deps.api.xpubCandidates(
      { blockchain: this.deps.blockchain, extendedKey: parsed.extendedKey },
      this.session.token,
    );
  }

  /**
   * A wallet of BIP-39 recovery words (the flow of `ImportedWallets.add`): words, passphrase and name are encrypted here
   * under the session's key (passkey PRF or password) and stored with the four public account descriptors.
   */
  async addSeed(input: { mnemonic: string; passphrase?: string; name: string }): Promise<ImportedWalletEntry> {
    this.key();
    try {
      return await this.imports.add(input);
    } catch (error) {
      // A lock while the words were encrypted: the code of this class, not the imports' own.
      if (codeOf(error) === 'import-unavailable-no-prf') {
        throw new WalletError('wallet-locked', 'The wallet was locked', { cause: error });
      }
      throw error;
    }
  }

  /**
   * A private-key wallet: the WIF key is encrypted here under the session's key (passkey PRF or password); only its
   * public key is sent. wallet-api refuses a password key with 400 `SlotKindNotSupported` while `passwordWallet` is off.
   */
  async addPrivateKey(input: { wif: string; name: string }): Promise<WalletListEntry> {
    const generation = this.generation;
    const request = await buildPrivateKeyWalletRequest({
      ...input,
      blockchain: this.deps.blockchain,
      bitcoinNetwork: this.deps.bitcoinNetwork,
      walletAccountId: this.session.walletAccountId,
      slotKeys: [this.key()],
      random: this.deps.random,
      now: this.deps.now?.(),
    });
    // A lock while the key was encrypted ends the add before anything is stored.
    this.stillUnlocked(generation);
    return this.deps.api.createPrivateKeyWallet(request, this.session.token);
  }

  /** The WIF key and name of a private-key wallet, for the export screen. */
  async revealPrivateKey(id: string): Promise<{ wif: string; name: string }> {
    const generation = this.generation;
    const { items } = await this.deps.api.wallets(this.session.token);
    const wallet = items.find((item) => item.id === id && item.kind === 'private-key' && item.secret);
    if (!wallet) throw new WalletError('wallet-not-found', 'No private-key wallet with this id');
    const { wif, name } = await decryptPrivateKeyWallet({
      walletAccountId: this.session.walletAccountId,
      id,
      secret: wallet.secret as { payload: WalletEncryptedPayload; slots: EncryptedSlot[] },
      slotKey: this.key(),
    });
    // A key decrypted before a lock is not handed out after it.
    this.stillUnlocked(generation);
    return { wif, name };
  }

  /** Deletes a wallet; refused while one of its payments is not final (`wallet-payment-pending`). */
  async remove(id: string): Promise<void> {
    try {
      await this.deps.api.deleteWallet(id, this.session.token);
    } catch (error) {
      if (codeOf(error) === 'WalletPaymentPending') {
        throw new WalletError('wallet-payment-pending', 'A payment of this wallet is not final yet', { cause: error });
      }
      throw error;
    }
  }

  /**
   * Drops the slot key (lock, sign-out); reading names and keys fails until a new session, and work that was running
   * hands out and stores nothing.
   */
  wipe(): void {
    this.generation++;
    this.slotKey = undefined;
    this.imports.wipe();
  }
}
