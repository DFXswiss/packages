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
  type WalletWaystoneKeyType,
  type WalletWaystoneLeaf,
  type WalletWaystoneLiveAccount,
  type WalletWaystoneLiveAddress,
  type WalletWaystoneLiveAddressRequest,
  type WalletWaystoneLiveFaucet,
  type WalletWaystoneLiveFaucetEntry,
  type WalletWaystoneLiveIncoming,
  type WalletWaystoneLiveInput,
  type WalletWaystoneLiveMode,
  type WalletWaystoneLivePayment,
  type WalletWaystoneLivePrepare,
  type WalletWaystoneLivePrepareRequest,
  type WalletWaystoneLiveSubmit,
  type WalletWaystoneLiveSubmitRequest,
  type WalletWaystoneLiveUtxo,
  type WalletWaystonePrepare,
  type WalletWaystonePrepareRequest,
  type WalletWaystonePrevout,
  type WalletWaystoneUnsupported,
  type WalletWaystoneVerify,
  type WalletWaystoneVerifyRequest,
  type WalletWaystoneWelcomeGrant,
  type WalletWaystoneWelcomeGrantStatus,
  type WalletSubmitConfirmation,
  type WalletTransactionConfirmation,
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
    const leaf: WalletWaystoneLeaf = { leafVersion: 194, script: '21ac', leafHash: '00', controlBlock: 'c2' };
    const prevout: WalletWaystonePrevout = { amountSats: 100000, scriptPubKey: '5220' };
    const unsupported: WalletWaystoneUnsupported = { part: 'consensus', reason: 'drafts' };
    const prepared: WalletWaystonePrepare = {
      network: 'regtest',
      blockchain: 'BitcoinRegtest',
      broadcast: false,
      rulesVersion: 3,
      sources: {
        wayscript: {
          repository: 'BitcoinWaystone/bips',
          commit: '411ae09456b249a0410ce0a06d2600cd4137f228',
          file: 'bip-wayscript.md',
        },
      },
      output: { merkleRoot: '00', scriptPubKey: '5220', address: 'bcrt1z' },
      leaves: [leaf],
      spend: { unsignedTx: '02', inputIndex: 0, prevouts: [prevout], leafIndex: 0, hashType: 1, sigHash: '00' },
      unsupported: [unsupported],
    };
    const mock = createMockHttpClient(prepared);
    const api = new WalletApi(mock);
    const request: WalletWaystonePrepareRequest = { publicKey: `01${'ab'.repeat(32)}` };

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
    const verified: WalletWaystoneVerify = { valid: false, error: 'invalid-signature', leafVersion: 194 };
    const mock = createMockHttpClient(verified);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    const request: WalletWaystoneVerifyRequest = {
      unsignedTx: '02',
      prevouts: [{ amountSats: 100000, scriptPubKey: '5220' }],
      inputIndex: 0,
      witness: ['00', '21ac', 'c2'],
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
      'WaystoneNodeUnavailable',
      'WaystoneAddressMismatch',
      'WaystoneFaucetLimited',
      'WaystoneFaucetUnavailable',
      'WaystoneDestinationInvalid',
      'WaystoneUtxoLocked',
      'WaystoneInsufficientFunds',
      'WaystonePrepareExpired',
      'WaystonePrepareUsed',
      'WaystoneTransactionMismatch',
      'WaystoneWitnessInvalid',
      'WaystoneAddressMissing',
      'WaystoneAmountInvalid',
      'WaystonePrepareNotFound',
      'WaystoneKeyTypeRetired',
      'WaystoneStableAddressRequired',
      'WaystoneStableAddressLocked',
      'WaystonePrepareStale',
    ];
    expect(codes).toHaveLength(22);
    const config: WalletConfig = {
      families: { bitcoin: true, spark: false, evm: false },
      features: { [feature]: true },
    };
    expect(isWalletFeatureEnabled(config, feature)).toBe(true);
    expect(isWalletFeatureEnabled({ ...config, features: {} }, feature)).toBe(false);
  });
});

describe('WalletApi live Waystone regtest path', () => {
  const keyType: WalletWaystoneKeyType = 'secp256k1+secp521r1+shrincs';
  const publicKey = `43${'ab'.repeat(146)}`;
  const utxo: WalletWaystoneLiveUtxo = {
    txid: 'aa'.repeat(32),
    vout: 0,
    amountSats: 50000,
    height: 101,
    confirmations: 1,
  };
  const faucetEntry: WalletWaystoneLiveFaucetEntry = {
    id: 'f1',
    status: 'paid',
    txid: 'aa'.repeat(32),
    blockHash: 'bb'.repeat(32),
    height: 101,
    reason: null,
    createdAt: '2026-12-18T00:00:00.000Z',
    rulesVersion: 2,
  };
  const payment: WalletWaystoneLivePayment = {
    id: 'p1',
    txid: 'cc'.repeat(32),
    status: 'rejected',
    amountSats: 10000,
    feeSats: 1670,
    blockHash: null,
    height: null,
    confirmations: 0,
    reason: 'block-script-verify-flag-failed (Invalid Schnorr signature)',
    createdAt: '2026-12-18T00:00:00.000Z',
    rulesVersion: 3,
  };
  const account: WalletWaystoneLiveAccount = {
    rulesVersion: 3,
    address: 'bcrt1z',
    keyType,
    balanceSats: 50000,
    utxos: [utxo],
    mode: 'isolated',
    faucet: { available: true, remaining: 2, nextAt: null, requests: [faucetEntry] },
    payments: [payment],
    incoming: [],
    node: { status: 'ok', height: 101 },
    explorerUrl: null,
  };

  async function expectSessionCall(
    call: (api: WalletApi, token?: string) => Promise<unknown>,
    answer: unknown,
    expected: { url: string; method: string; data?: unknown },
  ) {
    const mock = createMockHttpClient(answer);
    const api = new WalletApi(mock);
    await expect(call(api)).resolves.toBe(answer);
    expect(lastCall(mock)).toEqual({ ...expected, token: false });
    api.setSessionToken('wallet-token');
    await call(api);
    expect(lastCall(mock).token).toBe('wallet-token');
    await call(api, 'other');
    expect(lastCall(mock).token).toBe('other');
  }

  it('registers the address', async () => {
    const request: WalletWaystoneLiveAddressRequest = { rulesVersion: 3, keyType, publicKey, address: 'bcrt1z' };
    const registered: WalletWaystoneLiveAddress = { rulesVersion: 3, address: 'bcrt1z', scriptPubKey: '5220', keyType };
    await expectSessionCall((api, token) => api.waystoneLiveAddress(request, token), registered, {
      url: 'wallet/waystone/regtest/live/address',
      method: 'POST',
      data: request,
    });
    expect(WalletApiUrl.waystoneLiveAddress).toBe('wallet/waystone/regtest/live/address');
  });

  it('registers a stable address with stableAddress true and reads its welcome grant', async () => {
    const request: WalletWaystoneLiveAddressRequest = {
      rulesVersion: 3,
      keyType,
      publicKey,
      address: 'bcrt1z',
      stableAddress: true,
    };
    const statuses: WalletWaystoneWelcomeGrantStatus[] = ['pending', 'queued', 'confirmed', 'failed'];
    for (const status of statuses) {
      const welcomeGrant: WalletWaystoneWelcomeGrant = {
        status,
        amountSats: 10_000,
        address: 'bcrt1z',
        txid: status === 'pending' ? null : 'aa'.repeat(32),
        height: status === 'confirmed' ? 120 : null,
        confirmations: status === 'confirmed' ? 1 : null,
        reason: status === 'failed' ? 'refused' : null,
        retired: status === 'confirmed',
        rulesVersion: 3,
      };
      const registered: WalletWaystoneLiveAddress = {
        rulesVersion: 3,
        address: 'bcrt1z',
        scriptPubKey: '5220',
        keyType,
        welcomeGrant,
      };
      await expectSessionCall((api, token) => api.waystoneLiveAddress(request, token), registered, {
        url: 'wallet/waystone/regtest/live/address',
        method: 'POST',
        data: { rulesVersion: 3, keyType, publicKey, address: 'bcrt1z', stableAddress: true },
      });
    }
  });

  it('reads an account of the shared network: no faucet, what it received, a welcome grant of null', async () => {
    const mode: WalletWaystoneLiveMode = 'shared';
    const kinds: WalletWaystoneLiveIncoming['kind'][] = ['received', 'change', 'welcomeGrant'];
    const incoming: WalletWaystoneLiveIncoming[] = kinds.map((kind, vout) => ({ ...utxo, vout, kind }));
    const withGrant: WalletWaystoneLiveAccount = {
      ...account,
      mode,
      faucet: { available: false, remaining: 0, nextAt: null, requests: [] },
      incoming,
      welcomeGrant: null,
    };
    await expectSessionCall((api, token) => api.waystoneLiveAccount(token), withGrant, {
      url: 'wallet/waystone/regtest/live/account',
      method: 'GET',
    });
  });

  it('asks the faucet without a body', async () => {
    const queued: WalletWaystoneLiveFaucet = { rulesVersion: 3, requestId: 'f2', status: 'queued' };
    await expectSessionCall((api, token) => api.waystoneLiveFaucet(token), queued, {
      url: 'wallet/waystone/regtest/live/faucet',
      method: 'POST',
    });
    expect(WalletApiUrl.waystoneLiveFaucet).toBe('wallet/waystone/regtest/live/faucet');
  });

  it('reads the account', async () => {
    await expectSessionCall((api, token) => api.waystoneLiveAccount(token), account, {
      url: 'wallet/waystone/regtest/live/account',
      method: 'GET',
    });
    expect(WalletApiUrl.waystoneLiveAccount).toBe('wallet/waystone/regtest/live/account');
  });

  it('prepares a payment', async () => {
    const request: WalletWaystoneLivePrepareRequest = { rulesVersion: 3, destination: 'bcrt1z', amountSats: 10000 };
    const input: WalletWaystoneLiveInput = { index: 0, leafScript: '4c9343', controlBlock: 'c2' };
    const prepared: WalletWaystoneLivePrepare = {
      rulesVersion: 3,
      prepareId: 'prep-1',
      unsignedTx: '02',
      prevouts: [{ amountSats: 50000, scriptPubKey: '5220' }],
      inputs: [input],
      hashType: 1,
      keyVersion: 0x43,
      feeSats: 1000,
      changeSats: 39000,
      expiresAt: '2026-12-18T00:05:00.000Z',
    };
    await expectSessionCall((api, token) => api.waystoneLivePrepare(request, token), prepared, {
      url: 'wallet/waystone/regtest/live/prepare',
      method: 'POST',
      data: request,
    });
    expect(WalletApiUrl.waystoneLivePrepare).toBe('wallet/waystone/regtest/live/prepare');
  });

  it('types the variable fee of a prepare, not only 1000', async () => {
    const request: WalletWaystoneLivePrepareRequest = { rulesVersion: 3, destination: 'bcrt1z', amountSats: 3000 };
    // wallet-api's fee of a one-input payment: the signed vsize at 1 sat/vB with the change counted. A literal
    // type 1000 would refuse this object at compile time.
    const prepared: WalletWaystoneLivePrepare = {
      rulesVersion: 3,
      prepareId: 'prep-2',
      unsignedTx: '02',
      prevouts: [{ amountSats: 10000, scriptPubKey: '5220' }],
      inputs: [{ index: 0, leafScript: '4c9343', controlBlock: 'c2' }],
      hashType: 1,
      keyVersion: 0x43,
      feeSats: 1670,
      changeSats: 5330,
      expiresAt: '2026-12-20T00:05:00.000Z',
    };
    await expectSessionCall((api, token) => api.waystoneLivePrepare(request, token), prepared, {
      url: 'wallet/waystone/regtest/live/prepare',
      method: 'POST',
      data: request,
    });
    const eight: WalletWaystoneLivePrepare['feeSats'] = 12685;
    expect([prepared.feeSats, eight]).toEqual([1670, 12685]);
  });

  it('submits a signed transaction', async () => {
    const request: WalletWaystoneLiveSubmitRequest = { prepareId: 'prep-1', signedTx: '02' };
    const submitted: WalletWaystoneLiveSubmit = {
      rulesVersion: 3,
      paymentId: 'p1',
      txid: 'cc'.repeat(32),
      status: 'queued',
    };
    await expectSessionCall((api, token) => api.waystoneLiveSubmit(request, token), submitted, {
      url: 'wallet/waystone/regtest/live/submit',
      method: 'POST',
      data: request,
    });
    expect(WalletApiUrl.waystoneLiveSubmit).toBe('wallet/waystone/regtest/live/submit');
  });

  it('submits a stable payment with the standard confirmation (passkey or e-mail)', async () => {
    const confirmations: WalletSubmitConfirmation[] = [
      { challengeId: 'c1', response: { id: 'CQkJ' } as unknown as WalletTransactionConfirmation['response'] },
      { challengeId: 'c2', signature: 'c2ln' },
    ];
    for (const confirmation of confirmations) {
      const request: WalletWaystoneLiveSubmitRequest = { prepareId: 'prep-1', signedTx: '02', confirmation };
      const submitted: WalletWaystoneLiveSubmit = {
        rulesVersion: 3,
        paymentId: 'p1',
        txid: 'cc'.repeat(32),
        status: 'queued',
      };
      await expectSessionCall((api, token) => api.waystoneLiveSubmit(request, token), submitted, {
        url: 'wallet/waystone/regtest/live/submit',
        method: 'POST',
        data: { prepareId: 'prep-1', signedTx: '02', confirmation },
      });
    }
  });

  it('begins the confirmation of a stable Waystone prepare on the existing BitcoinRegtest route', () => {
    expect(WalletApiUrl.bitcoinConfirmBegin('BitcoinRegtest', 'prep-1')).toBe(
      'wallet/bitcoin/BitcoinRegtest/prepare/prep-1/confirm/begin',
    );
  });
});
