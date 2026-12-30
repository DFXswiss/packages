// Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call"): a
// missing export fails these tests.
import {
  DfxHttpClient,
  enabledWalletNetworks,
  hasWalletNetworks,
  isWalletFeatureEnabled,
  isWalletNetworkEnabled,
  isWalletNetworkId,
  WALLET_NETWORK_IDS,
  WalletApi,
  walletNetworkAvailability,
  type WalletConfig,
  type WalletConfigNetworks,
  type WalletNetworkAvailability,
  type WalletNetworkId,
} from '../index';

const families = { bitcoin: true, spark: true, evm: true };

/** Every network off except `on`. */
function only(...on: WalletNetworkId[]): WalletConfigNetworks {
  const networks: WalletConfigNetworks = {};
  for (const id of WALLET_NETWORK_IDS) networks[id] = on.includes(id);
  return networks;
}

function config(networks: unknown): WalletConfig {
  return { families, networks } as WalletConfig;
}

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

describe('wallet network availability', () => {
  it('names exactly the networks of the wallet registry', () => {
    // A Record needs every id of the union and refuses any other key.
    const all: Record<WalletNetworkId, true> = {
      Bitcoin: true,
      BitcoinMutinynet: true,
      BitcoinTestnet4: true,
      BitcoinRegtest: true,
      Spark: true,
      Lightning: true,
      Ethereum: true,
      BinanceSmartChain: true,
      Polygon: true,
      Arbitrum: true,
      Optimism: true,
      Base: true,
      Waystone: true,
    };
    expect([...WALLET_NETWORK_IDS]).toEqual(Object.keys(all));
    expect(Object.isFrozen(WALLET_NETWORK_IDS)).toBe(true);
    for (const id of WALLET_NETWORK_IDS) expect(isWalletNetworkId(id)).toBe(true);
    for (const other of ['bitcoin', 'Regtest', 'polygon', 'Gnosis', '', undefined, null, 1, {}]) {
      expect(isWalletNetworkId(other)).toBe(false);
    }
  });

  it.each(WALLET_NETWORK_IDS.map((id) => [id]))('switches %s independently of every other network', (id) => {
    const on = config(only(id));
    const off = config({ ...only(...WALLET_NETWORK_IDS), [id]: false });
    for (const other of WALLET_NETWORK_IDS) {
      expect(isWalletNetworkEnabled(on, other)).toBe(other === id);
      expect(isWalletNetworkEnabled(off, other)).toBe(other !== id);
    }
    expect(enabledWalletNetworks(on)).toEqual([id]);
    expect(enabledWalletNetworks(off)).toEqual(WALLET_NETWORK_IDS.filter((other) => other !== id));
  });

  it('reads the answer of the new wallet-api with every network, also those that are off', async () => {
    // A table with every network, some on and some off (values set by this test).
    const answer = {
      families,
      features: { waystoneRegtest: true },
      networks: {
        Bitcoin: true,
        BitcoinMutinynet: false,
        BitcoinTestnet4: false,
        BitcoinRegtest: false,
        Spark: true,
        Lightning: true,
        Ethereum: true,
        BinanceSmartChain: false,
        Polygon: true,
        Arbitrum: false,
        Optimism: false,
        Base: false,
        Waystone: true,
      },
    };
    const mock = createMockHttpClient(answer);
    const read = await new WalletApi(mock).config();
    expect(mock.request).toHaveBeenCalledWith({ url: 'wallet/config', method: 'GET', token: false });
    expect(hasWalletNetworks(read)).toBe(true);
    const availability: WalletNetworkAvailability = walletNetworkAvailability(read);
    expect(availability).toEqual(answer.networks);
    expect(Object.isFrozen(availability)).toBe(true);
    expect(enabledWalletNetworks(read)).toEqual(['Bitcoin', 'Spark', 'Lightning', 'Ethereum', 'Polygon', 'Waystone']);
    // The old fields stay as they were.
    expect(read.families).toEqual(families);
    expect(isWalletFeatureEnabled(read, 'waystoneRegtest')).toBe(true);
  });

  it('grants no network from the answer of an older wallet-api without the table', async () => {
    const older = await new WalletApi(createMockHttpClient({ families, features: {} })).config();
    expect(hasWalletNetworks(older)).toBe(false);
    expect(enabledWalletNetworks(older)).toEqual([]);
    expect(Object.values(walletNetworkAvailability(older))).toEqual(WALLET_NETWORK_IDS.map(() => false));
    for (const id of WALLET_NETWORK_IDS) expect(isWalletNetworkEnabled(older, id)).toBe(false);
    // The families of the older answer do not grant a network either.
    expect(isWalletNetworkEnabled({ families }, 'Bitcoin')).toBe(false);
  });

  it('grants nothing without a config', () => {
    expect(hasWalletNetworks(undefined)).toBe(false);
    expect(isWalletNetworkEnabled(undefined, 'Bitcoin')).toBe(false);
    expect(enabledWalletNetworks(undefined)).toEqual([]);
    expect(hasWalletNetworks(null as unknown as WalletConfig)).toBe(false);
    expect(hasWalletNetworks([] as unknown as WalletConfig)).toBe(false);
    expect(hasWalletNetworks(config(undefined))).toBe(false);
  });

  it('counts a missing entry of a present table as off', () => {
    const partial = config({ Waystone: true });
    expect(hasWalletNetworks(partial)).toBe(true);
    expect(enabledWalletNetworks(partial)).toEqual(['Waystone']);
    expect(isWalletNetworkEnabled(config({}), 'Bitcoin')).toBe(false);
    expect(hasWalletNetworks(config({}))).toBe(true);
  });

  it.each([
    ['null', null],
    ['an array', [true, true, true, true, true, true, true, true]],
    ['an array of ids', [...WALLET_NETWORK_IDS]],
    ['a string', 'Bitcoin'],
    ['true', true],
    ['a number', 1],
  ])('grants nothing from a malformed table (%s), but knows it is there', (_name, networks) => {
    const malformed = config(networks);
    expect(hasWalletNetworks(malformed)).toBe(true);
    expect(enabledWalletNetworks(malformed)).toEqual([]);
  });

  it.each([
    ['the string true', 'true'],
    ['1', 1],
    ['an object', { enabled: true }],
    ['null', null],
    ['false', false],
  ])('grants only an entry that is exactly true, not %s', (_name, value) => {
    const networks = Object.fromEntries(WALLET_NETWORK_IDS.map((id) => [id, value]));
    expect(enabledWalletNetworks(config(networks))).toEqual([]);
  });

  it('grants no inherited entry and no accessor', () => {
    const inherited = Object.create({ Bitcoin: true, Waystone: true }) as WalletConfigNetworks;
    expect(enabledWalletNetworks(config(inherited))).toEqual([]);
    const tableOnPrototype = Object.create({ networks: only(...WALLET_NETWORK_IDS) }) as WalletConfig;
    expect(hasWalletNetworks(tableOnPrototype)).toBe(false);
    expect(enabledWalletNetworks(tableOnPrototype)).toEqual([]);
    const accessor = {};
    Object.defineProperty(accessor, 'Bitcoin', { get: () => true, enumerable: true });
    expect(isWalletNetworkEnabled(config(accessor), 'Bitcoin')).toBe(false);
    // `__proto__` from parsed JSON is an own key, never a network.
    const parsed = JSON.parse('{"__proto__": {"Bitcoin": true}, "Ethereum": true}');
    expect(enabledWalletNetworks(config(parsed))).toEqual(['Ethereum']);
  });

  it('ignores unknown networks of the table and never grants an unknown id', () => {
    const networks = { ...only('Ethereum'), Gnosis: true, bitcoin: true };
    expect(enabledWalletNetworks(config(networks))).toEqual(['Ethereum']);
    expect(Object.keys(walletNetworkAvailability(config(networks)))).toEqual([...WALLET_NETWORK_IDS]);
    expect(isWalletNetworkEnabled(config(networks), 'Gnosis' as WalletNetworkId)).toBe(false);
    expect(isWalletNetworkEnabled(config(networks), 'toString' as WalletNetworkId)).toBe(false);
  });

  it('reads none, one and several networks', () => {
    expect(enabledWalletNetworks(config(only()))).toEqual([]);
    expect(enabledWalletNetworks(config(only('Waystone')))).toEqual(['Waystone']);
    expect(enabledWalletNetworks(config(only('Lightning', 'Bitcoin', 'Spark')))).toEqual([
      'Bitcoin',
      'Spark',
      'Lightning',
    ]);
    expect(enabledWalletNetworks(config(only(...WALLET_NETWORK_IDS)))).toEqual([...WALLET_NETWORK_IDS]);
  });

  it('keeps Spark and Lightning apart', () => {
    expect(enabledWalletNetworks(config(only('Spark')))).toEqual(['Spark']);
    expect(enabledWalletNetworks(config(only('Lightning')))).toEqual(['Lightning']);
  });

  it('keeps Waystone apart from BitcoinRegtest', () => {
    expect(enabledWalletNetworks(config(only('Waystone')))).toEqual(['Waystone']);
    expect(enabledWalletNetworks(config(only('BitcoinRegtest')))).toEqual(['BitcoinRegtest']);
  });
});
