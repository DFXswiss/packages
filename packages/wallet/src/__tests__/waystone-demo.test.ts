import type { WalletConfig } from '@dfx.swiss/core';
import { p521DemoRandomSecretKey } from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
import {
  WAYSTONE_DEMO_ASSUMPTIONS,
  WAYSTONE_DEMO_KEY_TYPES,
  runWaystoneOfflineDemo,
  type WaystoneDemoKeyType,
} from '../index';
import { WalletError } from '../util/errors';

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return (error as WalletError).code;
  }
  return undefined;
}

const families = { bitcoin: true, spark: false, evm: false };
// The tests set the switch themselves; no shipped value is pinned.
const ON: WalletConfig = { families, features: { waystoneRegtest: true } };

describe('runWaystoneOfflineDemo (wallet entry to the experimental offline demo)', () => {
  it.each(Object.keys(WAYSTONE_DEMO_KEY_TYPES) as WaystoneDemoKeyType[])(
    'signs and checks with %s, refuses every changed witness and zeroes its keys',
    (keyType) => {
      const k1 = schnorr.utils.randomPrivateKey();
      const p521Key = p521DemoRandomSecretKey();
      const report = runWaystoneOfflineDemo({
        config: ON,
        env: 'dev',
        regtestEnvs: ['dev'],
        keyType,
        randomSecp256k1Key: () => k1,
        randomSecp521r1Key: () => p521Key,
      });
      expect(report).toMatchObject({
        label: 'experimental-offline-demo',
        interoperable: false,
        consensus: false,
        broadcast: false,
        network: 'regtest',
        keyType,
        check: { valid: true },
      });
      expect(report.assumptions).toBe(WAYSTONE_DEMO_ASSUMPTIONS);
      expect(report.negatives.length).toBeGreaterThanOrEqual(4);
      expect(report.negatives.every((negative) => !negative.valid)).toBe(true);
      expect(k1.every((byte) => byte === 0)).toBe(true);
      expect(p521Key.every((byte) => byte === 0)).toBe(true);
    },
  );

  it('uses fresh CSPRNG keys by default', () => {
    const a = runWaystoneOfflineDemo({ config: ON, env: 'loc', keyType: 'secp256k1+secp521r1' });
    const b = runWaystoneOfflineDemo({ config: ON, env: 'loc', keyType: 'secp256k1+secp521r1' });
    expect(a.check.valid && b.check.valid).toBe(true);
    expect(a.address).not.toBe(b.address);
  });

  it.each([
    ['off', { families, features: { waystoneRegtest: false } }],
    ['absent', { families, features: {} }],
    ['without features (older wallet-api)', { families }],
    ['not loaded', undefined],
  ] as [string, WalletConfig | undefined][])(
    'refuses while the switch waystoneRegtest is %s, before it makes a key',
    (_name, config) => {
      const make = jest.fn(() => new Uint8Array(32).fill(1));
      expect(
        code(() =>
          runWaystoneOfflineDemo({
            config,
            env: 'dev',
            regtestEnvs: ['dev'],
            keyType: 'secp521r1',
            randomSecp256k1Key: make,
          }),
        ),
      ).toBe('waystone-feature-disabled');
      expect(make).not.toHaveBeenCalled();
    },
  );

  it('refuses PRD and environments without regtest before it makes a key', () => {
    const make = jest.fn(() => new Uint8Array(32).fill(1));
    expect(
      code(() =>
        runWaystoneOfflineDemo({
          config: ON,
          env: 'prd',
          regtestEnvs: ['prd'],
          keyType: 'secp521r1',
          randomSecp256k1Key: make,
        }),
      ),
    ).toBe('waystone-regtest-unavailable');
    expect(
      code(() => runWaystoneOfflineDemo({ config: ON, env: 'stg', regtestEnvs: ['dev'], keyType: 'secp521r1' })),
    ).toBe('waystone-regtest-unavailable');
    expect(make).not.toHaveBeenCalled();
  });

  it('maps failures of the demo to WalletError and still zeroes the keys', () => {
    const k1 = new Uint8Array(32).fill(1);
    expect(
      code(() =>
        runWaystoneOfflineDemo({
          config: ON,
          env: 'dev',
          regtestEnvs: ['dev'],
          keyType: 'shrincs' as WaystoneDemoKeyType,
          randomSecp256k1Key: () => k1,
        }),
      ),
    ).toBe('waystone-demo-invalid-key-type');
    expect(k1.every((byte) => byte === 0)).toBe(true);
    expect(
      code(() =>
        runWaystoneOfflineDemo({
          config: ON,
          env: 'dev',
          regtestEnvs: ['dev'],
          keyType: 'secp256k1+secp521r1',
          randomSecp256k1Key: () => new Uint8Array(31),
        }),
      ),
    ).toBe('waystone-demo-failed');
  });
});
