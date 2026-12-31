import type { WalletApi, WalletImportedSeed, WalletImportedSeedRequest } from '@dfx.swiss/core';
import type { WalletEnv } from '../config/environment';
import { KeyRing } from '../derivation/keyring';
import { SlotKey, deriveSlotKey, encryptSecret } from '../encrypted-secret/encrypted-secret';
import { importAccounts, importAddress } from '../imported-seed/descriptors';
import { ImportedWallets } from '../imported-seed/imported-wallets';
import { httpError } from './helpers/http-error';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const LEGAL = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

/** wallet-api in memory, as far as the imports use it. Records every call; never sees a word. */
function fakeApi() {
  const seeds: WalletImportedSeed[] = [];
  const descriptors: { descriptor: string; importId?: string }[] = [];
  const calls: unknown[][] = [];
  let descriptorError: unknown;
  const account = { addresses: [] as { address: string; total: number; used: boolean }[] };
  const own: { chain: string; address: string }[] = [];
  let createError: unknown;
  const api = {
    addresses: async (token?: string) => (calls.push(['addresses', token]), own.slice()),
    importedSeeds: async (token?: string) => (
      calls.push(['list', token]),
      { items: seeds.map((seed) => ({ ...seed })) }
    ),
    createImportedSeed: async (request: WalletImportedSeedRequest, token?: string) => {
      calls.push(['create', token]);
      if (createError) throw createError;
      const seed: WalletImportedSeed = {
        id: request.id,
        createdAt: '2026-12-07T10:00:00.000Z',
        updatedAt: '2026-12-07T10:00:00.000Z',
        payload: request.payload,
        slots: request.slots.map((slot) => ({ ...slot, kdf: null, createdAt: '2026-12-07T10:00:00.000Z' })),
      };
      seeds.push(seed);
      return seed;
    },
    bitcoinRegisterDescriptor: async (blockchain: string, request: { descriptor: string; importId?: string }) => {
      calls.push(['descriptor', blockchain]);
      if (descriptorError) throw descriptorError;
      descriptors.push(request);
      return { descriptorId: 'd', descriptor: request.descriptor, scannedAt: null };
    },
    deleteImportedSeed: async (id: string) => {
      calls.push(['delete', id]);
      const index = seeds.findIndex((seed) => seed.id === id);
      if (index >= 0) seeds.splice(index, 1);
    },
    addImportedSeedSlot: async (id: string, slot: WalletImportedSeed['slots'][number]) => {
      calls.push(['slot', id]);
      (seeds.find((seed) => seed.id === id) as WalletImportedSeed).slots.push({ ...slot, kdf: null, createdAt: 'now' });
      return slot;
    },
    bitcoinAccount: async (blockchain: string, request: unknown, token?: string) => {
      calls.push(['account', blockchain, request, token]);
      return account;
    },
    bitcoinBalanceHistory: async (blockchain: string, request: unknown, token?: string) => {
      calls.push(['history', blockchain, request, token]);
      return { points: [] };
    },
  };
  return {
    api: api as unknown as WalletApi,
    seeds,
    descriptors,
    calls,
    account,
    own,
    failDescriptors: (error: unknown) => (descriptorError = error),
    failCreate: (error: unknown) => (createError = error),
  };
}

let uuid = 0;
const random = {
  bytes: (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length)),
  uuid: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}`,
};

const keyOf = (fill: number, credentialId = 'Y3JlZA'): Promise<SlotKey> =>
  deriveSlotKey({ prfOutput: new Uint8Array(32).fill(fill), walletAccountId: ACCOUNT, credentialId });

async function setup(slotKey?: SlotKey, env?: WalletEnv) {
  const fake = fakeApi();
  const wallets = new ImportedWallets(
    {
      api: fake.api,
      blockchain: 'Bitcoin',
      bitcoinNetwork: 'mainnet',
      env,
      random,
      now: () => new Date('2026-12-07T10:00:00Z'),
    },
    { token: 'session', walletAccountId: ACCOUNT, slotKey: slotKey ?? (await keyOf(1)) },
  );
  return { fake, wallets };
}

describe('imported wallets of a passkey wallet (M-03 part B)', () => {
  it('previews the first address on the device only', async () => {
    const { fake, wallets } = await setup();
    expect(wallets.preview({ mnemonic: ABANDON })).toEqual({
      firstAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
      wordCount: 12,
    });
    expect(fake.calls).toEqual([]);
  });

  it('adds an import: ciphertext to wallet-api, then its four descriptors', async () => {
    const { fake, wallets } = await setup();
    const entry = await wallets.add({ mnemonic: ABANDON, passphrase: '', name: 'Savings' });
    expect(entry).toMatchObject({ readable: true, name: 'Savings', wordCount: 12, hasPassphrase: false });
    expect(fake.seeds).toHaveLength(1);
    const stored = JSON.stringify(fake.seeds[0]);
    for (const secret of ['abandon', 'Savings']) expect(stored).not.toContain(secret);
    expect(fake.descriptors.map((entry) => entry.descriptor.split('(')[0])).toEqual(['wpkh', 'tr', 'sh', 'pkh']);
    expect(fake.descriptors.every((entry) => entry.importId === fake.seeds[0].id)).toBe(true);
    expect(fake.calls.filter((call) => call[0] === 'create')).toEqual([['create', 'session']]);
  });

  it('lists what this passkey can open and marks what it cannot', async () => {
    const { fake, wallets } = await setup();
    await wallets.add({ mnemonic: ABANDON, passphrase: 'p', name: 'One' });
    const other = new ImportedWallets(
      { api: fake.api, blockchain: 'Bitcoin', bitcoinNetwork: 'mainnet', random },
      { token: 'session', walletAccountId: ACCOUNT, slotKey: await keyOf(2, 'b3RoZXI') },
    );
    await other.add({ mnemonic: LEGAL, name: 'Two' });
    expect(await wallets.list()).toEqual([
      expect.objectContaining({ readable: true, name: 'One', hasPassphrase: true }),
      expect.objectContaining({ readable: false, reason: 'no-slot' }),
    ]);
    // A payload moved from another import does not authenticate.
    fake.seeds[0].payload = { ...fake.seeds[1].payload };
    expect((await wallets.list())[0]).toMatchObject({ readable: false, reason: 'payload-auth-failed' });
  });

  it('lists a plaintext it cannot parse as invalid', async () => {
    const { fake, wallets } = await setup();
    const id = '00000000-0000-4000-8000-00000000dead';
    const sealed = await encryptSecret({
      context: { purpose: 'imported-seed', walletAccountId: ACCOUNT, secretId: id },
      plaintext: new TextEncoder().encode('not json'),
      slotKeys: [await keyOf(1)],
    });
    fake.seeds.push({
      id,
      createdAt: 'c',
      updatedAt: 'u',
      payload: sealed.payload,
      slots: sealed.slots.map((slot) => ({ ...slot, kdf: null, createdAt: 'c' })),
    });
    expect(await wallets.list()).toEqual([{ id, createdAt: 'c', readable: false, reason: 'invalid' }]);
  });

  it('draws the import id from the platform when no randomness is injected', async () => {
    const fake = fakeApi();
    const wallets = new ImportedWallets(
      { api: fake.api, blockchain: 'Bitcoin', bitcoinNetwork: 'mainnet' },
      { token: 'session', walletAccountId: ACCOUNT, slotKey: await keyOf(1) },
    );
    const entry = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    expect(entry.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('opens an import into a key ring of its own, reveals its words, and wipes it', async () => {
    const { fake, wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const opened = await wallets.open(id);
    expect(await wallets.open(id)).toBe(opened);
    expect(opened.name).toBe('Savings');
    expect(opened.keys.bitcoinAddress(0, 0).address).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    expect(opened.accounts.map((account) => account.scriptType)).toEqual(['wpkh', 'tr', 'sh-wpkh', 'pkh']);
    expect(await wallets.revealWords(id)).toEqual({ words: ABANDON.split(' '), passphrase: '' });
    wallets.wipe();
    expect(opened.keys.wiped).toBe(true);
    expect(wallets.available).toBe(false);
    await expect(wallets.list()).rejects.toMatchObject({ code: 'import-unavailable-no-prf' });
    void fake;
  });

  it('removes an import and wipes its open ring first', async () => {
    const { fake, wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const opened = await wallets.open(id);
    await wallets.remove(id);
    expect(opened.keys.wiped).toBe(true);
    expect(fake.seeds).toEqual([]);
    await expect(wallets.open(id)).rejects.toMatchObject({ code: 'import-not-found' });
    await wallets.remove(id);
  });

  it('adds a slot for another passkey and finds the imports a passkey alone can open', async () => {
    const { fake, wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    expect(await wallets.onlySlotOf('Y3JlZA')).toEqual([id]);
    const second = await keyOf(3, 'c2Vjb25k');
    await wallets.addPasskey(id, second);
    expect(await wallets.onlySlotOf('Y3JlZA')).toEqual([]);
    const viaSecond = new ImportedWallets(
      { api: fake.api, blockchain: 'Bitcoin', bitcoinNetwork: 'mainnet' },
      { token: 'session', walletAccountId: ACCOUNT, slotKey: second },
    );
    expect((await viaSecond.open(id)).name).toBe('Savings');
  });

  it('deletes the stored import again when its seed is a wallet already', async () => {
    for (const [code, expected] of [
      ['DescriptorRegisteredInAccount', 'import-duplicate'],
      ['DescriptorRegisteredElsewhere', 'import-registered-elsewhere'],
      ['TooManyDescriptors', undefined],
    ] as const) {
      const { fake, wallets } = await setup();
      const error = Object.assign(new Error(code), { code });
      fake.failDescriptors(error);
      const failure = wallets.add({ mnemonic: ABANDON, name: 'Savings' });
      await (expected
        ? expect(failure).rejects.toMatchObject({ code: expected })
        : expect(failure).rejects.toBe(error));
      expect(fake.seeds).toEqual([]);
    }
  });

  it('refuses the words of the passkey wallet itself before storing anything', async () => {
    const { fake, wallets } = await setup();
    fake.own.push({ chain: 'bitcoin', address: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' });
    await expect(wallets.add({ mnemonic: ABANDON, name: 'Mine' })).rejects.toMatchObject({ code: 'import-duplicate' });
    expect(fake.calls.map((call) => call[0])).toEqual(['addresses']);
  });

  it('refuses the passkey wallet words by the regtest address a DEV or STG account registered, not on PRD', async () => {
    const own = KeyRing.fromImportedSeed({ mnemonic: ABANDON }, { bitcoinNetwork: 'regtest', env: 'loc' });
    const regtest = own.bitcoinAddress(0, 0).address;
    own.wipe();
    for (const env of ['dev', 'stg'] as const) {
      const { fake, wallets } = await setup(undefined, env);
      fake.own.push({ chain: 'bitcoin', address: regtest });
      await expect(wallets.add({ mnemonic: ABANDON, name: 'Mine' })).rejects.toMatchObject({
        code: 'import-duplicate',
      });
    }
    const { fake, wallets } = await setup(undefined, 'prd');
    fake.own.push({ chain: 'bitcoin', address: regtest });
    await expect(wallets.add({ mnemonic: ABANDON, name: 'Fine' })).resolves.toMatchObject({ readable: true });
  });

  it('refuses the passkey wallet words on any stored network and by its EVM account, not other entries', async () => {
    const own = KeyRing.fromImportedSeed({ mnemonic: ABANDON }, { bitcoinNetwork: 'mainnet' });
    const testnet = own.forBitcoinNetwork('testnet4').bitcoinAddress(0, 0).address;
    const evm = own.evm(0).address;
    own.wipe();
    // The imports use mainnet; the passkey wallet stored its address on testnet4, or only its EVM account.
    for (const stored of [
      { chain: 'bitcoin', address: testnet },
      { chain: 'ethereum', address: evm.toUpperCase().replace('0X', '0x') },
    ]) {
      const { fake, wallets } = await setup();
      fake.own.push(stored);
      await expect(wallets.add({ mnemonic: ABANDON, name: 'Mine' })).rejects.toMatchObject({
        code: 'import-duplicate',
      });
      expect(fake.seeds).toEqual([]);
    }
    // Entries that cannot be this seed: other prefixes, a network PRD may not derive, other families, other seeds.
    const { fake, wallets } = await setup();
    const other = KeyRing.fromImportedSeed({ mnemonic: LEGAL }, { bitcoinNetwork: 'mainnet' });
    fake.own.push(
      { chain: 'bitcoin', address: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2' },
      { chain: 'bitcoin', address: 42 as unknown as string },
      { chain: 'bitcoin', address: 'bcrt1qnotderivableonprd' },
      { chain: 'bitcoin', address: other.bitcoinAddress(0, 0).address },
      { chain: 'bitcoin', address: other.bitcoinAddress(0, 0).address },
      { chain: 'ethereum', address: other.evm(0).address },
      { chain: 'spark', address: 'spark1abc' },
    );
    other.wipe();
    await expect(wallets.add({ mnemonic: ABANDON, name: 'Fine' })).resolves.toMatchObject({ readable: true });
  });

  it('hands out nothing it decrypted before a lock, and stores nothing after one', async () => {
    const { fake, wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const api = fake.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const list = api.importedSeeds;
    // The lock comes while the list of stored imports is read.
    api.importedSeeds = async (...args) => {
      const answer = await list(...args);
      wallets.wipe();
      return answer;
    };
    await expect(wallets.revealWords(id)).rejects.toMatchObject({ code: 'import-unavailable-no-prf' });

    const second = await setup();
    const secondApi = second.fake.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    await second.wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const secondList = secondApi.importedSeeds;
    secondApi.importedSeeds = async (...args) => {
      const answer = await secondList(...args);
      second.wallets.wipe();
      return answer;
    };
    await expect(second.wallets.list()).rejects.toMatchObject({ code: 'import-unavailable-no-prf' });

    const third = await setup();
    const thirdApi = third.fake.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    thirdApi.addresses = async () => (third.wallets.wipe(), []);
    await expect(third.wallets.add({ mnemonic: ABANDON, name: 'Late' })).rejects.toMatchObject({
      code: 'import-unavailable-no-prf',
    });
    expect(third.fake.seeds).toEqual([]);
  });

  it('keeps an import that could not be deleted openable', async () => {
    const { fake, wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const api = fake.api as unknown as { deleteImportedSeed: () => Promise<void> };
    const offline = new Error('offline');
    api.deleteImportedSeed = () => Promise.reject(offline);
    await expect(wallets.remove(id)).rejects.toBe(offline);
    expect((await wallets.open(id)).name).toBe('Savings');
    // Refused while a payment of the import is not final: named, and the import stays openable.
    const pending = Object.assign(new Error('pending'), { code: 'ImportedSeedPaymentPending', statusCode: 409 });
    api.deleteImportedSeed = () => Promise.reject(pending);
    await expect(wallets.remove(id)).rejects.toMatchObject({ code: 'import-payment-pending', cause: pending });
    expect((await wallets.open(id)).name).toBe('Savings');
  });

  it('maps the limit of 20 and cleans up after a lost answer of the store', async () => {
    const cases: [unknown, string | undefined, boolean][] = [
      [
        Object.assign(new Error('limit'), { code: 'TooManyImportedSeeds', statusCode: 409 }),
        'import-limit-reached',
        false,
      ],
      [Object.assign(new Error('lost'), { statusCode: 0 }), undefined, true],
      [Object.assign(new Error('timeout'), { statusCode: 408 }), undefined, true],
      [Object.assign(new Error('down'), { statusCode: 502 }), undefined, true],
      // The status the body names counts: a 400 that names a 503 may have stored the seed, so it is deleted again.
      [await httpError(400, { statusCode: 503, message: 'x' }), undefined, true],
      [new Error('network'), undefined, true],
      [Object.assign(new Error('bad'), { code: 'EncryptedSecretInvalid', statusCode: 400 }), undefined, false],
    ];
    for (const [error, code, cleaned] of cases) {
      const { fake, wallets } = await setup();
      fake.failCreate(error);
      const failure = wallets.add({ mnemonic: ABANDON, name: 'Savings' });
      await (code ? expect(failure).rejects.toMatchObject({ code }) : expect(failure).rejects.toBe(error));
      expect(fake.calls.some((call) => call[0] === 'delete')).toBe(cleaned);
    }
  });

  it('keeps the store error when the cleanup after a lost answer fails too', async () => {
    const { fake, wallets } = await setup();
    const lost = Object.assign(new Error('lost'), { statusCode: 0 });
    fake.failCreate(lost);
    (fake.api as unknown as { deleteImportedSeed: () => Promise<void> }).deleteImportedSeed = () =>
      Promise.reject(new Error('offline'));
    await expect(wallets.add({ mnemonic: ABANDON, name: 'Savings' })).rejects.toBe(lost);
  });

  it('drops a ring that was being opened when the wallet locked', async () => {
    const { wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const build = KeyRing.fromImportedSeed.bind(KeyRing);
    let built: KeyRing | undefined;
    // The lock comes after the decryption, while the ring is built.
    const spy = jest.spyOn(KeyRing, 'fromImportedSeed').mockImplementation((input, options) => {
      wallets.wipe();
      built = build(input, options);
      return built;
    });
    try {
      await expect(wallets.open(id)).rejects.toMatchObject({ code: 'import-unavailable-no-prf' });
    } finally {
      spy.mockRestore();
    }
    expect(built?.wiped).toBe(true);
    // Nothing was cached: a later open needs a new session.
    await expect(wallets.open(id)).rejects.toMatchObject({ code: 'import-unavailable-no-prf' });
  });

  it('builds one ring for two openings at the same time, and the lock wipes it', async () => {
    const { wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const [first, second] = await Promise.all([wallets.open(id), wallets.open(id)]);
    expect(second).toBe(first);
    wallets.wipe();
    expect(first.keys.wiped).toBe(true);
  });

  it('drops a ring that was being opened when the import was removed', async () => {
    const { wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const build = KeyRing.fromImportedSeed.bind(KeyRing);
    let built: KeyRing | undefined;
    const spy = jest.spyOn(KeyRing, 'fromImportedSeed').mockImplementation((input, options) => {
      built = build(input, options);
      void wallets.remove(id);
      return built;
    });
    try {
      await expect(wallets.open(id)).rejects.toMatchObject({ code: 'import-not-found' });
    } finally {
      spy.mockRestore();
    }
    expect(built?.wiped).toBe(true);
  });

  it('wipes only its own entry when an old ring is wiped', async () => {
    const { wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const first = await wallets.open(id);
    first.wipe();
    const second = await wallets.open(id);
    first.wipe();
    expect(await wallets.open(id)).toBe(second);
  });

  it('keeps the descriptor error when the cleanup fails as well', async () => {
    const { fake, wallets } = await setup();
    fake.failDescriptors(Object.assign(new Error('x'), { code: 'DescriptorRegisteredInAccount' }));
    (fake.api as unknown as { deleteImportedSeed: () => Promise<void> }).deleteImportedSeed = () =>
      Promise.reject(new Error('offline'));
    await expect(wallets.add({ mnemonic: ABANDON, name: 'Savings' })).rejects.toMatchObject({
      code: 'import-duplicate',
    });
  });

  it('is unavailable without the second PRF output of the passkey', async () => {
    const fake = fakeApi();
    const wallets = new ImportedWallets(
      { api: fake.api, blockchain: 'Bitcoin', bitcoinNetwork: 'mainnet' },
      { token: 'session', walletAccountId: ACCOUNT },
    );
    expect(wallets.available).toBe(false);
    await expect(wallets.add({ mnemonic: ABANDON, name: 'x' })).rejects.toMatchObject({
      code: 'import-unavailable-no-prf',
    });
    expect(fake.calls).toEqual([]);
  });

  it('reads balance and history of one import from wallet-api', async () => {
    const { fake, wallets } = await setup();
    await wallets.account('i', 'tr', 10);
    await wallets.account('i');
    await wallets.balanceHistory('i', 'chf', '1m');
    expect(fake.calls).toEqual([
      ['account', 'Bitcoin', { importId: 'i', scriptType: 'tr', historyLimit: 10 }, 'session'],
      ['account', 'Bitcoin', { importId: 'i' }, 'session'],
      ['history', 'Bitcoin', { importId: 'i', currency: 'chf', period: '1m' }, 'session'],
    ]);
    expect(wallets.canSpend('wpkh')).toBe(true);
    expect(wallets.canSpend('tr')).toBe(false);
  });

  it('finds the next unused address and the BIP-84 addresses that hold coins', async () => {
    const { fake, wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const opened = await wallets.open(id);
    const wpkh = importAccounts(KeyRing.fromImportedSeed({ mnemonic: ABANDON }, { bitcoinNetwork: 'mainnet' }))[0];
    const tr = opened.accounts[1];
    fake.account.addresses = [
      { address: importAddress(wpkh, 'mainnet', 0, 0), total: 500, used: true },
      { address: importAddress(wpkh, 'mainnet', 0, 1), total: 0, used: true },
      { address: importAddress(wpkh, 'mainnet', 1, 0), total: 900, used: true },
      { address: importAddress(wpkh, 'mainnet', 0, 2), total: 0, used: false },
      { address: importAddress(wpkh, 'mainnet', 1, 1), total: 0, used: false },
      { address: importAddress(tr, 'mainnet', 0, 0), total: 0, used: false },
    ];
    expect(await wallets.nextAddress(opened, 0)).toBe(importAddress(wpkh, 'mainnet', 0, 2));
    expect(await wallets.nextAddress(opened, 1)).toBe(importAddress(wpkh, 'mainnet', 1, 1));
    expect(await wallets.nextAddress(opened, 0, 'tr')).toBe(importAddress(tr, 'mainnet', 0, 0));
    // The change chain of BIP-44 is not derived yet: no address is handed out.
    await expect(wallets.nextAddress(opened, 1, 'pkh')).rejects.toMatchObject({ code: 'import-syncing' });
    expect(await wallets.spendableAddresses(opened)).toEqual([
      importAddress(wpkh, 'mainnet', 1, 0),
      importAddress(wpkh, 'mainnet', 0, 0),
    ]);
  });

  it('hands out no address while the addresses of an import are still being read', async () => {
    const { fake, wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    const opened = await wallets.open(id);
    // Not derived yet: no address in the view.
    await expect(wallets.nextAddress(opened, 0)).rejects.toMatchObject({ code: 'import-syncing' });
    const wpkh = opened.accounts[0];
    fake.account.addresses = [
      { address: importAddress(wpkh, 'mainnet', 0, 0), total: 0, used: false, syncing: true } as never,
    ];
    await expect(wallets.nextAddress(opened, 0)).rejects.toMatchObject({ code: 'import-syncing' });
    // Read, but all derived addresses used: the next one is not derived yet (between two gap rounds).
    fake.account.addresses = [{ address: importAddress(wpkh, 'mainnet', 0, 0), total: 0, used: true }];
    await expect(wallets.nextAddress(opened, 0)).rejects.toMatchObject({ code: 'import-syncing' });
  });

  it('repairs an import whose descriptors were not all registered when it is opened', async () => {
    const { fake, wallets } = await setup();
    const { id } = await wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    // add() stopped after storing: no descriptor of this import is left.
    fake.descriptors.length = 0;
    await wallets.open(id);
    expect(fake.descriptors.map((entry) => entry.descriptor.split('(')[0])).toEqual(['wpkh', 'tr', 'sh', 'pkh']);
    expect(fake.descriptors.every((entry) => entry.importId === id)).toBe(true);
    // A refusal while repairing leaves the import openable.
    const again = await setup();
    const added = await again.wallets.add({ mnemonic: ABANDON, name: 'Savings' });
    again.fake.failDescriptors(Object.assign(new Error('offline'), { statusCode: 0 }));
    await expect(again.wallets.open(added.id)).resolves.toMatchObject({ name: 'Savings' });
  });

  it('holds no reference to the slot key after a lock', async () => {
    const { wallets } = await setup();
    wallets.wipe();
    expect((wallets as unknown as { session: Record<string, unknown> }).session).toEqual({
      token: 'session',
      walletAccountId: ACCOUNT,
    });
    expect((wallets as unknown as { slotKey?: unknown }).slotKey).toBeUndefined();
  });

  it('never writes a word or a name to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      jest.spyOn(console, method).mockImplementation(() => undefined),
    );
    try {
      const { wallets } = await setup();
      const { id } = await wallets.add({ mnemonic: ABANDON, passphrase: 'secret-pass', name: 'Hidden name' });
      await wallets.list();
      await wallets.open(id);
      await wallets.revealWords(id);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
