import { sha256 } from '@noble/hashes/sha2';
import { HDKey } from '@scure/bip32';
import { createBase58check } from '@scure/base';
import {
  BitcoinNetwork,
  ImportedWallets,
  SecretSlotKey,
  WalletManagement,
  buildPrivateKeyWalletRequest,
  decodePrivateKeyPlaintext,
  decryptPrivateKeyWallet,
  decryptSecret,
  derivePassphraseKey,
  descriptorChecksum,
  deriveSlotKey,
  encodePrivateKeyPlaintext,
  newPassphraseKdf,
} from '../index';
import { BITCOIN_BIP32_VERSIONS } from '../derivation/bitcoin-keys';
import { bytesToHex, concatBytes, utf8ToBytes } from '../util/bytes';
import { FakeWalletServer } from './helpers/fake-wallet-server';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const KEY = new Uint8Array(32).fill(0x22);
const WIF = createBase58check(sha256).encode(concatBytes(new Uint8Array([0xef]), KEY, new Uint8Array([1])));
const TPUB = HDKey.fromMasterSeed(new Uint8Array(32).fill(1), BITCOIN_BIP32_VERSIONS.testnet4).derive("m/84'/1'/0'");
const MAINNET_XPUB = HDKey.fromMasterSeed(new Uint8Array(32).fill(1), BITCOIN_BIP32_VERSIONS.mainnet).derive(
  "m/84'/0'/0'",
).publicExtendedKey;
/** The SLIP-132 vpub of a tpub: the same key bytes under version 0x045f1cf6. */
function vpubOf(tpub: string): string {
  const base58check = createBase58check(sha256);
  const payload = Uint8Array.from(base58check.decode(tpub));
  payload.set([0x04, 0x5f, 0x1c, 0xf6], 0);
  return base58check.encode(payload);
}
const SEED_WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

const passkey = (fill = 3, credentialId = 'Y3JlZA') =>
  deriveSlotKey({ prfOutput: new Uint8Array(32).fill(fill), walletAccountId: ACCOUNT, credentialId });

const passwordKey = () =>
  derivePassphraseKey({
    password: 'a long password',
    kdf: newPassphraseKdf(),
    walletAccountId: ACCOUNT,
    argon2id: async () => new Uint8Array(32).fill(4),
  });

async function setup(slotKey?: SecretSlotKey | null, network: BitcoinNetwork = 'testnet4') {
  const server = new FakeWalletServer();
  const key = slotKey === null ? undefined : (slotKey ?? (await passkey()));
  const management = new WalletManagement(
    {
      api: server.api,
      blockchain: network === 'regtest' ? 'BitcoinRegtest' : 'BitcoinTestnet4',
      bitcoinNetwork: network,
      env: 'loc',
      now: () => new Date('2026-12-08T00:00:00.000Z'),
    },
    { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: key },
  );
  return { server, management, key };
}

function lastBody(server: FakeWalletServer): Record<string, unknown> {
  return JSON.parse(server.requests[server.requests.length - 1].body as string);
}

describe('private key plaintext', () => {
  it('round-trips and checks the name', () => {
    const plaintext = { t: 'private-key' as const, v: 1 as const, wif: WIF, name: ' Paper ', createdAt: 'now' };
    expect(decodePrivateKeyPlaintext(encodePrivateKeyPlaintext(plaintext))).toEqual({ ...plaintext, name: 'Paper' });
  });

  it.each([
    ['no JSON', 'x'],
    ['null', 'null'],
    ['another type', JSON.stringify({ t: 'bip39', v: 1, wif: WIF, name: 'a', createdAt: 'now' })],
    ['another version', JSON.stringify({ t: 'private-key', v: 2, wif: WIF, name: 'a', createdAt: 'now' })],
    ['no key', JSON.stringify({ t: 'private-key', v: 1, name: 'a', createdAt: 'now' })],
    ['no time', JSON.stringify({ t: 'private-key', v: 1, wif: WIF, name: 'a' })],
  ])('refuses %s', (_name, text) => {
    expect(() => decodePrivateKeyPlaintext(utf8ToBytes(text))).toThrow(
      expect.objectContaining({ code: 'invalid-private-key-wallet' }),
    );
  });
});

describe('buildPrivateKeyWalletRequest', () => {
  it('encrypts the key with purpose private-key and sends only its public key', async () => {
    const slotKey = await passkey();
    const request = await buildPrivateKeyWalletRequest({
      wif: ` ${WIF} `,
      name: 'Paper key',
      blockchain: 'BitcoinTestnet4',
      bitcoinNetwork: 'testnet4',
      walletAccountId: ACCOUNT,
      slotKeys: [slotKey],
    });
    expect(Object.keys(request).sort()).toEqual(['blockchain', 'id', 'payload', 'publicKey', 'slots']);
    expect(request.publicKey).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(request.slots).toEqual([expect.objectContaining({ kind: 'passkey-prf', credentialId: 'Y3JlZA' })]);
    expect(JSON.stringify(request)).not.toContain(WIF);
    expect(JSON.stringify(request)).not.toContain(bytesToHex(KEY));
    const opened = await decryptPrivateKeyWallet({
      walletAccountId: ACCOUNT,
      id: request.id,
      secret: request as never,
      slotKey,
    });
    expect(opened).toMatchObject({ t: 'private-key', v: 1, wif: WIF, name: 'Paper key' });
    // Bound to its id: the same ciphertext does not open under another wallet id.
    await expect(
      decryptPrivateKeyWallet({ walletAccountId: ACCOUNT, id: 'another-id', secret: request as never, slotKey }),
    ).rejects.toMatchObject({ reason: 'slot-auth-failed' });
    // Bound to its purpose: it does not open as an imported seed of the same id.
    await expect(
      decryptSecret({
        context: { purpose: 'imported-seed', walletAccountId: ACCOUNT, secretId: request.id },
        payload: request.payload,
        slots: request.slots as never,
        slotKey,
      }),
    ).rejects.toMatchObject({ reason: 'slot-auth-failed' });
  });

  it('hands out and stores nothing when the session is wiped meanwhile', async () => {
    const { server, management } = await setup();
    await management.addPrivateKey({ wif: WIF, name: 'Paper key' });
    const id = server.wallets[0].id as string;

    const reveal = management.revealPrivateKey(id);
    management.wipe();
    await expect(reveal).rejects.toMatchObject({ code: 'wallet-locked' });

    const again = await setup();
    const listing = again.management.list();
    again.management.wipe();
    await expect(listing).rejects.toMatchObject({ code: 'wallet-locked' });

    const third = await setup();
    const sent = third.server.requests.length;
    const adding = third.management.addPrivateKey({ wif: WIF, name: 'Paper key' });
    third.management.wipe();
    await expect(adding).rejects.toMatchObject({ code: 'wallet-locked' });
    expect(third.server.requests).toHaveLength(sent);
    expect(third.server.wallets).toEqual([]);
  });

  it('takes the id and the time it is given', async () => {
    const request = await buildPrivateKeyWalletRequest({
      wif: WIF,
      name: 'Paper key',
      blockchain: 'BitcoinTestnet4',
      bitcoinNetwork: 'testnet4',
      walletAccountId: ACCOUNT,
      slotKeys: [await passkey()],
      random: { bytes: (length) => new Uint8Array(length).fill(1), uuid: () => '00000000-0000-4000-8000-0000000000c1' },
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(request.id).toBe('00000000-0000-4000-8000-0000000000c1');
    const opened = await decryptPrivateKeyWallet({
      walletAccountId: ACCOUNT,
      id: request.id,
      secret: request as never,
      slotKey: await passkey(),
    });
    expect(opened.createdAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('takes a password key like a passkey key; wallet-api decides whether it stores it', async () => {
    const password = await passwordKey();
    const base = {
      wif: WIF,
      name: 'Paper key',
      blockchain: 'BitcoinTestnet4' as const,
      bitcoinNetwork: 'testnet4' as const,
      walletAccountId: ACCOUNT,
    };
    const request = await buildPrivateKeyWalletRequest({ ...base, slotKeys: [password] });
    expect(request.slots).toEqual([expect.objectContaining({ kind: 'passphrase' })]);
    await expect(
      decryptPrivateKeyWallet({
        walletAccountId: ACCOUNT,
        id: request.id,
        secret: request as never,
        slotKey: password,
      }),
    ).resolves.toMatchObject({ wif: WIF, name: 'Paper key' });
    const both = await buildPrivateKeyWalletRequest({ ...base, slotKeys: [await passkey(), password] });
    expect(both.slots.map((slot) => slot.kind)).toEqual(['passkey-prf', 'passphrase']);

    // A password account adds it through WalletManagement; while wallet-api's `passwordWallet` is off it answers 400.
    const { server, management } = await setup(password);
    await expect(management.addPrivateKey({ wif: WIF, name: 'Paper key' })).resolves.toMatchObject({
      kind: 'private-key',
    });
    await expect(management.revealPrivateKey(server.wallets[0].id as string)).resolves.toEqual({
      wif: WIF,
      name: 'Paper key',
    });
    server.passwordWallet = false;
    await expect(management.addPrivateKey({ wif: WIF, name: 'Paper key' })).rejects.toMatchObject({
      code: 'SlotKindNotSupported',
    });
  });

  it('refuses a key of another network and an empty name before encrypting', async () => {
    const base = { blockchain: 'Bitcoin' as const, walletAccountId: ACCOUNT, slotKeys: [await passkey()] };
    await expect(
      buildPrivateKeyWalletRequest({ ...base, wif: WIF, name: 'a', bitcoinNetwork: 'mainnet' }),
    ).rejects.toMatchObject({ code: 'private-key-wrong-network' });
    await expect(
      buildPrivateKeyWalletRequest({ ...base, wif: 5 as unknown as string, name: 'a', bitcoinNetwork: 'testnet4' }),
    ).rejects.toMatchObject({ code: 'invalid-private-key' });
    await expect(
      buildPrivateKeyWalletRequest({ ...base, wif: WIF, name: ' ', bitcoinNetwork: 'testnet4' }),
    ).rejects.toMatchObject({ code: 'invalid-import-name' });
  });
});

describe('WalletManagement', () => {
  it('adds, lists, reveals and removes a private-key wallet', async () => {
    const { server, management } = await setup();
    const created = await management.addPrivateKey({ wif: WIF, name: 'Paper key' });
    expect(created).toMatchObject({ kind: 'private-key' });
    const body = lastBody(server);
    expect(body).toMatchObject({ blockchain: 'BitcoinTestnet4', publicKey: expect.stringMatching(/^0[23]/) });
    expect(server.requests[0].headers.Authorization).toBe('Bearer wallet-token');

    server.wallets.unshift({ id: 'passkey', kind: 'passkey', secret: null });
    expect(await management.list()).toEqual([
      { wallet: expect.objectContaining({ id: 'passkey' }), name: null, readable: true },
      { wallet: expect.objectContaining({ kind: 'private-key' }), name: 'Paper key', readable: true },
    ]);
    await expect(management.revealPrivateKey(created.id)).resolves.toEqual({ wif: WIF, name: 'Paper key' });
    await expect(management.revealPrivateKey('passkey')).rejects.toMatchObject({ code: 'wallet-not-found' });

    jest.spyOn(server.api, 'deleteWallet').mockResolvedValueOnce(undefined);
    await expect(management.remove(created.id)).resolves.toBeUndefined();
    expect(server.api.deleteWallet).toHaveBeenCalledWith(created.id, 'wallet-token');
  });

  it('lists the names of imported seeds and marks what this key cannot open', async () => {
    const { server, management, key } = await setup();
    const imports = new ImportedWallets(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: key },
    );
    await imports.add({
      mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      name: 'Old wallet',
    });
    const seed = server.importedSeeds[0];
    server.wallets.push({ id: seed.id, kind: 'seed', secret: { payload: seed.payload, slots: seed.slots } });
    await management.addPrivateKey({ wif: WIF, name: 'Paper key' });

    expect((await management.list()).map(({ name, readable }) => ({ name, readable }))).toEqual([
      { name: 'Old wallet', readable: true },
      { name: 'Paper key', readable: true },
    ]);
    const foreign = new WalletManagement(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: await passkey(9, 'b3RoZXI') },
    );
    expect((await foreign.list()).map(({ name, readable }) => ({ name, readable }))).toEqual([
      { name: null, readable: false },
      { name: null, readable: false },
    ]);
  });

  it('passes on a failure that is not about the ciphertext', async () => {
    const { server, management } = await setup();
    const secret = {};
    Object.defineProperty(secret, 'payload', {
      get() {
        throw new TypeError('broken answer');
      },
    });
    server.wallets.push({ id: 'k', kind: 'private-key', secret });
    await expect(management.list()).rejects.toThrow('broken answer');
  });

  it('adds watch-only wallets and refuses a secret pasted as an address on the device', async () => {
    const { server, management } = await setup();
    await management.addAddresses([' tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx ']);
    expect(lastBody(server)).toEqual({
      blockchain: 'BitcoinTestnet4',
      addresses: ['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'],
    });
    await management.addExtendedKey(TPUB.publicExtendedKey);
    expect(lastBody(server)).toEqual({ blockchain: 'BitcoinTestnet4', extendedKey: TPUB.publicExtendedKey });
    await management.addExtendedKey(TPUB.publicExtendedKey, 'wpkh');
    expect(lastBody(server)).toEqual({
      blockchain: 'BitcoinTestnet4',
      extendedKey: TPUB.publicExtendedKey,
      scriptType: 'wpkh',
    });

    const sent = server.requests.length;
    await expect(management.addAddresses([WIF])).rejects.toMatchObject({ code: 'plaintext-secret-refused' });
    const words = 'legal winner thank year wave sausage worth useful legal winner thank yellow'.split(' ');
    await expect(management.addAddresses(words)).rejects.toMatchObject({ code: 'plaintext-secret-refused' });
    await expect(management.addAddresses([])).rejects.toMatchObject({ code: 'invalid-address' });
    await expect(management.addAddresses('x' as unknown as string[])).rejects.toMatchObject({
      code: 'invalid-address',
    });
    await expect(management.addAddresses(new Array(51).fill('tb1q'))).rejects.toMatchObject({
      code: 'invalid-address',
    });
    await expect(management.addExtendedKey(TPUB.privateExtendedKey)).rejects.toMatchObject({
      code: 'extended-private-key',
    });
    expect(server.requests).toHaveLength(sent);
  });

  it('names watch-only wallets on wallet-api and lists their names', async () => {
    const { server, management } = await setup();
    const cold = await management.addAddresses(['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'], { name: ' Cold ' });
    expect(lastBody(server)).toEqual({
      blockchain: 'BitcoinTestnet4',
      addresses: ['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'],
      name: ' Cold ',
    });
    expect(cold.name).toBe('Cold');
    await management.addExtendedKey(TPUB.publicExtendedKey, undefined, { name: null });
    expect(lastBody(server)).toEqual({
      blockchain: 'BitcoinTestnet4',
      extendedKey: TPUB.publicExtendedKey,
      name: null,
    });
    await management.addExtendedKey(TPUB.publicExtendedKey, 'wpkh', {});
    expect(lastBody(server)).toEqual({
      blockchain: 'BitcoinTestnet4',
      extendedKey: TPUB.publicExtendedKey,
      scriptType: 'wpkh',
    });
    const descriptor = `wpkh(${TPUB.publicExtendedKey}/<0;1>/*)`;
    const hardware = await management.addDescriptor(descriptor, { name: ' Hardware ' });
    expect(lastBody(server)).toEqual({ blockchain: 'BitcoinTestnet4', descriptor, name: ' Hardware ' });
    expect(hardware.name).toBe('Hardware');
    await management.addDescriptor(descriptor, { name: null });
    expect(lastBody(server)).toEqual({ blockchain: 'BitcoinTestnet4', descriptor, name: null });
    await management.addDescriptor(descriptor, {});
    expect(lastBody(server)).toEqual({ blockchain: 'BitcoinTestnet4', descriptor });
    server.wallets.unshift({ id: 'passkey', kind: 'passkey', secret: null });

    expect((await management.list()).map(({ name }) => name)).toEqual([
      null,
      'Cold',
      null,
      null,
      'Hardware',
      null,
      null,
    ]);
    const renamed = await management.rename(cold.id, 'Savings');
    expect(server.requests[server.requests.length - 1]).toMatchObject({
      url: `https://api.example/v1/wallet/wallets/${cold.id}/name`,
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer wallet-token' }),
    });
    expect(lastBody(server)).toEqual({ name: 'Savings' });
    expect(renamed.name).toBe('Savings');
    await management.rename(cold.id, null);
    expect(lastBody(server)).toEqual({ name: null });
    expect((await management.list()).map(({ name }) => name)).toEqual([null, null, null, null, 'Hardware', null, null]);
  });

  // Wallet names need no key, only the wallet session token: a password session names its wallets like a PRF session,
  // with its password key and also while it holds no key (after `unlockOnDevice`).
  it.each([
    ['a password key', () => passwordKey()],
    ['no key', async () => null],
  ])('names and renames wallets in a password session with %s', async (_label, slotKey) => {
    const { server, management } = await setup(await slotKey());
    const cold = await management.addAddresses(['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'], { name: 'Cold' });
    expect(cold.name).toBe('Cold');
    const renamed = await management.rename(cold.id, 'Savings');
    expect(server.requests[server.requests.length - 1]).toMatchObject({
      url: `https://api.example/v1/wallet/wallets/${cold.id}/name`,
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer wallet-token' }),
    });
    expect(lastBody(server)).toEqual({ name: 'Savings' });
    expect(renamed.name).toBe('Savings');
    const descriptor = `wpkh(${TPUB.publicExtendedKey}/<0;1>/*)`;
    const hardware = await management.addDescriptor(descriptor, { name: 'Hardware' });
    expect(lastBody(server)).toEqual({ blockchain: 'BitcoinTestnet4', descriptor, name: 'Hardware' });
    expect(hardware.name).toBe('Hardware');
    expect((await management.list()).map(({ name }) => name)).toEqual(['Savings', 'Hardware']);
  });

  it('tells a refused name and a wallet that keeps its name on the device apart', async () => {
    const { server, management } = await setup();
    const cold = await management.addAddresses(['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx']);
    await expect(management.rename(cold.id, ' ')).rejects.toMatchObject({
      code: 'invalid-wallet-name',
      cause: expect.objectContaining({ code: 'WalletNameInvalid' }),
    });
    await management.addPrivateKey({ wif: WIF, name: 'Paper key' });
    const paper = server.wallets[1].id as string;
    await expect(management.rename(paper, 'Other')).rejects.toMatchObject({
      code: 'wallet-name-not-supported',
      cause: expect.objectContaining({ code: 'WalletNameNotSupported' }),
    });
    await expect(management.rename('missing', 'Other')).rejects.toMatchObject({ code: 'WalletNotFound' });
  });

  it('needs the key of the session for secrets and drops it on wipe', async () => {
    const { server, management } = await setup();
    await management.addPrivateKey({ wif: WIF, name: 'Paper key' });
    management.wipe();
    await expect(management.addPrivateKey({ wif: WIF, name: 'Again' })).rejects.toMatchObject({
      code: 'wallet-locked',
    });
    await expect(management.revealPrivateKey(server.wallets[0].id as string)).rejects.toMatchObject({
      code: 'wallet-locked',
    });
    expect(await management.list()).toEqual([{ wallet: expect.any(Object), name: null, readable: false }]);
    const locked = await setup(null);
    await expect(locked.management.addPrivateKey({ wif: WIF, name: 'a' })).rejects.toMatchObject({
      code: 'wallet-locked',
    });
  });

  it('adds a descriptor wallet after checking it, and refuses one with a private key', async () => {
    const { server, management } = await setup();
    const descriptor = `wpkh([d34db33f/84h/1h/0h]${TPUB.publicExtendedKey}/<0;1>/*)`;
    await expect(management.addDescriptor(` ${descriptor} `)).resolves.toMatchObject({ kind: 'xpub' });
    expect(lastBody(server)).toEqual({ blockchain: 'BitcoinTestnet4', descriptor });
    expect(server.requests[server.requests.length - 1].url).toMatch(/\/v1\/wallet\/wallets\/descriptor$/);

    // A SLIP-132 vpub goes out as the tpub of the same key, with the checksum of what is sent.
    const vpub = vpubOf(TPUB.publicExtendedKey);
    const sentForm = `wpkh(${TPUB.publicExtendedKey}/<0;1>/*)`;
    await management.addDescriptor(`wpkh(${vpub}/<0;1>/*)#${descriptorChecksum(`wpkh(${vpub}/<0;1>/*)`)}`);
    expect(lastBody(server)).toEqual({
      blockchain: 'BitcoinTestnet4',
      descriptor: `${sentForm}#${descriptorChecksum(sentForm)}`,
    });

    const sent = server.requests.length;
    for (const [input, code] of [
      [`wpkh(${TPUB.privateExtendedKey}/<0;1>/*)`, 'plaintext-secret-refused'],
      [`${descriptor}#aaaaaaaa`, 'descriptor-checksum'],
      [`wsh(multi(1,${TPUB.publicExtendedKey}/0/*))`, 'descriptor-not-supported'],
      [`wpkh(${MAINNET_XPUB}/<0;1>/*)`, 'extended-key-wrong-network'],
      ['wpkh(tpub1234/0/*)', 'invalid-descriptor'],
      ['wallet(x)', 'invalid-descriptor'],
      [5 as unknown as string, 'invalid-descriptor'],
    ]) {
      await expect(management.addDescriptor(input)).rejects.toMatchObject({ code });
    }
    expect(server.requests).toHaveLength(sent);
  });

  it('asks wallet-api for the script types of a bare account key', async () => {
    const { server, management } = await setup();
    const answer = {
      candidates: [
        {
          scriptType: 'wpkh',
          descriptor: 'wpkh(tpub/<0;1>/*)#x',
          state: 'used',
          txCount: 1,
          balance: { confirmed: 1, unconfirmed: 0, total: 1 },
        },
      ],
      complete: true,
    };
    server.candidates = answer;
    await expect(management.xpubCandidates(` ${TPUB.publicExtendedKey} `)).resolves.toEqual(answer);
    expect(lastBody(server)).toEqual({ blockchain: 'BitcoinTestnet4', extendedKey: TPUB.publicExtendedKey });
    expect(server.requests[server.requests.length - 1].url).toMatch(/\/v1\/wallet\/wallets\/xpub\/candidates$/);
    const sent = server.requests.length;
    await expect(management.xpubCandidates(TPUB.privateExtendedKey)).rejects.toMatchObject({
      code: 'extended-private-key',
    });
    expect(server.requests).toHaveLength(sent);
  });

  it.each([
    ['a passkey (PRF) key', () => passkey()],
    ['a password key', () => passwordKey()],
  ])('adds recovery words encrypted under %s', async (_name, key) => {
    const slotKey = await key();
    const { server, management } = await setup(slotKey);
    await expect(
      management.addSeed({ mnemonic: SEED_WORDS, passphrase: 'extra', name: 'Old wallet' }),
    ).resolves.toMatchObject({ readable: true, name: 'Old wallet', wordCount: 12, hasPassphrase: true });
    expect(server.importedSeeds).toHaveLength(1);
    expect(server.importedSeeds[0].slots).toEqual([expect.objectContaining({ kind: slotKey.kind })]);
    expect(server.requests.some((request) => (request.body ?? '').includes('legal winner'))).toBe(false);
    const imports = new ImportedWallets(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey },
    );
    await expect(imports.revealWords(server.importedSeeds[0].id as string)).resolves.toEqual({
      words: SEED_WORDS.split(' '),
      passphrase: 'extra',
    });
  });

  it('adds recovery words on regtest with the environment it is given', async () => {
    const { server, management } = await setup(undefined, 'regtest');
    await management.addSeed({ mnemonic: SEED_WORDS, name: 'Regtest' });
    expect(server.importedSeeds).toHaveLength(1);
  });

  it('refuses recovery words while locked and drops an add that a lock overtook', async () => {
    const locked = await setup(null);
    await expect(locked.management.addSeed({ mnemonic: SEED_WORDS, name: 'a' })).rejects.toMatchObject({
      code: 'wallet-locked',
    });
    const { server, management } = await setup();
    const adding = management.addSeed({ mnemonic: SEED_WORDS, name: 'a' });
    management.wipe();
    await expect(adding).rejects.toMatchObject({ code: 'wallet-locked' });
    expect(server.importedSeeds).toEqual([]);
    const again = await setup();
    await expect(
      again.management.addSeed({ mnemonic: SEED_WORDS.replace('yellow', 'winner'), name: 'a' }),
    ).rejects.toMatchObject({ code: 'mnemonic-checksum' });
  });

  it('tells a pending payment apart when a wallet cannot be removed', async () => {
    const { server, management } = await setup();
    const pending = Object.assign(new Error('pending'), { code: 'WalletPaymentPending' });
    jest.spyOn(server.api, 'deleteWallet').mockRejectedValueOnce(pending);
    await expect(management.remove('k')).rejects.toMatchObject({ code: 'wallet-payment-pending', cause: pending });
    await expect(management.remove('k')).rejects.toMatchObject({ statusCode: 404 });
  });
});
