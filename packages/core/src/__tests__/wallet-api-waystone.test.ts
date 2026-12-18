// Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call"): a
// missing export fails these tests.
import {
  DfxHttpClient,
  WalletApi,
  WalletApiUrl,
  isWalletFeatureEnabled,
  type WalletApiErrorCode,
  type WalletConfig,
  type WalletFeatureName,
  type WalletWaystoneLeaf,
  type WalletWaystonePrepare,
  type WalletWaystonePrepareRequest,
  type WalletWaystonePrevout,
  type WalletWaystoneUnsupported,
  type WalletWaystoneVerify,
  type WalletWaystoneVerifyRequest,
} from '../index';

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

function lastCall(mock: ReturnType<typeof createMockHttpClient>) {
  const calls = mock.request.mock.calls;
  return calls[calls.length - 1][0];
}

describe('WalletApi Waystone regtest experiment', () => {
  it('prepares with the wallet session, explicit token first', async () => {
    const leaf: WalletWaystoneLeaf = { leafVersion: 192, script: '20ac', leafHash: '00', controlBlock: 'c1' };
    const prevout: WalletWaystonePrevout = { amountSats: 100000, scriptPubKey: '5220' };
    const unsupported: WalletWaystoneUnsupported = { part: 'shrincs', reason: 'not specified' };
    const prepared: WalletWaystonePrepare = {
      network: 'regtest',
      blockchain: 'BitcoinRegtest',
      broadcast: false,
      sources: { bip360: { version: '0.13.0', commit: '01b72c1d9261c9c8fef2708387824180c217ee4f' } },
      output: { merkleRoot: '00', scriptPubKey: '5220', address: 'bcrt1z' },
      leaves: [leaf],
      spend: { unsignedTx: '02', inputIndex: 0, prevouts: [prevout], leafIndex: 0, hashType: 0, sigHash: '00' },
      unsupported: [unsupported],
    };
    const mock = createMockHttpClient(prepared);
    const api = new WalletApi(mock);
    const request: WalletWaystonePrepareRequest = { publicKey: 'ab'.repeat(32) };

    await expect(api.waystoneRegtestPrepare(request)).resolves.toBe(prepared);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/waystone/regtest/prepare',
      method: 'POST',
      data: request,
      token: false,
    });
    api.setSessionToken('wallet-token');
    await api.waystoneRegtestPrepare(request);
    expect(lastCall(mock).token).toBe('wallet-token');
    await api.waystoneRegtestPrepare(request, 'other');
    expect(lastCall(mock).token).toBe('other');
    expect(WalletApiUrl.waystoneRegtestPrepare).toBe('wallet/waystone/regtest/prepare');
  });

  it('verifies a witness with the wallet session', async () => {
    const verified: WalletWaystoneVerify = { valid: false, error: 'invalid-signature', leafVersion: 192 };
    const mock = createMockHttpClient(verified);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    const request: WalletWaystoneVerifyRequest = {
      unsignedTx: '02',
      prevouts: [{ amountSats: 100000, scriptPubKey: '5220' }],
      inputIndex: 0,
      witness: ['00', '20ac', 'c1'],
    };

    await expect(api.waystoneRegtestVerify(request)).resolves.toBe(verified);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/waystone/regtest/verify',
      method: 'POST',
      data: request,
      token: 'wallet-token',
    });
    await api.waystoneRegtestVerify(request, 'other');
    expect(lastCall(mock).token).toBe('other');
    expect(WalletApiUrl.waystoneRegtestVerify).toBe('wallet/waystone/regtest/verify');
  });

  it('names the switch and the error codes of the experiment', () => {
    const feature: WalletFeatureName = 'waystoneRegtest';
    const codes: WalletApiErrorCode[] = [
      'WaystonePublicKeyInvalid',
      'WaystoneRequestInvalid',
      'WaystoneRateLimited',
      'WaystoneRegtestUnavailable',
    ];
    expect(codes).toHaveLength(4);
    const config: WalletConfig = {
      families: { bitcoin: true, spark: false, evm: false },
      features: { [feature]: true },
    };
    expect(isWalletFeatureEnabled(config, feature)).toBe(true);
    expect(isWalletFeatureEnabled({ ...config, features: {} }, feature)).toBe(false);
  });
});
