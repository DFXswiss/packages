import { defaultExport, errorKind, loadHardwareSdk } from '../../hardware/loader';
import { importBitBoxApi } from '../../hardware/sdk/bitbox';
import { importLedgerBitcoin } from '../../hardware/sdk/ledger-app';
import { importLedgerWebBle } from '../../hardware/sdk/ledger-webble';
import { importLedgerWebHid } from '../../hardware/sdk/ledger-webhid';
import { importTrezorConnect } from '../../hardware/sdk/trezor-connect';
import { deviceCall, errorMessage, sameAddress } from '../../hardware/common';
import { WalletError } from '../../util/errors';
import { RING, ring } from './fixtures';

// The SDKs are optional peer dependencies: each import is answered by a virtual module (`bitbox-library.test.ts` runs
// the installed BitBox02 library itself).
jest.mock('@ledgerhq/hw-transport-webhid', () => ({ marker: 'webhid' }), { virtual: true });
jest.mock('@ledgerhq/hw-transport-web-ble', () => ({ marker: 'webble' }), { virtual: true });
jest.mock('ledger-bitcoin', () => ({ marker: 'ledger-bitcoin' }), { virtual: true });
jest.mock('@trezor/connect-web', () => ({ marker: 'trezor' }), { virtual: true });
jest.mock('@bitboxswiss/bitbox-api', () => ({ marker: 'bitbox' }), { virtual: true });

describe('hardware SDK loader', () => {
  it('imports each SDK by its static module name, one module per SDK', async () => {
    const loads = [importLedgerWebHid, importLedgerWebBle, importLedgerBitcoin, importTrezorConnect, importBitBoxApi];
    const markers = await Promise.all(loads.map(async (load) => (await load()) as { marker: string }));
    expect(markers.map((module) => module.marker)).toEqual(['webhid', 'webble', 'ledger-bitcoin', 'trezor', 'bitbox']);
  });

  it('loads through the SDK module unless the import is replaced', async () => {
    const pick = (module: unknown) => (module as { marker?: string }).marker;
    await expect(loadHardwareSdk('bitbox', undefined, importBitBoxApi, pick)).resolves.toBe('bitbox');
    await expect(
      loadHardwareSdk('bitbox', { bitbox: async () => ({ marker: 'own' }) }, importBitBoxApi, pick),
    ).resolves.toBe('own');
  });

  it('names the kind of a failure, never its text', () => {
    expect(errorKind(new RangeError('secret'))).toBe('RangeError');
    expect(errorKind(Object.assign(new Error('x'), { name: 'not a name!' }))).toBe('Error');
    expect(errorKind(null)).toBe('null');
    expect(errorKind('text')).toBe('string');
  });

  it('unwraps up to two default exports', () => {
    const value = { create: 1 };
    expect(defaultExport(value)).toBe(value);
    expect(defaultExport({ default: value })).toBe(value);
    expect(defaultExport({ default: { default: value } })).toBe(value);
    expect(defaultExport(null)).toBeNull();
    expect(defaultExport(undefined)).toBeUndefined();
  });
});

describe('hardware helpers', () => {
  it('compares a shown address by its witness program, tb1 only for regtest', () => {
    const regtest = RING.bitcoinAddress(0, 0).address;
    const testnet = ring('testnet4').bitcoinAddress(0, 0).address;
    expect(sameAddress('regtest', regtest, regtest)).toBe(true);
    expect(sameAddress('regtest', regtest, testnet)).toBe(true);
    expect(sameAddress('testnet4', testnet, regtest)).toBe(false);
    expect(sameAddress('regtest', regtest, undefined)).toBe(false);
  });

  it('passes wallet errors of a device call on unchanged', async () => {
    const error = new WalletError('invalid-xpub', 'x');
    await expect(
      deviceCall(
        'ledger',
        () => Promise.reject(error),
        () => true,
      ),
    ).rejects.toBe(error);
    await expect(
      deviceCall(
        'ledger',
        () => 5,
        () => false,
      ),
    ).resolves.toBe(5);
    expect(errorMessage({ message: 3 })).toBe('The device call failed');
    expect(errorMessage('text')).toBe('The device call failed');
  });
});
