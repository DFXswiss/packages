import { AuthApi } from '../client/AuthApi';
import { DfxHttpClient } from '../client/DfxHttpClient';
import { AccountMergeReason, AccountMergeStatus } from '../definitions/auth';
import { ApiException } from '../definitions/error';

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

  describe('account merge', () => {
    it('loads the merge preview without a session token and encodes the code', async () => {
      const response = {
        status: AccountMergeStatus.OPEN,
        reason: AccountMergeReason.MAIL,
        addresses: ['0x12***1234'],
        accountMail: 'mast***@example.com',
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

    it('returns a confirmation that waits for the other account', async () => {
      const mockHttp = createMockHttpClient([{ resolve: { waitingForOtherAccount: true } }]);
      const api = new AuthApi(mockHttp);

      await expect(api.confirmMerge('merge-code')).resolves.toEqual({ waitingForOtherAccount: true });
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
