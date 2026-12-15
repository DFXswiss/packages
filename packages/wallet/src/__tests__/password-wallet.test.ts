import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import {
  Argon2idFunction,
  EncryptedSecretUnreadableError,
  ImportedWallets,
  KeyRing,
  PasswordWallet,
  PasswordWalletDeps,
  WALLET_SEED_ENTROPY_BYTES,
  WalletManagement,
  decodeWalletSeedPlaintext,
  encodeWalletSeedPlaintext,
} from '../index';
import { mnemonicFromEntropy } from '../derivation/v1';
import type { EncryptedSecretRandom } from '../encrypted-secret/encrypted-secret';
import { base64UrlEncode, concatBytes, utf8ToBytes } from '../util/bytes';
import { FakeWalletServer } from './helpers/fake-wallet-server';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const PASSWORD = 'first password 1';
const NEW_PASSWORD = 'second password 2';
const TESTNET_WIF_KEY = new Uint8Array(32).fill(0x11);

/** A fast stand-in for Argon2id; `before` runs before each derivation (e.g. a lock). */
function fastArgon(before?: () => void): Argon2idFunction & { count: number } {
  const fn = (async (password: Uint8Array, salt: Uint8Array) => {
    fn.count++;
    before?.();
    return sha256(concatBytes(password, new Uint8Array([0]), salt));
  }) as Argon2idFunction & { count: number };
  fn.count = 0;
  return fn;
}

function setup(
  options: { argon?: Argon2idFunction; random?: EncryptedSecretRandom; deps?: Partial<PasswordWalletDeps> } = {},
) {
  const server = new FakeWalletServer();
  const argon = options.argon ?? fastArgon();
  const wallet = new PasswordWallet(
    {
      api: server.api,
      bitcoinNetwork: 'testnet4',
      argon2id: argon,
      random: options.random,
      now: () => new Date('2026-12-08T00:00:00.000Z'),
      ...options.deps,
    },
    { token: 'wallet-token', walletAccountId: ACCOUNT },
  );
  return { server, wallet, argon };
}

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EncryptedSecretUnreadableError) return error.reason;
    return (error as { code: string }).code;
  }
  throw new Error('expected a failure');
}

const assert = jest.fn(async () => ({ id: 'credential', response: { signature: 'c2ln' } }));

beforeEach(() => assert.mockClear());

describe('wallet seed plaintext', () => {
  const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

  it('round-trips and normalizes the words', () => {
    const bytes = encodeWalletSeedPlaintext({ t: 'wallet-seed', v: 1, mnemonic, createdAt: 'now' });
    expect(decodeWalletSeedPlaintext(bytes)).toEqual({ t: 'wallet-seed', v: 1, mnemonic, createdAt: 'now' });
  });

  it.each([
    ['no JSON', 'x'],
    ['another type', JSON.stringify({ t: 'bip39', v: 1, mnemonic, createdAt: 'now' })],
    ['another version', JSON.stringify({ t: 'wallet-seed', v: 2, mnemonic, createdAt: 'now' })],
    ['no time', JSON.stringify({ t: 'wallet-seed', v: 1, mnemonic })],
    ['wrong words', JSON.stringify({ t: 'wallet-seed', v: 1, mnemonic: 'abandon abandon', createdAt: 'now' })],
    ['null', 'null'],
  ])('refuses %s', (_name, text) => {
    expect(() => decodeWalletSeedPlaintext(utf8ToBytes(text))).toThrow(
      expect.objectContaining({ code: 'invalid-wallet-seed' }),
    );
  });
});

describe('PasswordWallet', () => {
  it('draws, encrypts and stores the seed of a new password account, then holds it unlocked', async () => {
    const { server, wallet } = setup();
    expect(WALLET_SEED_ENTROPY_BYTES).toBe(16);
    await expect(wallet.state()).resolves.toEqual({ seedProtection: 'password', walletSeed: null });
    const ring = await wallet.create(PASSWORD);
    expect(ring).toBeInstanceOf(KeyRing);
    expect(ring.mnemonic().split(' ')).toHaveLength(12);
    expect(wallet.unlocked).toBe(true);
    expect(wallet.slotKey()).toMatchObject({ kind: 'passphrase', walletAccountId: ACCOUNT });

    const store = server.requests.find((request) => request.method === 'POST' && request.url.endsWith('/wallet/seed'));
    const body = JSON.parse(store?.body as string);
    expect(Object.keys(body).sort()).toEqual(['id', 'payload', 'slots']);
    expect(body.slots).toHaveLength(1);
    expect(body.slots[0]).toEqual({
      v: 1,
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'passphrase',
      kdf: { name: 'argon2id', version: 19, memoryKiB: 65536, iterations: 3, parallelism: 1, salt: expect.any(String) },
      nonce: expect.any(String),
      wrappedKey: expect.any(String),
    });
    expect(store?.headers.Authorization).toBe('Bearer wallet-token');

    // The same seed opens again from the held data key and, after a lock, with the password.
    const again = await wallet.keys();
    expect(again.bitcoinAddress(0, 0).address).toBe(ring.bitcoinAddress(0, 0).address);
    wallet.lock();
    expect(wallet.unlocked).toBe(false);
    expect(wallet.slotKey()).toBeUndefined();
    await expect(wallet.keys()).rejects.toMatchObject({ code: 'wallet-locked' });
    const unlocked = await wallet.unlock(PASSWORD);
    expect(unlocked.mnemonic()).toBe(ring.mnemonic());
  });

  it('uses the stronger parameters it is given', async () => {
    const { server, wallet } = setup({ deps: { kdf: { memoryKiB: 131072, iterations: 4 } } });
    await wallet.create(PASSWORD);
    const { kdf } = (server.walletSeed?.slots as { kdf: { memoryKiB: number; iterations: number } }[])[0];
    expect(kdf).toMatchObject({ memoryKiB: 131072, iterations: 4 });
  });

  it('draws the seed from the given randomness and stamps the time', async () => {
    let fill = 0;
    let uuid = 0;
    const random: EncryptedSecretRandom = {
      bytes: (length) => new Uint8Array(length).fill(++fill),
      uuid: () => `00000000-0000-4000-8000-0000000000c${++uuid}`,
    };
    const { server, wallet } = setup({ random, deps: { now: undefined } });
    const ring = await wallet.create(PASSWORD);
    // The first random bytes are the 16 bytes of entropy: 0x01 repeated.
    expect(ring.mnemonic()).toBe(mnemonicFromEntropy(new Uint8Array(16).fill(1)));
    expect(server.walletSeed?.id).toBe('00000000-0000-4000-8000-0000000000c1');
  });

  it('refuses a weak password, a prf account and a second seed', async () => {
    const { server, wallet } = setup();
    expect(await reason(wallet.create('short'))).toBe('weak-password');
    server.seedProtection = 'prf';
    expect(await reason(wallet.create(PASSWORD))).toBe('seed-protection-mismatch');
    expect(await reason(wallet.unlock(PASSWORD))).toBe('seed-protection-mismatch');
    server.seedProtection = 'password';
    await wallet.create(PASSWORD);
    expect(await reason(wallet.create(PASSWORD))).toBe('wallet-seed-exists');
  });

  it('stores nothing when the wallet is locked while the seed is encrypted', async () => {
    const holder: { wallet?: PasswordWallet } = {};
    const argon = fastArgon(() => holder.wallet?.lock());
    const setUp = setup({ argon });
    const wallet = (holder.wallet = setUp.wallet);
    expect(await reason(wallet.create(PASSWORD))).toBe('wallet-locked');
    expect(setUp.server.walletSeed).toBeNull();
    expect(wallet.unlocked).toBe(false);
  });

  it('refuses a stored seed that does not open with the password it was made with', async () => {
    const { server, wallet } = setup();
    const store = server.api.storeWalletSeed.bind(server.api);
    jest.spyOn(server.api, 'storeWalletSeed').mockImplementation(async (request, token) => {
      const stored = await store(request, token);
      return {
        ...stored,
        slots: stored.slots.map((slot) => ({ ...slot, wrappedKey: base64UrlEncode(new Uint8Array(48)) })),
      };
    });
    expect(await reason(wallet.create(PASSWORD))).toBe('slot-auth-failed');
    expect(wallet.unlocked).toBe(false);
  });

  it('opens nothing with a wrong password, without a stored seed or without a passphrase slot', async () => {
    const { server, wallet } = setup();
    expect(await reason(wallet.unlock(PASSWORD))).toBe('wallet-seed-missing');
    await wallet.create(PASSWORD);
    wallet.lock();
    expect(await reason(wallet.unlock('wrong password'))).toBe('slot-auth-failed');
    expect(wallet.unlocked).toBe(false);
    (server.walletSeed as { slots: unknown[] }).slots = [null];
    expect(await reason(wallet.unlock(PASSWORD))).toBe('no-slot');
    (server.walletSeed as { slots: unknown }).slots = undefined;
    expect(await reason(wallet.unlock(PASSWORD))).toBe('no-slot');
  });

  it('drops an unlock that a lock overtook and wipes its ring', async () => {
    const holder: { wallet?: PasswordWallet } = {};
    let lockNext = false;
    const argon = fastArgon(() => {
      if (lockNext) holder.wallet?.lock();
    });
    const setUp = setup({ argon });
    const wallet = (holder.wallet = setUp.wallet);
    await wallet.create(PASSWORD);
    wallet.lock();
    lockNext = true;
    expect(await reason(wallet.unlock(PASSWORD))).toBe('wallet-locked');
    expect(wallet.unlocked).toBe(false);
  });

  it('drops a ring that a lock overtook while it was rebuilt from the held key', async () => {
    const { wallet } = setup();
    await wallet.create(PASSWORD);
    const pending = wallet.keys();
    wallet.lock();
    expect(await reason(pending)).toBe('wallet-locked');
  });

  it('changes the password of the wallet seed, the imports and the private keys at once, after a passkey assertion', async () => {
    const { server, wallet, argon } = setup();
    await wallet.create(PASSWORD);
    const imports = new ImportedWallets(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: wallet.slotKey() },
    );
    await imports.add({
      mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      name: 'Old wallet',
    });
    const management = new WalletManagement(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: wallet.slotKey() },
    );
    // A password account adds a private key like a PRF account; it is re-wrapped with the rest.
    await management.addPrivateKey({ wif: testnetWif(), name: 'Paper key' });
    expect(server.wallets[0]).toMatchObject({ kind: 'private-key' });
    // Secrets without a passphrase slot and watch-only wallets are not part of the change.
    server.importedSeeds.push({ id: 'prf-only', slots: [{ kind: 'passkey-prf', credentialId: 'c' }] });
    server.wallets.push({ id: 'watch', kind: 'xpub', secret: null });
    server.wallets.push({ id: 'seed-in-list', kind: 'seed', secret: { slots: [{ kind: 'passphrase' }] } });

    const before = argon.count;
    await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
    // One derivation for the new password, one for the current: every slot of this device shares the parameters.
    expect(argon.count - before).toBe(2);
    expect(assert).toHaveBeenCalledWith(expect.objectContaining({ challengeId: 'challenge-1' }));
    const change = server.passwordChange as { slots: { secretId: string }[]; challengeId: string; response: unknown };
    expect(change.challengeId).toBe('challenge-1');
    expect(change.response).toEqual({ id: 'credential', response: { signature: 'c2ln' } });
    expect(change.slots.map((entry) => entry.secretId).sort()).toEqual(
      [server.walletSeed?.id, server.importedSeeds[0].id, server.wallets[0].id].sort(),
    );

    // The held key follows the new password; after a lock only the new password opens the seed and the imports.
    const importId = server.importedSeeds[0].id;
    expect((await imports.list()).find((entry) => entry.id === importId)).toMatchObject({ readable: false });
    const renewed = new ImportedWallets(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: wallet.slotKey() },
    );
    expect((await renewed.list()).find((entry) => entry.id === importId)).toMatchObject({
      readable: true,
      name: 'Old wallet',
    });
    wallet.lock();
    expect(await reason(wallet.unlock(PASSWORD))).toBe('slot-auth-failed');
    await wallet.unlock(NEW_PASSWORD);
    const reopened = new WalletManagement(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: wallet.slotKey() },
    );
    await expect(reopened.revealPrivateKey(server.wallets[0].id as string)).resolves.toEqual({
      wif: testnetWif(),
      name: 'Paper key',
    });
  });

  it('derives once per set of parameters when the slots differ', async () => {
    const { server, wallet, argon } = setup();
    await wallet.create(PASSWORD);
    const other = new PasswordWallet(
      { api: server.api, bitcoinNetwork: 'testnet4', argon2id: argon, kdf: { iterations: 4 } },
      { token: 'wallet-token', walletAccountId: ACCOUNT },
    );
    // An import made by another device of the account, with other parameters (same password).
    const otherKey = await (other as unknown as { derive: (p: string, k: unknown) => Promise<unknown> }).derive(
      PASSWORD,
      (other as unknown as { newKdf: () => unknown }).newKdf(),
    );
    const imports = new ImportedWallets(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: otherKey as never },
    );
    await imports.add({
      mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      name: 'Other device',
    });
    const before = argon.count;
    await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
    expect(argon.count - before).toBe(3);
  });

  it('sends the step-up assertion without PRF results, whatever shape the app gave it', async () => {
    const { server, wallet } = setup();
    await wallet.create(PASSWORD);
    let changes = 0;
    const sent = async (clientExtensionResults: unknown) => {
      const response = { id: 'credential', response: { signature: 'c2ln' }, clientExtensionResults };
      const [current, next] = changes++ % 2 === 0 ? [PASSWORD, NEW_PASSWORD] : [NEW_PASSWORD, PASSWORD];
      await wallet.changePassword({ currentPassword: current, newPassword: next, assert: async () => response });
      return (server.passwordChange as { response: Record<string, unknown> }).response;
    };
    expect(await sent({ prf: { results: { first: 'cHJmLW91dHB1dA' } }, credProps: { rk: true } })).toEqual({
      id: 'credential',
      response: { signature: 'c2ln' },
      clientExtensionResults: { credProps: { rk: true } },
    });
    for (const shape of [null, [], 'x']) {
      expect((await sent(shape)).clientExtensionResults).toEqual(shape);
    }
  });

  describe('the private keys, by the feature list of GET wallet/config', () => {
    const walletListRequests = (server: FakeWalletServer) =>
      server.requests.filter((request) => request.method === 'GET' && request.url.endsWith('/v1/wallet/wallets'));

    /** A password account with its seed, one imported seed and one private key, all under the password. */
    async function withPrivateKey(features?: Record<string, boolean>) {
      const setUp = setup();
      await setUp.wallet.create(PASSWORD);
      const keys = { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: setUp.wallet.slotKey() };
      const imports = new ImportedWallets(
        { api: setUp.server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
        keys,
      );
      await imports.add({
        mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
        name: 'Old wallet',
      });
      const management = new WalletManagement(
        { api: setUp.server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
        keys,
      );
      await management.addPrivateKey({ wif: testnetWif(), name: 'Paper key' });
      setUp.server.features = features;
      setUp.server.requests.length = 0;
      return setUp;
    }

    const changedIds = (server: FakeWalletServer) =>
      (server.passwordChange as { slots: { secretId: string }[] }).slots.map((entry) => entry.secretId).sort();

    it('never asks for the wallet list while wallet-api switches wallet management off', async () => {
      const { server, wallet } = await withPrivateKey({ walletManagement: false, passwordWallet: true });
      // wallet-api answers the list with 403 while the switch is off; the change must not even ask.
      server.disabled.add('wallets');
      await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
      expect(walletListRequests(server)).toHaveLength(0);
      expect(server.requests.some((request) => request.url.endsWith('/v1/wallet/config'))).toBe(true);
      // The imported seeds are read whatever the switch: wallet-api needs each slot of them.
      expect(server.requests.some((request) => request.url.endsWith('/v1/wallet/imported-seeds'))).toBe(true);
      expect(changedIds(server)).toEqual([server.walletSeed?.id, server.importedSeeds[0].id].sort());
    });

    it('collects the private keys while wallet-api offers wallet management', async () => {
      const { server, wallet } = await withPrivateKey({ walletManagement: true, passwordWallet: true });
      await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
      expect(walletListRequests(server)).toHaveLength(1);
      expect(changedIds(server)).toEqual(
        [server.walletSeed?.id, server.importedSeeds[0].id, server.wallets[0].id].sort(),
      );
    });

    it.each([
      ['an older wallet-api without features', undefined],
      ['a feature list without the switch', { passwordWallet: true }],
    ])('asks for the wallet list with %s and collects the private keys', async (_name, features) => {
      const { server, wallet } = await withPrivateKey(features);
      await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
      expect(walletListRequests(server)).toHaveLength(1);
      expect(changedIds(server)).toContain(server.wallets[0].id);
    });

    it('asks for the wallet list when the config cannot be read, so no private key is left out', async () => {
      const { server, wallet } = await withPrivateKey({ walletManagement: false });
      jest.spyOn(server.api, 'config').mockRejectedValueOnce(Object.assign(new Error('down'), { statusCode: 503 }));
      await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
      expect(walletListRequests(server)).toHaveLength(1);
      expect(changedIds(server)).toContain(server.wallets[0].id);
    });

    it('skips the private keys on 403 when the switch went off after the config said on', async () => {
      const { server, wallet } = await withPrivateKey({ walletManagement: true });
      server.disabled.add('wallets');
      await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
      expect(walletListRequests(server)).toHaveLength(1);
      expect(changedIds(server)).toEqual([server.walletSeed?.id, server.importedSeeds[0].id].sort());
    });
  });

  it('skips the private keys while wallet management is switched off, and passes on other failures', async () => {
    const { server, wallet } = setup();
    await wallet.create(PASSWORD);
    server.disabled.add('wallets');
    await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
    expect((server.passwordChange as { slots: unknown[] }).slots).toHaveLength(1);

    jest.spyOn(server.api, 'wallets').mockRejectedValueOnce(Object.assign(new Error('down'), { statusCode: 503 }));
    await expect(
      wallet.changePassword({ currentPassword: NEW_PASSWORD, newPassword: PASSWORD, assert }),
    ).rejects.toThrow('down');
  });

  it('changes nothing with a wrong current password, a weak new one or without a seed', async () => {
    const { server, wallet } = setup();
    expect(await reason(wallet.changePassword({ currentPassword: PASSWORD, newPassword: 'short', assert }))).toBe(
      'weak-password',
    );
    expect(await reason(wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert }))).toBe(
      'wallet-seed-missing',
    );
    await wallet.create(PASSWORD);
    expect(
      await reason(wallet.changePassword({ currentPassword: 'wrong password', newPassword: NEW_PASSWORD, assert })),
    ).toBe('slot-auth-failed');
    expect(assert).not.toHaveBeenCalled();
    expect(server.requests.some((request) => request.url.includes('/seed/password'))).toBe(false);
    expect(server.passwordChange).toBeUndefined();
  });

  it('keeps the old password when a lock comes before or during the passkey assertion', async () => {
    const { server, wallet } = setup();
    await wallet.create(PASSWORD);
    assert.mockImplementationOnce(async () => {
      wallet.lock();
      return { id: 'credential', response: {} };
    });
    expect(await reason(wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert }))).toBe(
      'wallet-locked',
    );
    expect(server.passwordChange).toBeUndefined();

    let lockNow = false;
    const argon = fastArgon(() => {
      if (lockNow) locking.lock();
    });
    const locking = new PasswordWallet(
      { api: server.api, bitcoinNetwork: 'testnet4', argon2id: argon },
      { token: 'wallet-token', walletAccountId: ACCOUNT },
    );
    lockNow = true;
    const begins = server.requests.filter((request) => request.url.endsWith('/seed/password/begin')).length;
    expect(await reason(locking.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert }))).toBe(
      'wallet-locked',
    );
    expect(server.requests.filter((request) => request.url.endsWith('/seed/password/begin'))).toHaveLength(begins);
  });

  it('does not keep a password key when the change ran while locked', async () => {
    const { wallet } = setup();
    await wallet.create(PASSWORD);
    wallet.lock();
    await wallet.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, assert });
    expect(wallet.slotKey()).toBeUndefined();
    await wallet.unlock(NEW_PASSWORD);
    expect(wallet.unlocked).toBe(true);
  });
});

/** A testnet WIF key (compressed) of {@link TESTNET_WIF_KEY}. */
function testnetWif(): string {
  return createBase58check(sha256).encode(concatBytes(new Uint8Array([0xef]), TESTNET_WIF_KEY, new Uint8Array([1])));
}
