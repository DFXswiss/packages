// Through the package root, as an app uses it: a missing export fails these tests.
import {
  DEFAULT_REGTEST_ENVS,
  isRegtestAllowed,
  KeyRing,
  WALLET_ENVS,
  walletApiBitcoinNetwork,
  walletApiBitcoinNetworkForMode,
  WalletError,
  type BitcoinNetwork,
  type WalletEnv,
} from '../index';
import type { WalletNetworkMode } from '@dfx.swiss/core';
import { ChainRegistry } from '../providers/chain-registry';
import { EsploraClient } from '../providers/esplora';

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const HOSTED: readonly WalletEnv[] = ['dev', 'stg', 'prd'];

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

describe('hosted network mapping', () => {
  it.each(
    WALLET_ENVS.flatMap((env) =>
      (['mainnet', 'testnet'] as const).map((mode) => [
        env,
        mode,
        mode === 'testnet' ? 'mutinynet' : env === 'loc' ? 'regtest' : 'mainnet',
      ]),
    ) as [WalletEnv, WalletNetworkMode, BitcoinNetwork][],
  )('maps %s in %s mode to %s', (env, mode, network) => {
    expect(walletApiBitcoinNetworkForMode(env, mode)).toBe(network);
  });

  it('gives DEV, STG and PRD the same networks, whatever regtest list the app passes', () => {
    const lists: (readonly WalletEnv[] | undefined)[] = [undefined, [], ['dev', 'stg', 'prd', 'loc'], ['dev']];
    for (const regtestEnvs of lists) {
      for (const env of HOSTED) {
        expect(walletApiBitcoinNetwork(env, regtestEnvs)).toBe('mainnet');
        expect(walletApiBitcoinNetworkForMode(env, 'mainnet', regtestEnvs)).toBe('mainnet');
        expect(walletApiBitcoinNetworkForMode(env, 'testnet', regtestEnvs)).toBe('mutinynet');
      }
    }
  });

  it('never answers regtest or testnet4 in a hosted environment', () => {
    for (const env of HOSTED) {
      for (const mode of ['mainnet', 'testnet'] as const) {
        for (const regtestEnvs of [undefined, [env], WALLET_ENVS]) {
          expect(['regtest', 'testnet4']).not.toContain(walletApiBitcoinNetworkForMode(env, mode, regtestEnvs));
        }
      }
    }
  });

  it('keeps the LOC behaviour: regtest while LOC admits it, testnet4 otherwise; Mutinynet in testnet mode', () => {
    expect(walletApiBitcoinNetwork('loc')).toBe('regtest');
    expect(walletApiBitcoinNetwork('loc', ['loc'])).toBe('regtest');
    expect(walletApiBitcoinNetwork('loc', [])).toBe('testnet4');
    expect(walletApiBitcoinNetworkForMode('loc', 'mainnet', [])).toBe('testnet4');
    expect(walletApiBitcoinNetworkForMode('loc', 'testnet', [])).toBe('mutinynet');
  });

  it('refuses an unknown network mode', () => {
    for (const mode of ['regtest', 'signet', '', undefined, null]) {
      expectWalletError(
        () => walletApiBitcoinNetworkForMode('dev', mode as unknown as WalletNetworkMode),
        'invalid-network',
      );
    }
  });
});

describe('regtest only for LOC (local development and isolated tests)', () => {
  it('enables only LOC by default and never PRD', () => {
    expect([...DEFAULT_REGTEST_ENVS]).toEqual(['loc']);
    expect(Object.isFrozen(DEFAULT_REGTEST_ENVS)).toBe(true);
    expect(isRegtestAllowed('loc')).toBe(true);
    for (const env of HOSTED) expect(isRegtestAllowed(env)).toBe(false);
    expect(isRegtestAllowed('prd', ['prd'])).toBe(false);
  });

  it.each(HOSTED)('refuses a regtest ring, sibling, chain and Esplora client on %s by default', (env) => {
    expectWalletError(() => KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env }), 'network-not-allowed');
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet', env });
    expectWalletError(() => ring.forBitcoinNetwork('regtest', { env }), 'network-not-allowed');
    expectWalletError(() => ring.withBitcoinNetwork('regtest', { env }), 'network-not-allowed');
    const chain = { blockchain: 'BitcoinRegtest', family: 'Bitcoin', isTestnet: true, walletSupported: true } as never;
    expectWalletError(() => ChainRegistry.fromApi([chain]).bitcoin(env, 'regtest'), 'network-not-allowed');
    expect(() => new EsploraClient('https://e.example', { network: 'regtest', env, fetch: jest.fn() })).toThrow(
      WalletError,
    );
  });

  it('admits a regtest ring on LOC', () => {
    expect(KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' }).bitcoinNetwork).toBe('regtest');
  });
});
