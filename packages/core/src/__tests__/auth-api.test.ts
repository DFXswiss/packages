import {
  AccountMergeReason,
  AccountMergeStatus,
  ApiException,
  AuthApi,
  AuthWalletType,
  DfxApiClient,
  DfxHttpClient,
  TfaLevel,
} from '../index';
import type {
  AccountMergePreview,
  AddressStatus,
  AuthenticateAccount,
  AuthenticateParams,
  InviteConfig,
  KeyPairChallenge,
  SignMessage,
} from '../index';

// A client built through the package root, as a consumer uses it (CONTRIBUTING, "Adding or changing an API call").
function createRootClient(responses: unknown[]) {
  let callIndex = 0;
  const fetchFn = jest
    .fn()
    .mockImplementation(() =>
      Promise.resolve({ ok: true, status: 200, json: async () => responses[callIndex++] } as unknown as Response),
    );
  const client = new DfxApiClient({ apiUrl: 'https://api.dfx.swiss/v1', fetchFn });
  const requests = () =>
    fetchFn.mock.calls.map(([url, init]: [string, RequestInit]) => ({
      url,
      method: init.method,
      headers: init.headers as Record<string, string>,
      body: init.body !== undefined ? JSON.parse(init.body as string) : undefined,
    }));
  return { client, requests };
}

function createMockHttpClient(responses: Array<{ resolve?: any; reject?: any }>) {
  let callIndex = 0;
  const requestMock = jest.fn().mockImplementation(() => {
    const response = responses[callIndex++];
    if (response?.reject) return Promise.reject(response.reject);
    return Promise.resolve(response?.resolve);
  });

  return {
    request: requestMock,
    requestAbsolute: jest.fn(),
    getBaseUrl: jest.fn().mockReturnValue('https://api.dfx.swiss'),
    getApiUrl: jest.fn().mockReturnValue('https://api.dfx.swiss/v1'),
    setToken: jest.fn(),
    getToken: jest.fn(),
  } as unknown as DfxHttpClient & { request: jest.Mock };
}

describe('AuthApi', () => {
  describe('authenticate', () => {
    const params = { address: '0x123', signature: '0xabc' };

    it('returns SignIn on success', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { accessToken: 'token123' } }]);
      const api = new AuthApi(mockHttp);

      const result = await api.authenticate(params);

      expect(result).toEqual({ accessToken: 'token123' });
      expect(mockHttp.request).toHaveBeenCalledTimes(1);
    });

    it('retries without token on 409', async () => {
      const mockHttp = createMockHttpClient([
        { reject: new ApiException(409, 'Conflict') },
        { resolve: { accessToken: 'retry-token' } },
      ]);
      const api = new AuthApi(mockHttp);

      const result = await api.authenticate(params);

      expect(result).toEqual({ accessToken: 'retry-token' });
      expect(mockHttp.request).toHaveBeenCalledTimes(2);
      expect(mockHttp.request.mock.calls[1][0]).toMatchObject({ token: false });
    });

    it('throws non-409 errors without retry', async () => {
      const mockHttp = createMockHttpClient([{ reject: new ApiException(401, 'Unauthorized') }]);
      const api = new AuthApi(mockHttp);

      await expect(api.authenticate(params)).rejects.toThrow('Unauthorized');
      expect(mockHttp.request).toHaveBeenCalledTimes(1);
    });
  });

  describe('the account of a new login address', () => {
    const params: AuthenticateParams = { address: '0x123', signature: '0xabc', challenge: 'the challenge' };

    it('asks whether an address is known, without the session token', async () => {
      const status: AddressStatus = { known: false };
      const { client, requests } = createRootClient([status, { known: true }]);
      client.setToken('session-token');

      await expect(client.auth.addressStatus('0x123', '0xabc')).resolves.toEqual(status);
      await expect(client.auth.addressStatus('0x123', '0xabc', 'key')).resolves.toEqual({ known: true });
      const request = {
        url: 'https://api.dfx.swiss/v1/auth/addressStatus',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      };
      expect(requests()).toEqual([
        { ...request, body: { address: '0x123', signature: '0xabc' } },
        { ...request, body: { address: '0x123', signature: '0xabc', key: 'key' } },
      ]);
    });

    it('adds the address to the given account with the given session', async () => {
      const account: AuthenticateAccount = { accountId: 7, token: 'account-token' };
      const { client, requests } = createRootClient([{ accessToken: 'access-token' }]);
      client.setToken('session-token');

      await expect(client.auth.authenticate({ ...params, ...account })).resolves.toEqual({
        accessToken: 'access-token',
      });
      expect(requests()).toEqual([
        {
          url: 'https://api.dfx.swiss/v1/auth',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer account-token' },
          body: { address: '0x123', signature: '0xabc', challenge: 'the challenge', accountId: 7 },
        },
      ]);
    });

    it('uses the session of the client when no other one is given', async () => {
      const { client, requests } = createRootClient([{ accessToken: 'access-token' }]);
      client.setToken('session-token');

      await client.auth.authenticate({ ...params, accountId: 7 });
      expect(requests()[0].headers.Authorization).toBe('Bearer session-token');
    });

    it.each<[string, AuthenticateAccount]>([
      ['an account and its session', { accountId: 7, token: 'account-token' }],
      ['an account and the session of the client', { accountId: 7 }],
      ['another session alone', { token: 'account-token' }],
    ])('sends a sign-in for %s only once, also on 409', async (_, account) => {
      const error = new ApiException(409, 'Conflict', 'ADDRESS_LINKED_TO_OTHER_ACCOUNT');
      const mockHttp = createMockHttpClient([{ reject: error }]);

      await expect(new AuthApi(mockHttp).authenticate({ ...params, ...account })).rejects.toBe(error);
      expect(mockHttp.request).toHaveBeenCalledTimes(1);
    });

    it('names no account in a sign-in without one', async () => {
      const { client, requests } = createRootClient([{ accessToken: 'access-token' }]);

      await client.auth.authenticate(params);
      expect(requests()[0].body).not.toHaveProperty('accountId');
    });
  });

  describe('mail login', () => {
    it('signInWithMail does not request a login code', async () => {
      const mockHttp = createMockHttpClient([{ resolve: undefined }]);
      const api = new AuthApi(mockHttp);

      await api.signInWithMail('user@example.com', 'https://example.com/redirect', 'recommendation', 'wallet');

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/mail',
        method: 'POST',
        data: {
          mail: 'user@example.com',
          redirectUri: 'https://example.com/redirect',
          recommendationCode: 'recommendation',
          wallet: 'wallet',
        },
        token: false,
      });
    });

    it('requests a mail login code', async () => {
      const response = { secret: 'mail-login-secret' };
      const mockHttp = createMockHttpClient([{ resolve: response }]);
      const api = new AuthApi(mockHttp);

      await expect(
        api.requestMailLoginCode('user@example.com', 'https://example.com/redirect', 'recommendation', 'wallet'),
      ).resolves.toEqual(response);
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/mail',
        method: 'POST',
        data: {
          mail: 'user@example.com',
          redirectUri: 'https://example.com/redirect',
          recommendationCode: 'recommendation',
          wallet: 'wallet',
          withCode: true,
        },
        token: false,
      });
    });

    it('signs in with a mail login code', async () => {
      const response = { accessToken: 'access-token' };
      const mockHttp = createMockHttpClient([{ resolve: response }]);
      const api = new AuthApi(mockHttp);

      await expect(api.signInWithMailCode('mail-login-secret', '123456')).resolves.toEqual(response);
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/mail/code',
        method: 'POST',
        data: { secret: 'mail-login-secret', code: '123456' },
        token: false,
      });
    });
  });

  describe('key pair login', () => {
    it('reads the config, requests a challenge and signs in, each without the session token', async () => {
      const config: InviteConfig = { invitation: true, pendingInvite: false, keyPairLogin: true };
      const challenge: KeyPairChallenge = {
        challenge: 'the-challenge',
        message: 'DFX API key pair login\nchallenge: the-challenge',
        expiry: '2027-01-01T00:05:00.000Z',
      };
      const { client, requests } = createRootClient([config, challenge, { accessToken: 'access-token' }]);
      client.setToken('session-token');

      await expect(client.auth.getInviteConfig()).resolves.toEqual(config);
      await expect(client.auth.requestKeyPairChallenge('the-public-key')).resolves.toEqual(challenge);
      await expect(client.auth.signInWithKeyPair('the-public-key', 'the-challenge', 'the-signature')).resolves.toEqual({
        accessToken: 'access-token',
      });

      const headers = { 'Content-Type': 'application/json' };
      expect(requests()).toEqual([
        { url: 'https://api.dfx.swiss/v1/auth/invite/config', method: 'GET', headers, body: undefined },
        {
          url: 'https://api.dfx.swiss/v1/auth/keyPair/challenge',
          method: 'POST',
          headers,
          body: { publicKey: 'the-public-key' },
        },
        {
          url: 'https://api.dfx.swiss/v1/auth/keyPair',
          method: 'POST',
          headers,
          body: { publicKey: 'the-public-key', challenge: 'the-challenge', signature: 'the-signature' },
        },
      ]);
    });

    it('returns the config of an API without the key pair login as it is', async () => {
      const { client } = createRootClient([{ invitation: false, pendingInvite: false }]);

      expect((await client.auth.getInviteConfig()).keyPairLogin).toBeUndefined();
    });
  });

  describe('sign message, sign in and sign up', () => {
    it('returns the sign message for an encoded address without a session token', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { message: 'sign this' } }]);
      const api = new AuthApi(mockHttp);

      await expect(api.getSignMessage('bc1 q&x')).resolves.toBe('sign this');
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/signMessage?address=bc1%20q%26x',
        method: 'GET',
        token: false,
      });
    });

    it('returns the sign message with the sign-in challenge and its expiry', async () => {
      const response: SignMessage = {
        message: 'sign this',
        challenge: 'sign this_Valid_until:_2026-12-04T10:05:00.000Z_Nonce:_abc',
        challengeExpiryDate: '2026-12-04T10:05:00.000Z',
      };
      const { client, requests } = createRootClient([response]);
      client.setToken('session-token');

      await expect(client.auth.getSignInfo('bc1 q&x')).resolves.toEqual(response);
      expect(requests()).toEqual([
        {
          url: 'https://api.dfx.swiss/v1/auth/signMessage?address=bc1%20q%26x',
          method: 'GET',
          headers: { 'Content-Type': 'application/json' },
          body: undefined,
        },
      ]);
    });

    it('returns the sign message without a challenge from an API that issues none', async () => {
      const { client } = createRootClient([{ message: 'sign this' }]);

      await expect(client.auth.getSignInfo('0x123')).resolves.toEqual({ message: 'sign this' });
    });

    it('sends the challenge with authenticate, sign in and sign up', async () => {
      const { client, requests } = createRootClient([{ accessToken: 'a' }, { accessToken: 'b' }, { accessToken: 'c' }]);
      const params: AuthenticateParams = { address: '0x123', signature: '0xabc', challenge: 'the challenge' };

      await expect(client.auth.authenticate(params)).resolves.toEqual({ accessToken: 'a' });
      await expect(client.auth.signIn(params)).resolves.toEqual({ accessToken: 'b' });
      await expect(client.auth.signUp(params)).resolves.toEqual({ accessToken: 'c' });

      expect(requests().map(({ url, method, body }) => [url, method, body])).toEqual([
        ['https://api.dfx.swiss/v1/auth', 'POST', { address: '0x123', signature: '0xabc', challenge: 'the challenge' }],
        [
          'https://api.dfx.swiss/v1/auth/signIn',
          'POST',
          { address: '0x123', signature: '0xabc', challenge: 'the challenge' },
        ],
        [
          'https://api.dfx.swiss/v1/auth/signUp',
          'POST',
          { address: '0x123', signature: '0xabc', challenge: 'the challenge' },
        ],
      ]);
    });

    it('leaves the challenge out of the body when none or an empty one is given', async () => {
      const { client, requests } = createRootClient([{ accessToken: 'a' }, { accessToken: 'b' }]);

      await client.auth.authenticate({ address: '0x123', signature: '0xabc' });
      await client.auth.signIn({ address: '0x123', signature: '0xabc', challenge: '' });

      expect(requests()[0].body).not.toHaveProperty('challenge');
      expect(requests()[1].body).not.toHaveProperty('challenge');
    });

    it('returns the company challenge for an encoded address without a session token', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { challenge: 'challenge-uuid' } }]);
      const api = new AuthApi(mockHttp);

      await expect(api.getCompanyChallenge('company address&key')).resolves.toBe('challenge-uuid');
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/challenge?address=company%20address%26key',
        method: 'GET',
        token: false,
      });
    });

    it('signs a company in without adding an undefined key', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { accessToken: 'company-token' } }]);
      const api = new AuthApi(mockHttp);

      await expect(api.signInCompany('company-address', 'company-signature')).resolves.toEqual({
        accessToken: 'company-token',
      });
      expect(mockHttp.request.mock.calls[0][0]).toStrictEqual({
        url: 'auth/signIn',
        method: 'POST',
        data: { address: 'company-address', signature: 'company-signature' },
        token: false,
      });
    });

    it('signs a company in with its key', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { accessToken: 'company-token' } }]);
      const api = new AuthApi(mockHttp);

      await expect(api.signInCompany('company-address', 'company-signature', 'company-key')).resolves.toEqual({
        accessToken: 'company-token',
      });
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/signIn',
        method: 'POST',
        data: { address: 'company-address', signature: 'company-signature', key: 'company-key' },
        token: false,
      });
    });

    it('signs in without a session token', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { accessToken: 'token' } }]);
      const api = new AuthApi(mockHttp);

      await expect(
        api.signIn({ address: '0x123', signature: '0xabc', walletType: AuthWalletType.METAMASK }),
      ).resolves.toEqual({ accessToken: 'token' });
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/signIn',
        method: 'POST',
        data: {
          address: '0x123',
          signature: '0xabc',
          key: undefined,
          usedRef: undefined,
          specialCode: undefined,
          walletType: AuthWalletType.METAMASK,
          recommendationCode: undefined,
        },
        token: false,
      });
    });

    it('sends the wallet type of the web wallet with authenticate, sign in and sign up', async () => {
      const { client, requests } = createRootClient([{ accessToken: 'a' }, { accessToken: 'b' }, { accessToken: 'c' }]);
      const params: AuthenticateParams = {
        address: '0x123',
        signature: '0xabc',
        walletType: AuthWalletType.WEB_WALLET,
      };

      await client.auth.authenticate(params);
      await client.auth.signIn(params);
      await client.auth.signUp(params);

      expect(requests().map(({ url, body }) => [url, body.walletType])).toEqual([
        ['https://api.dfx.swiss/v1/auth', 'WebWallet'],
        ['https://api.dfx.swiss/v1/auth/signIn', 'WebWallet'],
        ['https://api.dfx.swiss/v1/auth/signUp', 'WebWallet'],
      ]);
    });

    it('signs up with a numeric wallet as walletId', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { accessToken: 'token' } }]);
      const api = new AuthApi(mockHttp);

      await api.signUp({ address: '0x123', signature: '0xabc', wallet: '42', usedRef: 'ref' });

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/signUp',
        method: 'POST',
        data: {
          address: '0x123',
          signature: '0xabc',
          key: undefined,
          usedRef: 'ref',
          specialCode: undefined,
          walletType: undefined,
          recommendationCode: undefined,
          walletId: 42,
        },
        token: false,
      });
    });

    it('signs up with a non-numeric wallet as wallet name', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { accessToken: 'token' } }]);
      const api = new AuthApi(mockHttp);

      await api.signUp({ address: '0x123', signature: '0xabc', wallet: 'DFX Bitcoin' });

      const { data } = mockHttp.request.mock.calls[0][0];
      expect(data.wallet).toBe('DFX Bitcoin');
      expect(data).not.toHaveProperty('walletId');
    });
  });

  describe('2FA and LNURL auth', () => {
    it('checks 2FA with and without a level', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { type: 'App' } }, { resolve: { type: 'Mail' } }]);
      const api = new AuthApi(mockHttp);

      await expect(api.check2fa(TfaLevel.STRICT)).resolves.toEqual({ type: 'App' });
      await expect(api.check2fa()).resolves.toEqual({ type: 'Mail' });
      expect(mockHttp.request.mock.calls).toEqual([
        [{ url: 'auth/2fa?level=Strict', method: 'GET' }],
        [{ url: 'auth/2fa', method: 'GET' }],
      ]);
    });

    it('sets up 2FA with and without a level', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { type: 'App' } }, { resolve: { type: 'App' } }]);
      const api = new AuthApi(mockHttp);

      await api.setup2fa(TfaLevel.BASIC);
      await api.setup2fa();
      expect(mockHttp.request.mock.calls).toEqual([
        [{ url: 'auth/2fa?level=Basic', method: 'POST' }],
        [{ url: 'auth/2fa', method: 'POST' }],
      ]);
    });

    it('verifies a 2FA token', async () => {
      const mockHttp = createMockHttpClient([{ resolve: undefined }]);
      const api = new AuthApi(mockHttp);

      await expect(api.verify2fa('123456')).resolves.toBeUndefined();
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/2fa/verify',
        method: 'POST',
        data: { token: '123456' },
      });
    });

    it('creates an LNURL auth without a session token', async () => {
      const response = { k1: 'k1-value', lnurl: 'lnurl1abc' };
      const mockHttp = createMockHttpClient([{ resolve: response }]);
      const api = new AuthApi(mockHttp);

      await expect(api.createLnurlAuth()).resolves.toEqual(response);
      expect(mockHttp.request).toHaveBeenCalledWith({ url: 'lnurla', method: 'POST', token: false });
    });

    it('reads the LNURL auth status for an encoded k1 without a session token', async () => {
      const response = { isComplete: true, accessToken: 'token' };
      const mockHttp = createMockHttpClient([{ resolve: response }]);
      const api = new AuthApi(mockHttp);

      await expect(api.getLnurlAuth('a b')).resolves.toEqual(response);
      expect(mockHttp.request).toHaveBeenCalledWith({ url: 'lnurla/status?k1=a%20b', method: 'GET', token: false });
    });
  });

  describe('account merge', () => {
    it('loads the merge preview without a session token and encodes the code', async () => {
      const response: AccountMergePreview = {
        status: AccountMergeStatus.OPEN,
        reason: AccountMergeReason.MAIL,
        addresses: ['0x12***1234'],
        accountMail: 'mast***@example.com',
        loginKey: true,
      };
      const mockHttp = createMockHttpClient([{ resolve: response }]);
      const api = new AuthApi(mockHttp);

      await expect(api.getMergePreview('a b&c')).resolves.toEqual(response);
      expect(mockHttp.request).toHaveBeenCalledWith({ url: 'auth/merge?code=a%20b%26c', method: 'GET', token: false });
    });

    it('confirms a merge with the default session token', async () => {
      const response = { kycHash: 'kyc-hash', accessToken: 'access-token' };
      const mockHttp = createMockHttpClient([{ resolve: response }]);
      const api = new AuthApi(mockHttp);

      await expect(api.confirmMerge('merge-code')).resolves.toEqual(response);
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/merge/confirm',
        method: 'POST',
        data: { code: 'merge-code' },
      });
    });

    it('passes a confirm error through unchanged', async () => {
      const error = new ApiException(409, 'Merge request already used');
      const mockHttp = createMockHttpClient([{ reject: error }]);
      const api = new AuthApi(mockHttp);

      await expect(api.confirmMerge('merge-code')).rejects.toBe(error);
      expect(mockHttp.request).toHaveBeenCalledTimes(1);
    });

    it('rejects a merge without a session token', async () => {
      const mockHttp = createMockHttpClient([{ resolve: undefined }]);
      const api = new AuthApi(mockHttp);

      await expect(api.rejectMerge('merge-code')).resolves.toBeUndefined();
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'auth/merge/reject',
        method: 'POST',
        data: { code: 'merge-code' },
        token: false,
      });
    });
  });
});
