import { sha256 } from '@noble/hashes/sha2';
import { HDKey } from '@scure/bip32';
import { createBase58check } from '@scure/base';
import {
  ImportedWallets,
  SlotKey,
  WalletManagement,
  buildPrivateKeyWalletRequest,
  decodePrivateKeyPlaintext,
  decryptPrivateKeyWallet,
  decryptSecret,
  derivePassphraseKey,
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

const passkey = (fill = 3, credentialId = 'Y3JlZA') =>
  deriveSlotKey({ prfOutput: new Uint8Array(32).fill(fill), walletAccountId: ACCOUNT, credentialId });

async function setup(slotKey?: SlotKey | null) {
  const server = new FakeWalletServer();
  const key = slotKey === null ? undefined : (slotKey ?? (await passkey()));
  const management = new WalletManagement(
    {
      api: server.api,
      blockchain: 'BitcoinTestnet4',
      bitcoinNetwork: 'testnet4',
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

  it('refuses a password key, which wallet-api does not take on private keys, before anything is sent', async () => {
    const password = await derivePassphraseKey({
      password: 'a long password',
      kdf: newPassphraseKdf(),
      walletAccountId: ACCOUNT,
      argon2id: async () => new Uint8Array(32).fill(4),
    });
    const base = {
      wif: WIF,
      name: 'Paper key',
      blockchain: 'BitcoinTestnet4' as const,
      bitcoinNetwork: 'testnet4' as const,
      walletAccountId: ACCOUNT,
    };
    await expect(buildPrivateKeyWalletRequest({ ...base, slotKeys: [password] })).rejects.toMatchObject({
      code: 'private-key-needs-passkey',
    });
    await expect(
      buildPrivateKeyWalletRequest({ ...base, slotKeys: [await passkey(), password] }),
    ).rejects.toMatchObject({
      code: 'private-key-needs-passkey',
    });
    // The stand-in answers such a request as wallet-api#93 does.
    const server = new FakeWalletServer();
    const request = await buildPrivateKeyWalletRequest({ ...base, slotKeys: [await passkey()] });
    const slot = { ...request.slots[0], kind: 'passphrase' } as never;
    await expect(server.api.createPrivateKeyWallet({ ...request, slots: [slot] }, 't')).rejects.toMatchObject({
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
    server.wallets.unshift({ id: 'passkey', kind: 'passkey', secret: null });

    expect((await management.list()).map(({ name }) => name)).toEqual([null, 'Cold', null, null]);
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
    expect((await management.list()).map(({ name }) => name)).toEqual([null, null, null, null]);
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

  it('tells a pending payment apart when a wallet cannot be removed', async () => {
    const { server, management } = await setup();
    const pending = Object.assign(new Error('pending'), { code: 'WalletPaymentPending' });
    jest.spyOn(server.api, 'deleteWallet').mockRejectedValueOnce(pending);
    await expect(management.remove('k')).rejects.toMatchObject({ code: 'wallet-payment-pending', cause: pending });
    await expect(management.remove('k')).rejects.toMatchObject({ statusCode: 404 });
  });
});
