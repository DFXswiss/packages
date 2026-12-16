import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import {
  Argon2idFunction,
  DEVICE_UNLOCK_MAX_DAYS,
  DEVICE_UNLOCK_NAMESPACE,
  DEVICE_UNLOCK_USE_NAMESPACE,
  KeyRing,
  KeyValueStore,
  MemoryKeyValueStore,
  PasswordWallet,
  WalletManagement,
} from '../index';
import { base64UrlEncode, concatBytes } from '../util/bytes';
import { FakeWalletServer } from './helpers/fake-wallet-server';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const PASSWORD = 'first password 1';
const NEW_PASSWORD = 'second password 2';
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-12-08T00:00:00.000Z');

const fastArgon: Argon2idFunction = async (password, salt) => sha256(concatBytes(password, new Uint8Array([0]), salt));

function setup() {
  const server = new FakeWalletServer();
  const clock = { now: START };
  const store = new MemoryKeyValueStore();
  const make = () =>
    new PasswordWallet(
      { api: server.api, bitcoinNetwork: 'testnet4', argon2id: fastArgon, now: () => new Date(clock.now) },
      { token: 'wallet-token', walletAccountId: ACCOUNT },
    );
  return { server, clock, store, wallet: make(), make };
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error('expected a failure');
}

describe('PasswordWallet device unlock', () => {
  it('keeps the data key on this device and opens the wallet with it after a lock, without the password', async () => {
    const { store, wallet, make, clock } = setup();
    const ring = await wallet.create(PASSWORD);
    const until = await wallet.rememberOnDevice({ store, days: 7 });
    expect(until.toISOString()).toBe(new Date(START + 7 * DAY).toISOString());
    await expect(wallet.deviceUnlockUntil(store)).resolves.toEqual(until);

    wallet.lock();
    expect(wallet.unlocked).toBe(false);
    const reopened = await wallet.unlockOnDevice(store);
    expect(reopened?.mnemonic()).toBe(ring.mnemonic());
    expect(wallet.unlocked).toBe(true);
    // Without the password there is no password key for the imports.
    expect(wallet.slotKey()).toBeUndefined();
    await expect(wallet.keys()).resolves.toBeDefined();

    // Another instance of the same account on this device (a new page load) opens as well, until the entry ends.
    clock.now = START + 7 * DAY - 1;
    const other = make();
    expect((await other.unlockOnDevice(store))?.mnemonic()).toBe(ring.mnemonic());
    clock.now = START + 7 * DAY;
    const late = make();
    await expect(late.unlockOnDevice(store)).resolves.toBeUndefined();
    expect(late.unlocked).toBe(false);
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();
  });

  it('stores only the non-extractable key, the secret id and the end, and sends nothing', async () => {
    const { server, store, wallet } = setup();
    const ring = await wallet.create(PASSWORD);
    const requests = server.requests.length;
    await wallet.rememberOnDevice({ store, days: 1 });
    expect(server.requests).toHaveLength(requests);

    const entry = (await store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)) as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(['createdAt', 'dataKey', 'expiresAt', 'secretId', 'seenAt', 'v']);
    expect(entry).toMatchObject({
      v: 1,
      secretId: server.walletSeed?.id,
      createdAt: '2026-12-08T00:00:00.000Z',
      expiresAt: '2026-12-09T00:00:00.000Z',
      seenAt: '2026-12-08T00:00:00.000Z',
    });
    const dataKey = entry.dataKey as CryptoKey;
    expect(dataKey.extractable).toBe(false);
    expect(dataKey.type).toBe('secret');
    await expect(globalThis.crypto.subtle.exportKey('raw', dataKey)).rejects.toBeDefined();

    // Neither the password nor the words nor any key bytes are part of the entry.
    const text = JSON.stringify(entry, (_key, value) => (value instanceof Uint8Array ? base64UrlEncode(value) : value));
    expect(text).not.toContain(PASSWORD);
    for (const word of ring.mnemonic().split(' ')) expect(text).not.toMatch(new RegExp(`\\b${word}\\b`));

    // Opening it again reads the stored ciphertext only.
    wallet.lock();
    const before = server.requests.length;
    await wallet.unlockOnDevice(store);
    const sent = server.requests.slice(before);
    expect(sent.map((request) => `${request.method} ${request.url.replace(/^.*\/wallet\//, 'wallet/')}`)).toEqual([
      'GET wallet/seed',
    ]);
    expect(sent.every((request) => request.body === undefined || !String(request.body).includes(PASSWORD))).toBe(true);
    // The use goes into a record of its own, without the key; the entry with the key stays as it was written.
    await expect(store.get(DEVICE_UNLOCK_USE_NAMESPACE, ACCOUNT)).resolves.toEqual({
      createdAt: '2026-12-08T00:00:00.000Z',
      seenAt: '2026-12-08T00:00:00.000Z',
    });
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toMatchObject({
      secretId: entry.secretId,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      seenAt: entry.seenAt,
    });
  });

  it('refuses to remember a locked wallet and a number of days outside 1 to 7', async () => {
    const { server, store, wallet } = setup();
    expect(DEVICE_UNLOCK_MAX_DAYS).toBe(7);
    expect(await code(wallet.rememberOnDevice({ store, days: 1 }))).toBe('wallet-locked');
    await wallet.create(PASSWORD);
    for (const days of [0, 8, 1.5, -1, Number.NaN]) {
      expect(await code(wallet.rememberOnDevice({ store, days }))).toBe('invalid-device-unlock-days');
    }
    wallet.lock();
    expect(await code(wallet.rememberOnDevice({ store, days: 1 }))).toBe('wallet-locked');
    await expect(store.keys(DEVICE_UNLOCK_NAMESPACE)).resolves.toEqual([]);
    expect(server.walletSeed).not.toBeNull();
  });

  it('opens nothing without an entry and removes a malformed one', async () => {
    const { store, wallet, make } = setup();
    await expect(wallet.unlockOnDevice(store)).resolves.toBeUndefined();
    await expect(wallet.deviceUnlockUntil(store)).resolves.toBeUndefined();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 2 });
    const valid = (await store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)) as Record<string, unknown>;
    const extractable = await globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    const broken: unknown[] = [
      null,
      'text',
      { ...valid, v: 2 },
      { ...valid, secretId: 7 },
      { ...valid, dataKey: undefined },
      { ...valid, dataKey: null },
      { ...valid, dataKey: extractable },
      { ...valid, expiresAt: 'tomorrow' },
      { ...valid, expiresAt: undefined },
      { ...valid, createdAt: undefined },
      { ...valid, seenAt: undefined },
      // Spans more than seven days: written by hand.
      { ...valid, expiresAt: new Date(START + 7 * DAY + 1).toISOString() },
      // The device clock reads earlier than the password entry or the last use: it was set back.
      { ...valid, createdAt: new Date(START + 1).toISOString(), seenAt: new Date(START + 1).toISOString() },
      { ...valid, seenAt: new Date(START + 1).toISOString() },
      // Last used before the password was entered: written by hand.
      { ...valid, seenAt: new Date(START - 1).toISOString() },
    ];
    for (const entry of broken) {
      await store.set(DEVICE_UNLOCK_NAMESPACE, ACCOUNT, entry);
      const fresh = make();
      await expect(fresh.unlockOnDevice(store)).resolves.toBeUndefined();
      expect(fresh.unlocked).toBe(false);
      await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();
      await store.set(DEVICE_UNLOCK_NAMESPACE, ACCOUNT, entry);
      await expect(fresh.deviceUnlockUntil(store)).resolves.toBeUndefined();
      await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();
    }
  });

  it('removes an entry of another seed, of a removed seed, or one that does not open the seed', async () => {
    const { server, store, wallet, make } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 3 });
    const entry = await store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT);
    const seed = server.walletSeed as Record<string, unknown>;

    // The account's seed is another one now.
    server.walletSeed = { ...seed, id: '00000000-0000-4000-8000-0000000000ff' };
    await expect(make().unlockOnDevice(store)).resolves.toBeUndefined();
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();

    // No seed is stored any more.
    await store.set(DEVICE_UNLOCK_NAMESPACE, ACCOUNT, entry);
    server.walletSeed = null;
    await expect(make().unlockOnDevice(store)).resolves.toBeUndefined();
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();

    // The same id, but a payload the kept key does not open.
    await store.set(DEVICE_UNLOCK_NAMESPACE, ACCOUNT, entry);
    const payload = seed.payload as Record<string, unknown>;
    server.walletSeed = { ...seed, payload: { ...payload, ciphertext: base64UrlEncode(new Uint8Array(64).fill(7)) } };
    const fresh = make();
    await expect(fresh.unlockOnDevice(store)).resolves.toBeUndefined();
    expect(fresh.unlocked).toBe(false);
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();
  });

  it('refuses a prf account and passes on a failed read of the seed, keeping the entry', async () => {
    const { server, store, wallet, make } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 1 });
    server.seedProtection = 'prf';
    expect(await code(make().unlockOnDevice(store))).toBe('seed-protection-mismatch');
    server.seedProtection = 'password';
    jest.spyOn(server.api, 'walletSeed').mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'down' }));
    expect(await code(make().unlockOnDevice(store))).toBe('down');
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeDefined();
  });

  it('drops a device unlock that a lock overtook and wipes its ring', async () => {
    const { server, store, wallet, make } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 1 });
    const fresh = make();
    const read = server.api.walletSeed.bind(server.api);
    jest.spyOn(server.api, 'walletSeed').mockImplementationOnce(async (token) => {
      fresh.lock();
      return read(token);
    });
    const wipe = jest.spyOn(KeyRing.prototype, 'wipe');
    expect(await code(fresh.unlockOnDevice(store))).toBe('wallet-locked');
    expect(wipe).toHaveBeenCalledTimes(1);
    wipe.mockRestore();
    expect(fresh.unlocked).toBe(false);
    // The use is not recorded: the entry stays as the password entry wrote it.
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toMatchObject({
      seenAt: new Date(START).toISOString(),
    });
  });

  it('never writes back an entry that was removed or written anew while the seed was read', async () => {
    const { server, store, wallet, make, clock } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 3 });
    const original = (await store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)) as Record<string, unknown>;
    const read = server.api.walletSeed.bind(server.api);
    const during = async (change: () => Promise<void>) => {
      const fresh = make();
      jest.spyOn(server.api, 'walletSeed').mockImplementationOnce(async (token) => {
        await change();
        return read(token);
      });
      const wipe = jest.spyOn(KeyRing.prototype, 'wipe');
      await expect(fresh.unlockOnDevice(store)).resolves.toBeUndefined();
      expect(wipe).toHaveBeenCalledTimes(1);
      wipe.mockRestore();
      expect(fresh.unlocked).toBe(false);
    };

    // Switched off (forgetOnDevice, e.g. in another tab) while the seed was read: it stays off.
    await during(() => make().forgetOnDevice(store));
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();

    // The password was entered again in another tab: its new entry stays as it was written.
    await store.set(DEVICE_UNLOCK_NAMESPACE, ACCOUNT, original);
    clock.now = START + DAY;
    await during(async () => {
      await wallet.rememberOnDevice({ store, days: 3 });
    });
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toMatchObject({
      createdAt: new Date(START + DAY).toISOString(),
      seenAt: new Date(START + DAY).toISOString(),
    });

    // The same password entry with another end (written by hand): not the entry that was read.
    await store.set(DEVICE_UNLOCK_NAMESPACE, ACCOUNT, original);
    const changed = { ...original, expiresAt: new Date(START + 2 * DAY).toISOString() };
    await during(() => store.set(DEVICE_UNLOCK_NAMESPACE, ACCOUNT, changed));
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toEqual(changed);
  });

  it('keeps an entry removed while its use is recorded removed, and ignores the use record left behind', async () => {
    const { store, wallet, make, clock } = setup();
    const ring = await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 3 });
    clock.now = START + DAY;
    const set = store.set.bind(store);
    // forgetOnDevice of another tab lands after the last check and before the use is written.
    jest.spyOn(store, 'set').mockImplementationOnce(async (namespace, key, value) => {
      await make().forgetOnDevice(store);
      return set(namespace, key, value);
    });
    expect((await make().unlockOnDevice(store))?.mnemonic()).toBe(ring.mnemonic());
    // Only the use record without a key came back; nothing opens from it.
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();
    await expect(store.get(DEVICE_UNLOCK_USE_NAMESPACE, ACCOUNT)).resolves.toEqual({
      createdAt: new Date(START).toISOString(),
      seenAt: new Date(START + DAY).toISOString(),
    });
    await expect(make().unlockOnDevice(store)).resolves.toBeUndefined();

    // A new entry ignores the use record of the earlier one, also when that one reads later than the clock.
    clock.now = START + 2 * DAY;
    await wallet.rememberOnDevice({ store, days: 1 });
    await store.set(DEVICE_UNLOCK_USE_NAMESPACE, ACCOUNT, {
      createdAt: new Date(START).toISOString(),
      seenAt: new Date(START + 5 * DAY).toISOString(),
    });
    expect((await make().unlockOnDevice(store))?.mnemonic()).toBe(ring.mnemonic());
  });

  it('removes an entry whose use record is malformed', async () => {
    const { store, wallet, make } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 1 });
    await store.set(DEVICE_UNLOCK_USE_NAMESPACE, ACCOUNT, { createdAt: new Date(START).toISOString(), seenAt: 7 });
    await expect(make().unlockOnDevice(store)).resolves.toBeUndefined();
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();
    await expect(store.get(DEVICE_UNLOCK_USE_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();
  });

  it('keeps working after a password change, which re-wraps the slots but keeps the data key', async () => {
    const { store, wallet, make } = setup();
    const ring = await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 1 });
    const assert = async () => ({ id: 'credential', response: { signature: 'c2ln' } });
    await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
    const fresh = make();
    expect((await fresh.unlockOnDevice(store))?.mnemonic()).toBe(ring.mnemonic());
    // Unlocked from the device, a password change still works and then holds the new password key.
    await fresh.changePassword({ currentPassword: NEW_PASSWORD, newPassword: PASSWORD, assert });
    expect(fresh.slotKey()).toMatchObject({ kind: 'passphrase' });
  });

  it('cannot renew its own entry without the password, and records each use against a clock set back', async () => {
    const { store, wallet, make, clock } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 7 });

    clock.now = START + 3 * DAY;
    const fresh = make();
    await fresh.unlockOnDevice(store);
    expect(await code(fresh.rememberOnDevice({ store, days: 7 }))).toBe('password-required');
    const entry = (await store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)) as Record<string, unknown>;
    expect(entry).toMatchObject({
      createdAt: new Date(START).toISOString(),
      expiresAt: new Date(START + 7 * DAY).toISOString(),
      seenAt: new Date(START).toISOString(),
    });
    await expect(store.get(DEVICE_UNLOCK_USE_NAMESPACE, ACCOUNT)).resolves.toEqual({
      createdAt: new Date(START).toISOString(),
      seenAt: new Date(START + 3 * DAY).toISOString(),
    });

    // The clock set back to before that use ends the entry, and its use record goes with it.
    clock.now = START + 2 * DAY;
    await expect(make().unlockOnDevice(store)).resolves.toBeUndefined();
    await expect(store.get(DEVICE_UNLOCK_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();
    await expect(store.get(DEVICE_UNLOCK_USE_NAMESPACE, ACCOUNT)).resolves.toBeUndefined();

    // With the password entered again, the entry starts anew.
    clock.now = START + 3 * DAY;
    await fresh.changePassword({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      assert: async () => ({ id: 'credential', response: { signature: 'c2ln' } }),
    });
    await expect(fresh.rememberOnDevice({ store, days: 7 })).resolves.toEqual(new Date(START + 10 * DAY));
  });

  it('keeps the password key of an instance that already held the seed', async () => {
    const { store, wallet } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 1 });
    const key = wallet.slotKey();
    expect(key).toBeDefined();
    await wallet.unlockOnDevice(store);
    expect(wallet.slotKey()).toBe(key);
  });

  it('wipes the ring and opens nothing when the use cannot be recorded', async () => {
    const { store, wallet, make } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 1 });
    const fresh = make();
    jest.spyOn(store, 'set').mockRejectedValueOnce(Object.assign(new Error('storage'), { code: 'storage-failed' }));
    const wipe = jest.spyOn(KeyRing.prototype, 'wipe');
    expect(await code(fresh.unlockOnDevice(store))).toBe('storage-failed');
    expect(wipe).toHaveBeenCalledTimes(1);
    expect(fresh.unlocked).toBe(false);
    wipe.mockRestore();
  });

  it('forgets the entry of this account only', async () => {
    const { store, wallet } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 1 });
    wallet.lock();
    await wallet.unlockOnDevice(store);
    await store.set(DEVICE_UNLOCK_NAMESPACE, 'another-account', { v: 1 });
    await store.set(DEVICE_UNLOCK_USE_NAMESPACE, 'another-account', { createdAt: 'x', seenAt: 'x' });
    await wallet.forgetOnDevice(store);
    await expect(store.keys(DEVICE_UNLOCK_NAMESPACE)).resolves.toEqual(['another-account']);
    await expect(store.keys(DEVICE_UNLOCK_USE_NAMESPACE)).resolves.toEqual(['another-account']);
    wallet.lock();
    await expect(wallet.unlockOnDevice(store)).resolves.toBeUndefined();
  });

  it('works with any key-value store, uses the real clock by default and passes on a store failure', async () => {
    const server = new FakeWalletServer();
    const wallet = new PasswordWallet(
      { api: server.api, bitcoinNetwork: 'testnet4', argon2id: fastArgon },
      { token: 'wallet-token', walletAccountId: ACCOUNT },
    );
    await wallet.create(PASSWORD);
    const failing: KeyValueStore = {
      get: async () => {
        throw Object.assign(new Error('storage'), { code: 'storage-failed' });
      },
      set: async () => undefined,
      delete: async () => undefined,
      keys: async () => [],
      clear: async () => undefined,
    };
    const before = Date.now();
    const until = await wallet.rememberOnDevice({ store: failing, days: 2 });
    expect(until.getTime()).toBeGreaterThanOrEqual(before + 2 * DAY);
    expect(until.getTime()).toBeLessThanOrEqual(Date.now() + 2 * DAY);
    expect(await code(wallet.unlockOnDevice(failing))).toBe('storage-failed');
  });
});

describe('PasswordWallet.slotKeyFromPassword', () => {
  const KEY = new Uint8Array(32).fill(0x55);
  const WIF = createBase58check(sha256).encode(concatBytes(new Uint8Array([0xef]), KEY, new Uint8Array([1])));
  const WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

  it('gives a wallet opened from the device the password key for new private keys and seeds', async () => {
    const { server, store, wallet, make } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 7 });
    const fresh = make();
    await fresh.unlockOnDevice(store);
    expect(fresh.slotKey()).toBeUndefined();

    const sent = server.requests.length;
    const key = await fresh.slotKeyFromPassword(PASSWORD);
    expect(key).toMatchObject({ kind: 'passphrase', walletAccountId: ACCOUNT, kdf: { name: 'argon2id' } });
    expect(key.key.extractable).toBe(false);
    // Only the stored seed was read; nothing was sent.
    const calls = server.requests.slice(sent).map((request) => `${request.method} ${new URL(request.url).pathname}`);
    expect(calls).toEqual(['GET /v1/wallet/seed']);
    // The instance holds it now: slotKey() answers it, and the password entry may renew the device unlock.
    expect(fresh.slotKey()).toBe(key);
    expect(fresh.unlocked).toBe(true);
    await expect(fresh.rememberOnDevice({ store, days: 7 })).resolves.toBeInstanceOf(Date);

    // With it, a private key and recovery words are added and open again under the password.
    const management = new WalletManagement(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: key },
    );
    const created = await management.addPrivateKey({ wif: WIF, name: 'Paper key' });
    await management.addSeed({ mnemonic: WORDS, name: 'Old wallet' });
    const again = await make().slotKeyFromPassword(PASSWORD);
    const reopened = new WalletManagement(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: again },
    );
    await expect(reopened.revealPrivateKey(created.id)).resolves.toEqual({ wif: WIF, name: 'Paper key' });
    expect((await reopened.list()).map(({ name }) => name)).toContain('Paper key');
    expect(server.importedSeeds[0].slots).toEqual([expect.objectContaining({ kind: 'passphrase' })]);
  });

  it('refuses a wrong password as unlock does and keeps no key', async () => {
    const { store, wallet, make } = setup();
    await wallet.create(PASSWORD);
    await wallet.rememberOnDevice({ store, days: 1 });
    const fresh = make();
    await fresh.unlockOnDevice(store);
    await expect(fresh.slotKeyFromPassword(NEW_PASSWORD)).rejects.toMatchObject({
      code: 'encrypted-secret-unreadable',
      reason: 'slot-auth-failed',
    });
    expect(fresh.slotKey()).toBeUndefined();
    expect(fresh.unlocked).toBe(true);
  });

  it('answers the key to a locked instance without holding it, and keeps another seed apart', async () => {
    const { server, wallet, make } = setup();
    await wallet.create(PASSWORD);
    const locked = make();
    await expect(locked.slotKeyFromPassword(PASSWORD)).resolves.toMatchObject({ kind: 'passphrase' });
    expect(locked.slotKey()).toBeUndefined();
    expect(locked.unlocked).toBe(false);

    // The stored seed is another one than the instance holds: the key is answered, not held.
    const held = wallet.slotKey();
    server.walletSeed = null;
    await make().create(PASSWORD);
    await expect(wallet.slotKeyFromPassword(PASSWORD)).resolves.toMatchObject({ kind: 'passphrase' });
    expect(wallet.slotKey()).toBe(held);
  });

  it('refuses without a seed, for a prf account, without a passphrase slot and after a lock', async () => {
    const { server, wallet, make } = setup();
    expect(await code(wallet.slotKeyFromPassword(PASSWORD))).toBe('wallet-seed-missing');
    server.seedProtection = 'prf';
    expect(await code(wallet.slotKeyFromPassword(PASSWORD))).toBe('seed-protection-mismatch');
    server.seedProtection = 'password';
    await wallet.create(PASSWORD);
    const stored = server.walletSeed as Record<string, unknown>;
    server.walletSeed = { ...stored, slots: [] };
    await expect(make().slotKeyFromPassword(PASSWORD)).rejects.toMatchObject({ reason: 'no-slot' });
    server.walletSeed = stored;

    const holder: { wallet?: PasswordWallet } = {};
    const locking = new PasswordWallet(
      {
        api: server.api,
        bitcoinNetwork: 'testnet4',
        argon2id: async (password, salt, options) => {
          holder.wallet?.lock();
          return fastArgon(password, salt, options);
        },
      },
      { token: 'wallet-token', walletAccountId: ACCOUNT },
    );
    holder.wallet = locking;
    expect(await code(locking.slotKeyFromPassword(PASSWORD))).toBe('wallet-locked');
    expect(locking.slotKey()).toBeUndefined();
  });
});
