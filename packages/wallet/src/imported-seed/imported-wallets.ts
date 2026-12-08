import type {
  WalletApi,
  WalletBitcoinAccount,
  WalletBitcoinBalanceHistory,
  WalletBitcoinBlockchain,
  WalletFiatCurrency,
  WalletHistoryPeriod,
  WalletImportedSeed,
} from '@dfx.swiss/core';
import type { BitcoinNetwork, WalletEnv } from '../config/environment';
import { bitcoinNetworkOf } from '../config/wallet-api';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import { KeyRing } from '../derivation/keyring';
import { seedCheck } from '../derivation/seed-check';
import {
  EncryptedSecretContext,
  EncryptedSecretRandom,
  EncryptedSecretUnreadableError,
  EncryptedSlot,
  SecretSlotKey,
  SlotKey,
  addSlot,
  decryptSecret,
  encryptSecret,
  slotRequest,
} from '../encrypted-secret/encrypted-secret';
import { wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { normalizeImportMnemonic } from './bip39';
import { ImportAccount, importAccounts, importAddress } from './descriptors';
import {
  ImportedSeedPlaintext,
  buildImportedSeedPlaintext,
  decodeImportedSeedPlaintext,
  encodeImportedSeedPlaintext,
} from './payload';
import { IMPORT_SPENDABLE_TYPES, ImportScriptType } from './script-types';

/** Imports one wallet account may hold (decision E-31; wallet-api enforces it). */
export const MAX_IMPORTED_WALLETS = 20;

/**
 * How many receive and change indexes `BitcoinSend` (`scan`) searches for the keys of an import's coins. An existing
 * wallet may have used far more addresses than a new passkey wallet (default 100); the sync service follows them with
 * its gap limit, and {@link ImportedWallets.spendableAddresses} may name any of them.
 */
export const IMPORT_SEND_SCAN = 1_000;

export interface ImportedWalletsDeps {
  api: WalletApi;
  blockchain: WalletBitcoinBlockchain;
  bitcoinNetwork: BitcoinNetwork;
  env?: WalletEnv;
  regtestEnvs?: readonly WalletEnv[];
  /** Injectable randomness of the format, for tests only. */
  random?: EncryptedSecretRandom;
  now?: () => Date;
}

/** The session the imports belong to: the wallet session and the slot key of the logged-in passkey. */
export interface ImportedWalletsSession {
  token: string;
  walletAccountId: string;
  /**
   * The key of this session's slots: the passkey's (second PRF output), or the password key of a password account
   * (`PasswordWallet.slotKey()`, a `passphrase` slot). Absent when neither exists: imports are unavailable then.
   */
  slotKey?: SecretSlotKey;
}

/** One stored import as the list shows it. `readable` false when this passkey has no slot for it (or it is damaged). */
export type ImportedWalletEntry =
  | { id: string; createdAt: string; readable: true; name: string; wordCount: number; hasPassphrase: boolean }
  | { id: string; createdAt: string; readable: false; reason: EncryptedSecretUnreadableError['reason'] | 'invalid' };

/** An import opened for this tab: its key ring and public accounts. `wipe()` drops the keys. */
export interface OpenedImportedWallet {
  id: string;
  name: string;
  keys: KeyRing;
  accounts: ImportAccount[];
  wipe(): void;
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: unknown })?.code as string | undefined;
}

/**
 * The imported seeds of a passkey wallet (M-03 part B): the user adds existing BIP-39 recovery words as further
 * wallets. Words, passphrase, and name are encrypted here under a key from the passkey's PRF output (or, on a password
 * account, from the personal password, `PasswordWallet.slotKey()`) and stored on
 * wallet-api, which cannot read them; each import registers its four public account descriptors (BIP-84, BIP-86,
 * BIP-49, BIP-44) so the sync service watches its addresses. Opened key rings live only in memory; {@link wipe} (lock,
 * sign-out) drops them and the slot key. Nothing here opens a connection except through `WalletApi`.
 */
export class ImportedWallets {
  private readonly opened = new Map<string, OpenedImportedWallet>();
  private readonly opening = new Map<string, Promise<OpenedImportedWallet>>();
  /** Imports removed in this session: an opening that was running drops what it built. */
  private readonly removed = new Set<string>();
  private slotKey?: SecretSlotKey;
  /** Counts {@link wipe} calls, so an `open()` that was running during a lock drops what it built. */
  private generation = 0;

  /** The session without its slot key: {@link wipe} drops the only reference this object holds to the key. */
  private readonly session: Omit<ImportedWalletsSession, 'slotKey'>;

  constructor(
    private readonly deps: ImportedWalletsDeps,
    session: ImportedWalletsSession,
  ) {
    this.session = { token: session.token, walletAccountId: session.walletAccountId };
    this.slotKey = session.slotKey;
  }

  /** Whether imports can be read and added: the session has a slot key (the passkey's second PRF output or a password key). */
  get available(): boolean {
    return this.slotKey !== undefined;
  }

  private key(): SecretSlotKey {
    if (!this.slotKey) {
      // The code stays as it was for the app; the session has neither a PRF key nor a password key.
      throw new WalletError('import-unavailable-no-prf', 'This session has no key to open imported wallets');
    }
    return this.slotKey;
  }

  /** Refuses a result whose work began before a {@link wipe} (lock, sign-out): nothing of it may reach the caller. */
  private stillUnlocked(generation: number): void {
    if (generation !== this.generation) {
      throw new WalletError('import-unavailable-no-prf', 'The wallet was locked');
    }
  }

  /**
   * Whether a ring is the passkey wallet's own seed: one of the addresses wallet-api stores for the account is its
   * Bitcoin receive index 0 on the network the address's prefix names (whatever network these imports use) or its EVM
   * account 0. The passkey wallet registers no descriptor, so the server cannot tell; this check runs before anything
   * is stored.
   */
  private isPasskeyWallet(keys: KeyRing, stored: { chain: string; address: string }[]): boolean {
    const receive0 = new Map<BitcoinNetwork, string | undefined>();
    let evm: string | undefined;
    return stored.some((entry) => {
      if (entry.chain === 'ethereum') {
        evm ??= keys.evm(0).address;
        return seedCheck(evm, entry.address);
      }
      if (entry.chain !== 'bitcoin') return false;
      const network = bitcoinNetworkOf(entry.address);
      if (!network) return false;
      if (!receive0.has(network)) receive0.set(network, this.receive0(keys, network));
      return entry.address === receive0.get(network);
    });
  }

  /** Bitcoin receive index 0 of a ring on `network`; undefined when this environment may not derive that network. */
  private receive0(keys: KeyRing, network: BitcoinNetwork): string | undefined {
    if (network === keys.bitcoinNetwork) return keys.bitcoinAddress(0, 0).address;
    let ring: KeyRing | undefined;
    try {
      ring = keys.forBitcoinNetwork(network, { env: this.deps.env, regtestEnvs: this.deps.regtestEnvs });
      return ring.bitcoinAddress(0, 0).address;
    } catch {
      return undefined;
    } finally {
      ring?.wipe();
    }
  }

  private context(secretId: string): EncryptedSecretContext {
    return { purpose: 'imported-seed', walletAccountId: this.session.walletAccountId, secretId };
  }

  private async decrypt(seed: WalletImportedSeed): Promise<ImportedSeedPlaintext> {
    const bytes = await decryptSecret({
      context: this.context(seed.id),
      payload: seed.payload,
      slots: seed.slots as EncryptedSlot[],
      slotKey: this.key(),
    });
    try {
      return decodeImportedSeedPlaintext(bytes);
    } finally {
      wipeBytes(bytes);
    }
  }

  private async find(id: string): Promise<WalletImportedSeed> {
    const { items } = await this.deps.api.importedSeeds(this.session.token);
    const seed = items.find((item) => item.id === id);
    if (!seed) throw new WalletError('import-not-found', 'No imported wallet with this id');
    return seed;
  }

  private ring(plaintext: ImportedSeedPlaintext): KeyRing {
    return KeyRing.fromImportedSeed(
      { mnemonic: plaintext.mnemonic, passphrase: plaintext.passphrase },
      { bitcoinNetwork: this.deps.bitcoinNetwork, env: this.deps.env, regtestEnvs: this.deps.regtestEnvs },
    );
  }

  /** The stored imports, oldest first, with the names this passkey can decrypt. */
  async list(): Promise<ImportedWalletEntry[]> {
    this.key();
    const generation = this.generation;
    const { items } = await this.deps.api.importedSeeds(this.session.token);
    const entries: ImportedWalletEntry[] = [];
    for (const seed of items) {
      try {
        const plaintext = await this.decrypt(seed);
        entries.push({
          id: seed.id,
          createdAt: seed.createdAt,
          readable: true,
          name: plaintext.name,
          wordCount: plaintext.mnemonic.split(' ').length,
          hasPassphrase: plaintext.passphrase.length > 0,
        });
      } catch (error) {
        const reason = error instanceof EncryptedSecretUnreadableError ? error.reason : 'invalid';
        entries.push({ id: seed.id, createdAt: seed.createdAt, readable: false, reason });
      }
    }
    // Names decrypted before a lock are not handed out after it.
    this.stillUnlocked(generation);
    return entries;
  }

  /**
   * What the words give before anything is stored or sent: the first BIP-84 receive address, derived here. The caller
   * shows it to compare with the other wallet.
   */
  preview(input: { mnemonic: string; passphrase?: string }): { firstAddress: string; wordCount: number } {
    const { wordCount } = normalizeImportMnemonic(input.mnemonic);
    const keys = KeyRing.fromImportedSeed(input, {
      bitcoinNetwork: this.deps.bitcoinNetwork,
      env: this.deps.env,
      regtestEnvs: this.deps.regtestEnvs,
    });
    try {
      return { firstAddress: keys.bitcoinAddress(0, 0).address, wordCount };
    } finally {
      keys.wipe();
    }
  }

  /**
   * Adds an import: checks the input, encrypts it with the slot key, stores it on wallet-api, and registers its four
   * account descriptors. When a descriptor is refused because the same seed is a wallet of this account already
   * (`import-duplicate`) or of another account (`import-registered-elsewhere`), the stored import is deleted again.
   */
  async add(input: { mnemonic: string; passphrase?: string; name: string }): Promise<ImportedWalletEntry> {
    const slotKey = this.key();
    const generation = this.generation;
    const plaintext = buildImportedSeedPlaintext(input, this.deps.now?.());
    const keys = this.ring(plaintext);
    const random = this.deps.random;
    const id = random ? random.uuid() : globalThis.crypto.randomUUID();
    const bytes = encodeImportedSeedPlaintext(plaintext);
    try {
      if (this.isPasskeyWallet(keys, await this.deps.api.addresses(this.session.token))) {
        throw new WalletError('import-duplicate', 'These are the words of this passkey wallet');
      }
      const accounts = importAccounts(keys);
      const { payload, slots } = await encryptSecret({
        context: this.context(id),
        plaintext: bytes,
        slotKeys: [slotKey],
        random,
      });
      // A lock while the words were checked or encrypted ends the add before anything is stored.
      this.stillUnlocked(generation);
      let stored: WalletImportedSeed;
      try {
        stored = await this.deps.api.createImportedSeed(
          { id, payload, slots: slots.map(slotRequest) },
          this.session.token,
        );
      } catch (error) {
        throw await this.createFailure(id, error);
      }
      try {
        for (const account of accounts) {
          await this.deps.api.bitcoinRegisterDescriptor(
            this.deps.blockchain,
            { descriptor: account.descriptor, importId: id },
            this.session.token,
          );
        }
      } catch (error) {
        await this.deps.api.deleteImportedSeed(id, this.session.token).catch(() => undefined);
        if (codeOf(error) === 'DescriptorRegisteredInAccount') {
          throw new WalletError('import-duplicate', 'This wallet is already in your account', { cause: error });
        }
        if (codeOf(error) === 'DescriptorRegisteredElsewhere') {
          throw new WalletError('import-registered-elsewhere', 'This wallet belongs to another DFX wallet account', {
            cause: error,
          });
        }
        throw error;
      }
      return {
        id: stored.id,
        createdAt: stored.createdAt,
        readable: true,
        name: plaintext.name,
        wordCount: plaintext.mnemonic.split(' ').length,
        hasPassphrase: plaintext.passphrase.length > 0,
      };
    } finally {
      wipeBytes(bytes);
      keys.wipe();
    }
  }

  /**
   * What a failed store answers: the limit of 20 as `import-limit-reached`; an answer that may have been lost (no
   * status, 408, 5xx) leaves a possibly stored import behind, which is deleted again (best effort) so the list never
   * shows a half-added wallet.
   */
  private async createFailure(id: string, error: unknown): Promise<unknown> {
    if (codeOf(error) === 'TooManyImportedSeeds') {
      return new WalletError('import-limit-reached', 'This account holds the most imported wallets', { cause: error });
    }
    const status = (error as { statusCode?: unknown })?.statusCode;
    if (typeof status !== 'number' || status === 0 || status === 408 || status >= 500) {
      await this.deps.api.deleteImportedSeed(id, this.session.token).catch(() => undefined);
    }
    return error;
  }

  /** Opens an import for this tab (its key ring stays in memory until {@link wipe} or its own `wipe()`). */
  async open(id: string): Promise<OpenedImportedWallet> {
    const current = this.opened.get(id);
    if (current) return current;
    // One opening per import at a time: a second call waits for the first, so there is never a second ring.
    const pending = this.opening.get(id);
    if (pending) return pending;
    const opening = this.build(id);
    this.opening.set(id, opening);
    try {
      return await opening;
    } finally {
      this.opening.delete(id);
    }
  }

  private async build(id: string): Promise<OpenedImportedWallet> {
    const generation = this.generation;
    const plaintext = await this.decrypt(await this.find(id));
    const keys = this.ring(plaintext);
    await this.ensureDescriptors(id, importAccounts(keys));
    try {
      // The wallet was locked while the import was decrypted: nothing of it may stay.
      this.stillUnlocked(generation);
    } catch (error) {
      keys.wipe();
      throw error;
    }
    if (this.removed.has(id)) {
      // The import was removed while it was decrypted.
      keys.wipe();
      throw new WalletError('import-not-found', 'No imported wallet with this id');
    }
    const opened: OpenedImportedWallet = {
      id,
      name: plaintext.name,
      keys,
      accounts: importAccounts(keys),
      wipe: () => {
        keys.wipe();
        if (this.opened.get(id) === opened) this.opened.delete(id);
      },
    };
    this.opened.set(id, opened);
    return opened;
  }

  /**
   * Registers the four account descriptors of an import again when it is opened. wallet-api answers a descriptor it
   * holds for that import as before, so this only repairs an import whose `add()` stopped between storing and the
   * last descriptor (a lost connection that its cleanup could not undo either). Best effort: a refusal leaves the
   * import as it is.
   */
  private async ensureDescriptors(id: string, accounts: ImportAccount[]): Promise<void> {
    for (const account of accounts) {
      await this.deps.api
        .bitcoinRegisterDescriptor(
          this.deps.blockchain,
          { descriptor: account.descriptor, importId: id },
          this.session.token,
        )
        .catch(() => undefined);
    }
  }

  /**
   * The words of an import and its BIP-39 passphrase ('' when none), for the existing warning flow that shows recovery
   * words: another wallet needs both to recover the same addresses.
   */
  async revealWords(id: string): Promise<{ words: string[]; passphrase: string }> {
    const generation = this.generation;
    const plaintext = await this.decrypt(await this.find(id));
    // Words decrypted before a lock are not handed out after it.
    this.stillUnlocked(generation);
    return { words: plaintext.mnemonic.split(' '), passphrase: plaintext.passphrase };
  }

  /**
   * Deletes an import with its descriptors on wallet-api; an opened ring of it is wiped first. When the delete fails,
   * the import still exists and can be opened again. wallet-api refuses it while a payment of the import is not final
   * (`import-payment-pending`): that payment is followed through the import's addresses.
   */
  async remove(id: string): Promise<void> {
    this.removed.add(id);
    this.opened.get(id)?.wipe();
    try {
      await this.deps.api.deleteImportedSeed(id, this.session.token);
    } catch (error) {
      this.removed.delete(id);
      if (codeOf(error) === 'ImportedSeedPaymentPending') {
        throw new WalletError('import-payment-pending', 'A payment of this imported wallet is not final yet', {
          cause: error,
        });
      }
      throw error;
    }
  }

  /** Lets another passkey of this account open the import too (both keys are needed once). */
  async addPasskey(id: string, newKey: SlotKey): Promise<void> {
    const seed = await this.find(id);
    const slot = await addSlot({
      context: this.context(id),
      slots: seed.slots as EncryptedSlot[],
      slotKey: this.key(),
      newKey,
      random: this.deps.random,
    });
    await this.deps.api.addImportedSeedSlot(id, slotRequest(slot), this.session.token);
  }

  /** The imports this passkey alone can open: revoking it makes them unreadable (the app warns before). */
  async onlySlotOf(credentialId: string): Promise<string[]> {
    const { items } = await this.deps.api.importedSeeds(this.session.token);
    return items
      .filter((seed) => seed.slots.length > 0 && seed.slots.every((slot) => slot.credentialId === credentialId))
      .map((seed) => seed.id);
  }

  /** Balance, UTXOs, and history of an import from wallet-api, optionally of one script type. */
  account(id: string, scriptType?: ImportScriptType, historyLimit?: number): Promise<WalletBitcoinAccount> {
    return this.deps.api.bitcoinAccount(
      this.deps.blockchain,
      { importId: id, ...(scriptType ? { scriptType } : {}), ...(historyLimit ? { historyLimit } : {}) },
      this.session.token,
    );
  }

  balanceHistory(
    id: string,
    currency: WalletFiatCurrency,
    period: WalletHistoryPeriod,
  ): Promise<WalletBitcoinBalanceHistory> {
    return this.deps.api.bitcoinBalanceHistory(
      this.deps.blockchain,
      { importId: id, currency, period },
      this.session.token,
    );
  }

  /** Whether coins of a script type can be sent from this app (see `IMPORT_SPENDABLE_TYPES`). */
  canSpend(scriptType: ImportScriptType): boolean {
    return IMPORT_SPENDABLE_TYPES.has(scriptType);
  }

  /**
   * The next unused address of a chain of an opened import: the first index the account view does not report as used.
   * `scriptType` defaults to BIP-84; receive is chain 0, change chain 1. It hands out only an address the sync service
   * derived, read and found unused; otherwise (any still `syncing`, or the next index not derived yet) it throws
   * `import-syncing` instead of an address an existing wallet may have used: ask again shortly.
   */
  async nextAddress(
    opened: OpenedImportedWallet,
    chain: BitcoinChain,
    scriptType: ImportScriptType = 'wpkh',
  ): Promise<string> {
    const account = opened.accounts.find((entry) => entry.scriptType === scriptType) as ImportAccount;
    const view = await this.account(opened.id, scriptType);
    const syncing = () => new WalletError('import-syncing', 'The addresses of this wallet are still being read');
    if (view.addresses.some((entry) => entry.syncing)) throw syncing();
    // Only an address the sync service derived and read, and found unused: past the derived ones (between its gap
    // rounds) an existing wallet may have used the next index already.
    const known = new Map(view.addresses.map((entry) => [entry.address, entry]));
    for (let index = 0; ; index++) {
      const entry = known.get(importAddress(account, this.deps.bitcoinNetwork, chain, index));
      if (!entry) throw syncing();
      if (!entry.used) return entry.address;
    }
  }

  /**
   * The BIP-84 addresses of an opened import that hold coins (at most 50, the most valuable first), for `BitcoinSend`
   * with the import's key ring. Coins of the other types are not spent here.
   */
  async spendableAddresses(opened: OpenedImportedWallet): Promise<string[]> {
    const view = await this.account(opened.id, 'wpkh');
    return view.addresses
      .filter((entry) => entry.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 50)
      .map((entry) => entry.address);
  }

  /** Drops every opened key ring and the slot key (lock, sign-out). Later calls fail until a new session. */
  wipe(): void {
    this.generation++;
    for (const opened of [...this.opened.values()]) opened.wipe();
    this.slotKey = undefined;
  }
}
