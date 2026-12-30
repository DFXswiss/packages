// The networks table of `GET /wallet/config` in the sign-in, through the package root (CONTRIBUTING, "Adding or
// changing an API call"): a missing export fails these tests.
import {
  WALLET_NETWORK_IDS,
  WalletApi as CoreWalletApi,
  type DfxHttpClient,
  type WalletAddress,
  type WalletApi,
  type WalletConfig,
  type WalletFamilies,
  type WalletNetworkId,
} from '@dfx.swiss/core';
import fixture from './fixtures/derivation-v1.json';
import {
  CredentialCache,
  KeyRing,
  PasskeyCeremonies,
  WalletApiAuth,
  WaystoneLiveWallet,
  type BitcoinNetwork,
  type WalletEnv,
} from '../index';
import type { CeremonyCredentials, CeremonyWindow } from '../passkey/ceremonies';
import { isWaystoneOffered } from '../waystone/availability';
import { identityChallenges } from './spark/fake-signers';

const RP_ID = 'stg-app.dfx.swiss';
const PRF = hexToBytes(fixture.vectors[0].prfOutput);
const CREDENTIAL_ID = new Uint8Array([9, 9, 9]);
const USER_HANDLE = 'MDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAw';

const ALL: WalletFamilies = { bitcoin: true, spark: true, evm: true };
const SEED = fixture.vectors[0].mnemonic;
const OTHER_SEED = fixture.vectors[1].mnemonic;

function ring(network: BitcoinNetwork, mnemonic = SEED, env: WalletEnv = 'loc'): KeyRing {
  return KeyRing.fromMnemonic(mnemonic, { bitcoinNetwork: network, env });
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Every network off except `on`. */
function only(...on: WalletNetworkId[]): Record<WalletNetworkId, boolean> {
  return Object.fromEntries(WALLET_NETWORK_IDS.map((id) => [id, on.includes(id)])) as Record<WalletNetworkId, boolean>;
}

class FakeCredentials implements CeremonyCredentials {
  nextCreate: PublicKeyCredential | null = credential();
  nextGet: PublicKeyCredential | null = credential();

  async create(): Promise<PublicKeyCredential | null> {
    return this.nextCreate;
  }

  async get(): Promise<PublicKeyCredential | null> {
    return this.nextGet;
  }
}

function credential(prf: Uint8Array | null = PRF.slice()): PublicKeyCredential {
  return {
    id: 'test-credential',
    rawId: CREDENTIAL_ID.slice().buffer,
    type: 'public-key',
    authenticatorAttachment: 'platform',
    response: {
      clientDataJSON: new Uint8Array([1]).buffer,
      attestationObject: new Uint8Array([2]).buffer,
      authenticatorData: new Uint8Array(37).buffer,
      signature: new Uint8Array([3]).buffer,
      userHandle: new Uint8Array(32).fill(1).buffer,
      getTransports: () => ['internal'],
    },
    getClientExtensionResults: () => (prf ? { prf: { results: { first: prf } } } : {}),
  } as unknown as PublicKeyCredential;
}

function fakeWindow(): CeremonyWindow {
  return {
    location: { hostname: RP_ID },
    navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: true } },
    PublicKeyCredential: { signalUnknownCredential: jest.fn() },
  } as CeremonyWindow;
}

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/** wallet-api's answers; `config` is the whole `GET /wallet/config` answer. */
function fakeApi(config: unknown, stored: WalletAddress[] = []) {
  return {
    config: jest.fn(async () => config),
    registerBegin: jest.fn(async () => ({
      rp: { name: 'DFX', id: RP_ID },
      user: { id: USER_HANDLE, name: USER_HANDLE, displayName: USER_HANDLE },
      challenge: 'A'.repeat(64),
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
      rpId: RP_ID,
      challengeId: '11111111-1111-4111-8111-111111111111',
      userHandle: USER_HANDLE,
    })),
    registerFinish: jest.fn(async () => ({ token: 'register-token', accountId: 'account-1' })),
    authenticateBegin: jest.fn(async () => ({
      challenge: 'B'.repeat(64),
      rpId: RP_ID,
      challengeId: '22222222-2222-4222-8222-222222222222',
    })),
    authenticateFinish: jest.fn(async () => ({ token: 'login-token', accountId: 'account-1' })),
    walletSeed: jest.fn(async () => ({ seedProtection: 'prf', walletSeed: null })),
    addresses: jest.fn(async () => stored.slice()),
    sparkIdentityChallenge: identityChallenges('account-1'),
    upsertAddress: jest.fn(async ({ chain, address }: WalletAddress) => {
      stored.push({ chain, address });
      return { chain, address };
    }),
  };
}

function setup(
  config: unknown,
  options: { env?: WalletEnv; bitcoinNetwork?: BitcoinNetwork; stored?: WalletAddress[] } = {},
) {
  const api = fakeApi(config, options.stored);
  const credentials = new FakeCredentials();
  const cache = new CredentialCache(new MemoryStorage(), 'dfx.wallet.credentials.v1', RP_ID);
  const flow = new WalletApiAuth({
    api: api as unknown as WalletApi,
    ceremonies: new PasskeyCeremonies('stg', credentials, fakeWindow()),
    env: options.env ?? 'loc',
    cache,
    ...(options.bitcoinNetwork ? { bitcoinNetwork: options.bitcoinNetwork } : {}),
  });
  return { api, credentials, cache, flow };
}

/** The chains written with `PUT wallet/addresses`, in order. */
function written(api: ReturnType<typeof fakeApi>): string[] {
  return api.upsertAddress.mock.calls.map(([request]) => request.chain);
}

afterEach(() => jest.restoreAllMocks());

describe('WalletApiAuth and the networks of the wallet config', () => {
  describe('an older wallet-api without the table', () => {
    it('registers every enabled family as before and reports no networks', async () => {
      const { api, flow } = setup({ families: ALL, features: {} });
      const result = await flow.login();
      expect(result.state).toBe('unlocked');
      expect(written(api)).toEqual(['bitcoin', 'ethereum', 'spark']);
      expect(result).not.toHaveProperty('networks');
      expect(await flow.networks()).toBeUndefined();
      expect(api.config).toHaveBeenCalledTimes(1);
    });

    it('registers on register() alike', async () => {
      const { api, flow } = setup({ families: ALL });
      const result = await flow.register();
      expect(result.state).toBe('unlocked');
      expect(written(api)).toEqual(['bitcoin', 'ethereum', 'spark']);
      expect(result).not.toHaveProperty('networks');
    });
  });

  describe('a wallet-api with the table', () => {
    it('registers every address while all networks are on, and reports the table', async () => {
      const { api, flow } = setup({ families: ALL, networks: only(...WALLET_NETWORK_IDS) });
      const result = await flow.login();
      expect(written(api)).toEqual(['bitcoin', 'ethereum', 'spark']);
      expect(result.networks).toEqual(only(...WALLET_NETWORK_IDS));
      expect(result.families).toEqual(ALL);
    });

    it('opens the wallet with only Waystone on and writes no address', async () => {
      const { api, cache, credentials, flow } = setup({
        families: ALL,
        features: { waystoneRegtest: true },
        networks: only('Waystone'),
      });
      const result = await flow.login();
      expect(result.state).toBe('unlocked');
      expect(result.addresses).toEqual([]);
      expect(result.networks).toEqual(only('Waystone'));
      expect(api.upsertAddress).not.toHaveBeenCalled();
      expect(api.sparkIdentityChallenge).not.toHaveBeenCalled();
      // The local seed check still works, so the wallet unlocks again on this device.
      expect(cache.list()[0].seedCheckAddress).toBe(ring('regtest').bitcoinAddress(0, 0).address);
      credentials.nextGet = credential();
      expect((await flow.unlock()).state).toBe('unlocked');
    });

    it('registers a new wallet with only Waystone on without an address', async () => {
      const { api, flow } = setup({ families: ALL, networks: only('Waystone') });
      const result = await flow.register();
      expect(result.state).toBe('unlocked');
      expect(result.networks).toEqual(only('Waystone'));
      expect(api.upsertAddress).not.toHaveBeenCalled();
    });

    it('keeps the networks on a locked registration of a password account', async () => {
      const { credentials, flow } = setup({ families: ALL, networks: only('Ethereum') });
      credentials.nextCreate = credential(null);
      credentials.nextGet = credential(null);
      const result = await flow.register({ allowPassword: true });
      expect(result.state).toBe('locked');
      expect(result.networks).toEqual(only('Ethereum'));
    });

    it('keeps the networks on a locked login without PRF', async () => {
      const { api, credentials, flow } = setup({ families: ALL, networks: only('Spark') });
      credentials.nextGet = credential(null);
      const result = await flow.login();
      expect(result.state).toBe('locked');
      expect(result.networks).toEqual(only('Spark'));
      expect(api.upsertAddress).not.toHaveBeenCalled();
    });

    it.each<[WalletNetworkId, string[]]>([
      ['Bitcoin', []],
      ['BitcoinMutinynet', []],
      ['BitcoinTestnet4', []],
      ['BitcoinRegtest', ['bitcoin']],
      ['Spark', ['spark']],
      ['Lightning', ['spark']],
      ['Ethereum', ['ethereum']],
      ['Base', ['ethereum']],
      ['Arbitrum', ['ethereum']],
      ['Optimism', ['ethereum']],
      ['Polygon', ['ethereum']],
      ['BinanceSmartChain', ['ethereum']],
      ['Waystone', []],
    ])('with only %s on a regtest ring, registers %j', async (network, chains) => {
      const { api, flow } = setup({ families: ALL, networks: only(network) });
      const result = await flow.login();
      expect(result.state).toBe('unlocked');
      expect(written(api)).toEqual(chains);
    });

    it.each<[WalletNetworkId, string[]]>([
      ['Bitcoin', ['bitcoin']],
      ['BitcoinRegtest', []],
      ['BitcoinMutinynet', []],
    ])('with only %s on a mainnet ring (DEV), registers %j', async (network, chains) => {
      const { api, flow } = setup({ families: ALL, networks: only(network) }, { env: 'dev' });
      await flow.login();
      expect(written(api)).toEqual(chains);
    });

    it('registers the Mutinynet address of a testnet mode ring only while BitcoinMutinynet is on', async () => {
      const off = setup(
        { families: ALL, networks: only('Bitcoin', 'BitcoinTestnet4') },
        { bitcoinNetwork: 'mutinynet' },
      );
      await off.flow.login();
      expect(written(off.api)).toEqual([]);

      const on = setup({ families: ALL, networks: only('BitcoinMutinynet') }, { bitcoinNetwork: 'mutinynet' });
      await on.flow.login();
      expect(on.api.upsertAddress).toHaveBeenCalledWith(
        { chain: 'bitcoin', address: ring('mutinynet').bitcoinAddress(0, 0).address },
        'login-token',
      );
    });

    it('takes the network of the ring syncAddresses gets (withBitcoinNetwork), never another one', async () => {
      const regtest = ring('regtest');
      const mutinynet = regtest.withBitcoinNetwork('mutinynet');

      const onlyMainnet = setup({ families: ALL, networks: only('Bitcoin', 'Waystone') });
      expect(await onlyMainnet.flow.syncAddresses('token', mutinynet, undefined, 'account-1')).toEqual([]);
      expect(onlyMainnet.api.upsertAddress).not.toHaveBeenCalled();

      const mutinynetOn = setup({ families: ALL, networks: only('BitcoinMutinynet') });
      const addresses = await mutinynetOn.flow.syncAddresses('token', mutinynet, undefined, 'account-1');
      expect(addresses).toEqual([{ chain: 'bitcoin', address: mutinynet.bitcoinAddress(0, 0).address }]);
    });

    it('lets families still narrow what a network turns on', async () => {
      const { api, flow } = setup({
        families: { bitcoin: false, spark: false, evm: true },
        networks: only(...WALLET_NETWORK_IDS),
      });
      await flow.login();
      expect(written(api)).toEqual(['ethereum']);

      const narrowed = setup({ families: ALL, networks: only(...WALLET_NETWORK_IDS) });
      const addresses = await narrowed.flow.syncAddresses(
        'token',
        ring('regtest'),
        { bitcoin: false, spark: true, evm: false },
        'account-1',
      );
      expect(addresses.map((address) => address.chain)).toEqual(['spark']);
    });

    it.each([
      ['null', null],
      ['an array', [true, true, true, true, true, true, true, true]],
      ['a string', 'all'],
      ['entries that are not exactly true', Object.fromEntries(WALLET_NETWORK_IDS.map((id) => [id, 'true']))],
      ['inherited entries', Object.create(only(...WALLET_NETWORK_IDS))],
    ])('writes no address for a malformed table (%s)', async (_name, networks) => {
      const { api, flow } = setup({ families: ALL, networks });
      const result = await flow.login();
      expect(result.state).toBe('unlocked');
      expect(api.upsertAddress).not.toHaveBeenCalled();
      expect(result.networks).toEqual(only());
    });

    it('still refuses a stored address of another seed with only Waystone on', async () => {
      const foreign = ring('regtest', OTHER_SEED).bitcoinAddress(0, 0).address;
      const { api, flow } = setup(
        { families: ALL, networks: only('Waystone') },
        { stored: [{ chain: 'bitcoin', address: foreign }] },
      );
      const result = await flow.login();
      expect(result.state).toBe('seed-mismatch');
      expect(api.upsertAddress).not.toHaveBeenCalled();
      await expect(flow.syncAddresses('token', ring('regtest'), undefined, 'account-1')).rejects.toMatchObject({
        code: 'seed-mismatch',
      });
    });

    it('keeps the addresses wallet-api holds of a network that is off', async () => {
      const own = ring('regtest').bitcoinAddress(0, 0).address;
      const { api, flow } = setup(
        { families: ALL, networks: only('Ethereum') },
        { stored: [{ chain: 'bitcoin', address: own }] },
      );
      const result = await flow.login();
      expect(result.state).toBe('unlocked');
      expect(written(api)).toEqual(['ethereum']);
      expect(result.addresses.map((address) => address.chain)).toEqual(['bitcoin', 'ethereum']);
    });
  });

  describe('loading the config', () => {
    it('loads families and networks with one request, and again on refresh', async () => {
      const { api, flow } = setup({ families: ALL, networks: only('Spark', 'Lightning') });
      expect(await flow.families()).toEqual(ALL);
      expect(await flow.networks()).toEqual(only('Spark', 'Lightning'));
      expect(api.config).toHaveBeenCalledTimes(1);
      expect(await flow.networks(true)).toEqual(only('Spark', 'Lightning'));
      expect(api.config).toHaveBeenCalledTimes(2);
    });

    it('retries a failed load on the next call', async () => {
      const { api, flow } = setup({ families: ALL, networks: only('Ethereum') });
      api.config.mockRejectedValueOnce(new Error('offline'));
      await expect(flow.networks()).rejects.toThrow('offline');
      expect(await flow.networks()).toEqual(only('Ethereum'));
    });

    it('reads the answer of the public client', async () => {
      const answer: WalletConfig = { families: ALL, networks: only('Waystone', 'Bitcoin') };
      const request = jest.fn(async () => answer);
      const api = new CoreWalletApi({ request } as unknown as DfxHttpClient);
      const flow = new WalletApiAuth({
        api,
        ceremonies: new PasskeyCeremonies('stg', new FakeCredentials(), fakeWindow()),
        env: 'dev',
      });
      expect(await flow.networks()).toEqual(only('Waystone', 'Bitcoin'));
      expect(request).toHaveBeenCalledWith({ url: 'wallet/config', method: 'GET', token: false });
    });
  });
});

describe('the Waystone wallets and the networks of the wallet config', () => {
  const features = { waystoneRegtest: true };

  it('run only while the switch is on and, with a table, Waystone is exactly true', () => {
    expect(isWaystoneOffered({ families: ALL, features })).toBe(true);
    expect(isWaystoneOffered({ families: ALL, features, networks: only('Waystone') })).toBe(true);
    expect(isWaystoneOffered({ families: ALL, features, networks: only('BitcoinRegtest') })).toBe(false);
    expect(isWaystoneOffered({ families: ALL, features, networks: {} })).toBe(false);
    expect(isWaystoneOffered({ families: ALL, features: {}, networks: only('Waystone') })).toBe(false);
    expect(isWaystoneOffered(undefined)).toBe(false);
  });

  it('builds the live wallet while Waystone is on', () => {
    const wallet = new WaystoneLiveWallet({
      api: {} as never,
      env: 'dev',
      regtestEnvs: ['dev'],
      config: { families: ALL, features, networks: only('Waystone') },
      keyType: 'secp521r1',
    });
    wallet.dispose();
  });
});
