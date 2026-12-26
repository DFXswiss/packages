import { secp256k1 } from '@noble/curves/secp256k1';
import type { WalletEnv } from '../config/environment';
import { isBitcoinNetwork, isRegtestAllowed } from '../config/environment';
import { WALLET_API_BITCOIN_BLOCKCHAINS, walletApiBitcoinNetwork } from '../config/wallet-api';
import { signSparkLogin, verifySparkLogin } from '../signing/spark-login';
import * as bytes from '../util/bytes';
import { Emitter } from '../util/emitter';
import { isWalletError } from '../util/errors';
import { randomBytes } from '../util/random';

describe('bytes re-exports', () => {
  it('passes the noble helpers through', () => {
    const data = bytes.utf8ToBytes('ab');
    expect(bytes.isBytes(data)).toBe(true);
    expect(bytes.isBytes('ab')).toBe(false);
    expect(bytes.bytesToHex(bytes.concatBytes(data, bytes.hexToBytes('ff')))).toBe('6162ff');
    expect(bytes.bytesToUtf8(data)).toBe('ab');
  });
});

describe('Emitter edge cases', () => {
  type Events = { synced: number };

  it('ignores removing and emitting events without listeners', () => {
    const emitter = new Emitter<Events>();
    expect(() => emitter.off('synced', jest.fn())).not.toThrow();
    expect(() => emitter.emit('synced', 1)).not.toThrow();
    expect(emitter.listenerCount('synced')).toBe(0);
  });

  it('keeps the event while other listeners remain', () => {
    const emitter = new Emitter<Events>();
    const first = jest.fn();
    const second = jest.fn();
    emitter.on('synced', first);
    emitter.on('synced', second);
    emitter.off('synced', first);
    emitter.emit('synced', 2);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(2);
    expect(emitter.listenerCount('synced')).toBe(1);
  });

  it('rethrows a listener error asynchronously by default', () => {
    const scheduled: Array<() => void> = [];
    const schedule = (callback: () => void) => {
      scheduled.push(callback);
      return 0;
    };
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout').mockImplementation(schedule as typeof setTimeout);
    try {
      const failure = new Error('listener failed');
      const emitter = new Emitter<Events>();
      emitter.on('synced', () => {
        throw failure;
      });

      expect(() => emitter.emit('synced', 1)).not.toThrow();
      expect(scheduled).toHaveLength(1);
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 0);
      expect(() => scheduled[0]()).toThrow(failure);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});

describe('randomBytes without Web Crypto', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  afterEach(() => {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
  });

  it.each([
    ['missing', undefined],
    ['without getRandomValues', {}],
  ])('refuses to run when crypto is %s', (_case, value) => {
    Object.defineProperty(globalThis, 'crypto', { value, configurable: true, writable: true });
    let error: unknown;
    try {
      randomBytes(8);
    } catch (e) {
      error = e;
    }
    expect(isWalletError(error, 'csprng-unavailable')).toBe(true);
  });
});

describe('environment guards', () => {
  it('recognises Bitcoin networks', () => {
    for (const network of ['mainnet', 'testnet4', 'regtest']) expect(isBitcoinNetwork(network)).toBe(true);
    for (const value of ['signet', 'Mainnet', '', undefined, null, 1]) expect(isBitcoinNetwork(value)).toBe(false);
  });

  it('refuses regtest when the enabled list is not an array', () => {
    expect(isRegtestAllowed('dev', null as unknown as WalletEnv[])).toBe(false);
    expect(isRegtestAllowed('dev', 'dev' as unknown as WalletEnv[])).toBe(false);
  });
});

describe('walletApiBitcoinNetwork', () => {
  it('uses mainnet on DEV, STG and PRD, regtest on LOC where allowed and testnet4 there otherwise', () => {
    expect(walletApiBitcoinNetwork('prd')).toBe('mainnet');
    expect(walletApiBitcoinNetwork('prd', ['prd'])).toBe('mainnet');
    expect(walletApiBitcoinNetwork('dev')).toBe('mainnet');
    expect(walletApiBitcoinNetwork('dev', ['dev'])).toBe('mainnet');
    expect(walletApiBitcoinNetwork('stg', ['dev'])).toBe('mainnet');
    expect(walletApiBitcoinNetwork('loc')).toBe('regtest');
    expect(walletApiBitcoinNetwork('loc', [])).toBe('testnet4');
  });

  it('maps every network to its wallet-api blockchain', () => {
    expect(WALLET_API_BITCOIN_BLOCKCHAINS).toEqual({
      mainnet: 'Bitcoin',
      testnet4: 'BitcoinTestnet4',
      regtest: 'BitcoinRegtest',
      mutinynet: 'BitcoinMutinynet',
    });
    expect(Object.isFrozen(WALLET_API_BITCOIN_BLOCKCHAINS)).toBe(true);
  });
});

describe('D31 spark login signing', () => {
  const privateKey = new Uint8Array(32).fill(0x11);
  const publicKey = secp256k1.getPublicKey(privateKey, true);
  const message = 'spark login message';

  it('signs a compact lowercase signature that verifies', () => {
    const signature = signSparkLogin(message, privateKey);
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    expect(verifySparkLogin(message, signature, publicKey)).toBe(true);
  });

  it('does not verify against a key of another length', () => {
    const signature = signSparkLogin(message, privateKey);
    expect(verifySparkLogin(message, signature, secp256k1.getPublicKey(privateKey, false))).toBe(false);
  });

  it('never throws on malformed input', () => {
    const signature = signSparkLogin(message, privateKey);
    expect(verifySparkLogin(message, 42 as unknown as string, publicKey)).toBe(false);
    expect(verifySparkLogin(undefined as unknown as string, signature, publicKey)).toBe(false);
  });
});
