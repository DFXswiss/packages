import { DfxHttpClient } from '../client/DfxHttpClient';
import {
  ApiException,
  WalletApi,
  WalletApiUrl,
  walletApiRefusal,
  type WalletApiErrorCode,
  type WalletEmailConfirmationKeyParameters,
  type WalletEmailTransactionConfirmation,
  type WalletSubmitConfirmation,
  type WalletTransactionConfirmation,
  type WalletTransactionConfirmationBeginResponse,
} from '../index';

function mockHttp(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

const confirmation: WalletTransactionConfirmation = {
  challengeId: 'challenge-id',
  response: {
    id: 'credential',
    rawId: 'credential',
    type: 'public-key',
    response: { clientDataJSON: 'c', authenticatorData: 'a', signature: 's' },
    clientExtensionResults: {},
  } as WalletTransactionConfirmation['response'],
};
// The confirmation of an e-mail account: an Ed25519 signature instead of an assertion, on the same submit field.
const emailConfirmation: WalletEmailTransactionConfirmation = { challengeId: 'challenge-id', signature: 'c2ln' };

// The passkey confirmation of a payment (wallet-api feature transactionPasskeyConfirmation), through the package root
// as a consumer imports it (CONTRIBUTING, "Adding or changing an API call").
describe('WalletApi transaction confirmation', () => {
  it('begins the confirmation of one prepared payment with the session token', async () => {
    const begin: WalletTransactionConfirmationBeginResponse = {
      challenge: 'challenge',
      challengeId: 'challenge-id',
      prepareId: 'p-1',
      txid: 't',
      allowCredentials: [],
    } as unknown as WalletTransactionConfirmationBeginResponse;
    const http = mockHttp(begin);
    const api = new WalletApi(http);
    api.setSessionToken('session');
    await expect(api.bitcoinConfirmBegin('BitcoinRegtest', 'p-1')).resolves.toBe(begin);
    expect(http.request.mock.calls[0][0]).toMatchObject({
      url: 'wallet/bitcoin/BitcoinRegtest/prepare/p-1/confirm/begin',
      method: 'POST',
      token: 'session',
    });
    await api.bitcoinConfirmBegin('BitcoinRegtest', 'p-1', 'explicit');
    expect(http.request.mock.calls[1][0]).toMatchObject({ token: 'explicit' });
  });

  it('answers an e-mail account the same challenge with the parameters of its key instead of WebAuthn options', async () => {
    const keyParameters: WalletEmailConfirmationKeyParameters = {
      kdf: {
        name: 'argon2id',
        version: 19,
        memoryKiB: 65536,
        iterations: 3,
        parallelism: 1,
        salt: 'AAAAAAAAAAAAAAAAAAAAAA',
      },
      algorithm: 'Ed25519',
      keyInfo: 'dfx-wallet-email-confirm-v1',
    };
    const begin = {
      challenge: 'challenge',
      challengeId: 'challenge-id',
      prepareId: 'p-1',
      txid: 't',
      keyParameters,
    } as WalletTransactionConfirmationBeginResponse;
    const api = new WalletApi(mockHttp(begin));
    await expect(api.bitcoinConfirmBegin('BitcoinRegtest', 'p-1', 'session')).resolves.toMatchObject({ keyParameters });
  });

  it('encodes the prepareId as one path segment and refuses a segment that leaves wallet-api', async () => {
    expect(WalletApiUrl.bitcoinConfirmBegin('BitcoinRegtest', 'p/1')).toBe(
      'wallet/bitcoin/BitcoinRegtest/prepare/p%2F1/confirm/begin',
    );
    await expect(new WalletApi(mockHttp()).bitcoinConfirmBegin('BitcoinRegtest', '..')).rejects.toThrow(
      'Path segment leaves wallet-api',
    );
  });

  it('sends the confirmation with a signed Bitcoin and Ultra submit', async () => {
    const http = mockHttp({ txid: 't', prepareId: 'p', alreadySubmitted: false });
    const api = new WalletApi(http);
    await api.bitcoinSubmit('BitcoinRegtest', { prepareId: 'p', transactionHex: '00', confirmation }, 'session');
    expect(http.request.mock.calls[0][0]).toMatchObject({
      url: 'wallet/bitcoin/BitcoinRegtest/submit',
      method: 'POST',
      data: { prepareId: 'p', transactionHex: '00', confirmation },
    });
    await api.ultraSubmit('BitcoinRegtest', { preparedId: 'p', psbt: 'cHNidA==', confirmation }, 'session');
    expect(http.request.mock.calls[1][0]).toMatchObject({
      url: 'wallet/ultra/BitcoinRegtest/submit',
      data: { preparedId: 'p', psbt: 'cHNidA==', confirmation },
    });
    // WalletTransactionConfirmation stays the passkey shape: its `response` is read without narrowing.
    expect(confirmation.response.id).toBe('credential');
    // Both shapes go in the same submit field (WalletSubmitConfirmation).
    const both: WalletSubmitConfirmation[] = [confirmation, emailConfirmation];
    await api.bitcoinSubmit(
      'BitcoinRegtest',
      { prepareId: 'p', transactionHex: '00', confirmation: both[1] },
      'session',
    );
    expect(http.request.mock.calls[2][0]).toMatchObject({
      data: { prepareId: 'p', transactionHex: '00', confirmation: { challengeId: 'challenge-id', signature: 'c2ln' } },
    });
  });

  it('reads the refusals of a submit without a valid confirmation as final refusals with their sentence', () => {
    const codes: [number, WalletApiErrorCode][] = [
      [403, 'TransactionConfirmationRequired'],
      [400, 'TransactionConfirmationInvalid'],
    ];
    for (const [status, code] of codes) {
      const error = new ApiException(status, code, code, undefined, false, undefined, 'Nothing was sent.');
      expect(walletApiRefusal(error)).toMatchObject({ code, retryable: false, userMessage: 'Nothing was sent.' });
    }
  });
});
