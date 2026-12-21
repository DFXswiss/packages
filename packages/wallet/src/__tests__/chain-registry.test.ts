import type { ChainInfo } from '@dfx.swiss/core';
import { ChainRegistry } from '../providers/chain-registry';
import { WalletError } from '../util/errors';

const chain = (fields: Partial<ChainInfo>): ChainInfo =>
  ({ isTestnet: false, walletSupported: true, ...fields }) as ChainInfo;

const CHAINS = [
  chain({ blockchain: 'Bitcoin' as never, family: 'Bitcoin' as never }),
  chain({ blockchain: 'BitcoinMutinynet' as never, family: 'Bitcoin' as never, isTestnet: true }),
  chain({ blockchain: 'Ethereum' as never, family: 'Evm' as never, chainId: 1 }),
  chain({ blockchain: 'Polygon' as never, family: 'Evm' as never, chainId: 137, walletSupported: false }),
  chain({ blockchain: 'Spark' as never, family: 'Spark' as never }),
];

function expectWalletError(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe(code);
    return;
  }
  throw new Error(`expected a WalletError with code ${code}, but nothing was thrown`);
}

describe('ChainRegistry', () => {
  it('lists every chain it was made from and says whether they came from the API', () => {
    const live = ChainRegistry.fromApi(CHAINS);
    expect(live.all()).toBe(CHAINS);
    expect(live.isLive).toBe(true);
    const offline = ChainRegistry.fromSnapshot({ chains: CHAINS } as never);
    expect(offline.all()).toBe(CHAINS);
    expect(offline.isLive).toBe(false);
  });

  it('finds a wallet-supported EVM chain by its chain id and refuses every other', () => {
    const registry = ChainRegistry.fromApi(CHAINS);
    expect(registry.evmChain(1).blockchain).toBe('Ethereum');
    expectWalletError(() => registry.evmChain(137), 'chain-unavailable');
    expectWalletError(() => registry.evmChain(56), 'chain-unavailable');
  });

  it('serves Bitcoin of the network the wallet uses, Mutinynet included, and Spark', () => {
    const registry = ChainRegistry.fromApi(CHAINS);
    expect(registry.bitcoin('prd').blockchain).toBe('Bitcoin');
    expect(registry.bitcoin('stg', 'mainnet').blockchain).toBe('Bitcoin');
    expect(registry.bitcoin('dev', 'mutinynet').blockchain).toBe('BitcoinMutinynet');
    expect(registry.spark().blockchain).toBe('Spark');
    expectWalletError(() => ChainRegistry.fromApi([]).spark(), 'chain-unavailable');
  });
});
