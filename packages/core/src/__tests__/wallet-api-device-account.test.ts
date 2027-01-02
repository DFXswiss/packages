// Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call"): a
// missing export fails these tests.
import {
  ApiException,
  DfxHttpClient,
  WalletApi,
  WalletApiUrl,
  type WalletApiErrorCode,
  type WalletBitcoinDevicePrepareRequest,
  type WalletDeviceChallenge,
  type WalletDeviceProofRequest,
  type WalletListAddress,
  type WalletListEntry,
  type WalletReceive,
  type WalletReceiveMissing,
  type WalletTransactionConfirmation,
  type WalletTransactionConfirmationBeginResponse,
} from '../index';

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

const TOKEN = 'wallet-token';

function client(resolve?: unknown) {
  const http = createMockHttpClient(resolve);
  const api = new WalletApi(http);
  api.setSessionToken(TOKEN);
  return { http, api };
}

describe('WalletApi device accounts', () => {
  it('asks for a proof challenge and binds the wallet with the signed message', async () => {
    const challenge: WalletDeviceChallenge = {
      challengeId: 'c-1',
      message: `DFX Web Wallet key proof abcdefgh ${'0'.repeat(32)}`,
      expiresAt: '2026-12-29T00:05:00.000Z',
    };
    const { http, api } = client(challenge);
    await expect(api.walletDeviceChallenge('w-1')).resolves.toBe(challenge);
    expect(http.request).toHaveBeenLastCalledWith({
      url: 'wallet/wallets/w-1/device/challenge',
      method: 'POST',
      token: TOKEN,
    });

    const wallet = { id: 'w-1', kind: 'xpub', watchOnly: false, device: { bound: true } } as WalletListEntry;
    http.request.mockResolvedValueOnce(wallet);
    const proof: WalletDeviceProofRequest = { challengeId: 'c-1', signature: 'J2Fi' };
    await expect(api.bindWalletDevice('w-1', proof, 'other')).resolves.toBe(wallet);
    expect(http.request).toHaveBeenLastCalledWith({
      url: 'wallet/wallets/w-1/device',
      method: 'POST',
      data: proof,
      token: 'other',
    });
  });

  it('keeps a hostile wallet id inside wallet/ and builds no request', async () => {
    const { http, api } = client();
    await expect(api.walletDeviceChallenge('..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.bindWalletDevice('..', { challengeId: 'c', signature: 's' })).rejects.toThrow(
      'Path segment leaves wallet-api',
    );
    expect(http.request).not.toHaveBeenCalled();
    expect(WalletApiUrl.walletDevice('a/b')).toBe('wallet/wallets/a%2Fb/device');
  });

  it('prepares a payment of a device account by its id, with either fee choice', async () => {
    const { http, api } = client({ prepareId: 'p-1' });
    const requests: WalletBitcoinDevicePrepareRequest[] = [
      { importId: 'w-1', bip32Derivation: true, destination: 'bc1q', amount: '1000', feeRate: 'fast' },
      { importId: 'w-1', bip32Derivation: true, destination: 'bc1q', amount: 'max', feeRateSatPerVb: 2.5 },
    ];
    for (const request of requests) {
      await api.bitcoinPrepare('Bitcoin', request);
      expect(http.request).toHaveBeenLastCalledWith({
        url: 'wallet/bitcoin/Bitcoin/prepare',
        method: 'POST',
        data: request,
        token: TOKEN,
      });
    }
  });

  it('passes the refusals of a device account on with their codes', async () => {
    const codes: WalletApiErrorCode[] = [
      'ProofRequired',
      'ProofInvalid',
      'ProofRateLimited',
      'WalletPaymentPending',
      'AccountSyncPending',
    ];
    for (const code of codes) {
      const { http, api } = client();
      http.request.mockRejectedValueOnce(new ApiException(409, 'refused', code));
      await expect(api.deleteWallet('w-1')).rejects.toMatchObject({ code });
    }
  });

  it('types the receive address of the list and the end of a confirmation', async () => {
    const receive: WalletReceive = { index: 1, address: 'bc1q' };
    const reasons: WalletReceiveMissing[] = ['scanning', 'address-cap', 'sync-error'];
    const address = { chain: 0, index: 0, used: true } as WalletListAddress;
    const items = [
      { id: 'w-1', receive, receiveMissing: null, addresses: [address] },
      ...reasons.map((receiveMissing) => ({ id: 'w-2', receive: null, receiveMissing, addresses: [] })),
    ] as unknown as WalletListEntry[];
    const { api } = client({ items });
    const answer = await api.wallets();
    expect(answer.items[0].receive).toEqual(receive);
    expect(answer.items[0].addresses[0].used).toBe(true);
    expect(answer.items.slice(1).map((wallet) => wallet.receiveMissing)).toEqual(reasons);

    // `confirm/begin` names no end. A gate that wants one sets it from its own clock; it is never sent.
    const begun: WalletTransactionConfirmationBeginResponse = {
      kind: 'passkey',
      challenge: 'c',
      challengeId: 'c-1',
      prepareId: 'p-1',
      txid: 't',
    };
    const begin = client(begun);
    const options = await begin.api.bitcoinConfirmBegin('Bitcoin', 'p-1');
    expect(begin.http.request).toHaveBeenLastCalledWith({
      url: 'wallet/bitcoin/Bitcoin/prepare/p-1/confirm/begin',
      method: 'POST',
      token: TOKEN,
    });
    // @ts-expect-error The answer names no end.
    const end: unknown = options.expiresAt;
    expect(end).toBeUndefined();
    const expiresAt = '2026-12-29T00:05:00.000Z';
    const confirmation: WalletTransactionConfirmation = { challengeId: options.challengeId, response: {}, expiresAt };
    expect(confirmation).toEqual({ challengeId: 'c-1', response: {}, expiresAt });
  });
});
