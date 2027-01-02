const mockCall = jest.fn();

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));

jest.mock('../hooks/api.hook', () => ({
  useApi: () => ({ call: mockCall }),
}));

import { AccountMergeReason, AccountMergeStatus } from '../definitions/auth';
import { TfaLevel } from '../definitions/kyc';
// Through the package root, as a consumer uses it (CONTRIBUTING, "Adding or changing an API call").
import { AuthWalletType, useAuth } from '../index';
import type { AccountMergePreview, AddressStatus, InviteConfig, KeyPairChallenge, SignMessage } from '../index';

describe('useAuth', () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  it('requests a mail login code without an authentication token', async () => {
    mockCall.mockResolvedValue({ secret: 'mail-login-secret' });

    const auth = useAuth();

    await expect(
      auth.requestMailLoginCode('user@example.com', 'https://example.com/redirect', 'recommendation', 'wallet'),
    ).resolves.toEqual({ secret: 'mail-login-secret' });
    expect(mockCall).toHaveBeenCalledWith({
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

  it('signs in with a mail code without an authentication token', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    const auth = useAuth();

    await expect(auth.signInWithMailCode('mail-login-secret', '123456')).resolves.toEqual({
      accessToken: 'access-token',
    });
    expect(mockCall).toHaveBeenCalledWith({
      url: 'auth/mail/code',
      method: 'POST',
      data: { secret: 'mail-login-secret', code: '123456' },
      token: false,
    });
  });

  it('reads the config, requests a key pair challenge and signs in, each without an authentication token', async () => {
    const config: InviteConfig = { invitation: true, pendingInvite: false, keyPairLogin: true };
    const challenge: KeyPairChallenge = {
      challenge: 'the-challenge',
      message: 'DFX API key pair login\nchallenge: the-challenge',
      expiry: '2027-01-01T00:05:00.000Z',
    };
    mockCall
      .mockResolvedValueOnce(config)
      .mockResolvedValueOnce(challenge)
      .mockResolvedValueOnce({ accessToken: 'access-token' });

    const auth = useAuth();

    await expect(auth.getInviteConfig()).resolves.toEqual(config);
    await expect(auth.requestKeyPairChallenge('the-public-key')).resolves.toEqual(challenge);
    await expect(auth.signInWithKeyPair('the-public-key', 'the-challenge', 'the-signature')).resolves.toEqual({
      accessToken: 'access-token',
    });
    expect(mockCall.mock.calls).toEqual([
      [{ url: 'auth/invite/config', method: 'GET', token: false }],
      [{ url: 'auth/keyPair/challenge', method: 'POST', data: { publicKey: 'the-public-key' }, token: false }],
      [
        {
          url: 'auth/keyPair',
          method: 'POST',
          data: { publicKey: 'the-public-key', challenge: 'the-challenge', signature: 'the-signature' },
          token: false,
        },
      ],
    ]);
  });

  it('returns the sign message for an address', async () => {
    mockCall.mockResolvedValue({ message: 'sign this' });

    const auth = useAuth();

    await expect(auth.getSignMessage('0x123')).resolves.toBe('sign this');
    expect(mockCall).toHaveBeenCalledWith({ url: 'auth/signMessage?address=0x123', method: 'GET' });
  });

  it('returns the sign message with the sign-in challenge and its expiry', async () => {
    const response: SignMessage = {
      message: 'sign this',
      challenge: 'sign this_Valid_until:_2026-12-04T10:05:00.000Z_Nonce:_abc',
      challengeExpiryDate: '2026-12-04T10:05:00.000Z',
    };
    mockCall.mockResolvedValue(response);

    const auth = useAuth();

    await expect(auth.getSignInfo('0x123')).resolves.toEqual(response);
    expect(mockCall).toHaveBeenCalledWith({ url: 'auth/signMessage?address=0x123', method: 'GET' });
  });

  it('sends the challenge with authenticate, sign in and sign up', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    const auth = useAuth();

    await auth.authenticate(
      '0x123',
      '0xabc',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'the challenge',
    );
    await auth.signIn('0x123', '0xabc', undefined, undefined, AuthWalletType.METAMASK, 'the challenge');
    await auth.signUp(
      '0x123',
      '0xabc',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'the challenge',
    );

    expect(mockCall.mock.calls.map(([config]) => [config.url, config.data.challenge])).toEqual([
      ['auth', 'the challenge'],
      ['auth/signIn', 'the challenge'],
      ['auth/signUp', 'the challenge'],
    ]);
  });

  it('leaves the challenge out of the body when none or an empty one is given', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    const auth = useAuth();

    await auth.authenticate('0x123', '0xabc');
    await auth.signIn('0x123', '0xabc', undefined, undefined, undefined, '');

    expect(mockCall.mock.calls[0][0].data).not.toHaveProperty('challenge');
    expect(mockCall.mock.calls[1][0].data).not.toHaveProperty('challenge');
  });

  it('authenticates with all parameters and a numeric wallet as walletId', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    const auth = useAuth();

    await expect(
      auth.authenticate('0x123', '0xabc', 'key', 'special', '42', 'ref', AuthWalletType.METAMASK, 'reco', 'de'),
    ).resolves.toEqual({ accessToken: 'access-token' });
    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall).toHaveBeenCalledWith({
      url: 'auth',
      method: 'POST',
      data: {
        address: '0x123',
        signature: '0xabc',
        key: 'key',
        usedRef: 'ref',
        specialCode: 'special',
        walletType: AuthWalletType.METAMASK,
        recommendationCode: 'reco',
        language: 'de',
        walletId: 42,
      },
    });
  });

  it('retries authentication without a token on 409', async () => {
    mockCall.mockRejectedValueOnce({ statusCode: 409 }).mockResolvedValueOnce({ accessToken: 'retry-token' });

    const auth = useAuth();

    await expect(auth.authenticate('0x123', '0xabc')).resolves.toEqual({ accessToken: 'retry-token' });
    expect(mockCall).toHaveBeenCalledTimes(2);
    expect(mockCall.mock.calls[1][0]).toMatchObject({ url: 'auth', method: 'POST', token: false });
  });

  it('passes other authentication errors through without a retry', async () => {
    const error = { statusCode: 401, message: 'Unauthorized' };
    mockCall.mockRejectedValue(error);

    const auth = useAuth();

    await expect(auth.authenticate('0x123', '0xabc')).rejects.toBe(error);
    expect(mockCall).toHaveBeenCalledTimes(1);
  });

  it('asks whether an address is known without an authentication token', async () => {
    const status: AddressStatus = { known: false };
    mockCall.mockResolvedValue(status);

    await expect(useAuth().addressStatus('0x123', '0xabc')).resolves.toEqual(status);
    await expect(useAuth().addressStatus('0x123', '0xabc', 'key')).resolves.toEqual(status);
    expect(mockCall.mock.calls).toEqual([
      [{ url: 'auth/addressStatus', method: 'POST', data: { address: '0x123', signature: '0xabc' }, token: false }],
      [
        {
          url: 'auth/addressStatus',
          method: 'POST',
          data: { address: '0x123', signature: '0xabc', key: 'key' },
          token: false,
        },
      ],
    ]);
  });

  // The trailing parameters of authenticate, from the challenge on.
  const authenticateFor = (accountId?: number, token?: string) =>
    useAuth().authenticate(
      '0x123',
      '0xabc',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'the challenge',
      accountId,
      token,
    );

  it('adds the address to the given account with the given session', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    await expect(authenticateFor(7, 'account-token')).resolves.toEqual({ accessToken: 'access-token' });
    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall).toHaveBeenCalledWith({
      url: 'auth',
      method: 'POST',
      data: { address: '0x123', signature: '0xabc', challenge: 'the challenge', accountId: 7 },
      token: 'account-token',
      skipAuthHandling: true,
    });
  });

  it.each([
    ['an account and its session', 7, 'account-token'],
    ['an account and the open session', 7, undefined],
    ['another session alone', undefined, 'account-token'],
  ])('sends a sign-in for %s only once, also on 409', async (_, accountId, token) => {
    const error = { statusCode: 409, code: 'ADDRESS_LINKED_TO_OTHER_ACCOUNT' };
    mockCall.mockRejectedValue(error);

    await expect(authenticateFor(accountId, token)).rejects.toBe(error);
    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall.mock.calls[0][0]).toMatchObject({ token, skipAuthHandling: true });
    expect(mockCall.mock.calls[0][0].data.accountId).toBe(accountId);
  });

  it('names no account in a sign-in without one', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    await authenticateFor();
    expect(mockCall.mock.calls[0][0]).not.toHaveProperty('token');
    expect(mockCall.mock.calls[0][0].data).not.toHaveProperty('accountId');
  });

  it('signs in with the wallet type', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    const auth = useAuth();

    await auth.signIn('0x123', '0xabc', 'key', 'special', AuthWalletType.LEDGER);
    expect(mockCall).toHaveBeenCalledWith({
      url: 'auth/signIn',
      method: 'POST',
      data: {
        address: '0x123',
        signature: '0xabc',
        key: 'key',
        usedRef: undefined,
        specialCode: 'special',
        walletType: AuthWalletType.LEDGER,
        recommendationCode: undefined,
        language: undefined,
      },
    });
  });

  it('authenticates with the wallet type of the web wallet', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    const auth = useAuth();

    await auth.authenticate('0x123', '0xabc', undefined, undefined, undefined, undefined, AuthWalletType.WEB_WALLET);
    expect(mockCall.mock.calls[0][0].data.walletType).toBe('WebWallet');
  });

  it('signs up with a non-numeric wallet as wallet name', async () => {
    mockCall.mockResolvedValue({ accessToken: 'access-token' });

    const auth = useAuth();

    await auth.signUp('0x123', '0xabc', undefined, undefined, 'DFX Bitcoin', 'ref');
    const { url, method, data } = mockCall.mock.calls[0][0];
    expect({ url, method }).toEqual({ url: 'auth/signUp', method: 'POST' });
    expect(data.wallet).toBe('DFX Bitcoin');
    expect(data.usedRef).toBe('ref');
    expect(data).not.toHaveProperty('walletId');
  });

  it('requests a mail login link with the session token when there is one', async () => {
    mockCall.mockResolvedValue(undefined);

    const auth = useAuth();

    await auth.signInWithMail('user@example.com', 'https://example.com/redirect', 'reco', 'wallet');
    expect(mockCall).toHaveBeenCalledWith({
      url: 'auth/mail',
      method: 'POST',
      data: {
        mail: 'user@example.com',
        redirectUri: 'https://example.com/redirect',
        recommendationCode: 'reco',
        wallet: 'wallet',
      },
    });
  });

  it('checks and sets up 2FA with and without a level', async () => {
    mockCall.mockResolvedValue({ type: 'App' });

    const auth = useAuth();

    await auth.check2fa(TfaLevel.STRICT);
    await auth.check2fa();
    await auth.setup2fa(TfaLevel.BASIC);
    await auth.setup2fa();
    expect(mockCall.mock.calls).toEqual([
      [{ url: 'auth/2fa?level=Strict', method: 'GET' }],
      [{ url: 'auth/2fa', method: 'GET' }],
      [{ url: 'auth/2fa?level=Basic', method: 'POST' }],
      [{ url: 'auth/2fa', method: 'POST' }],
    ]);
  });

  it('verifies a 2FA token', async () => {
    mockCall.mockResolvedValue(undefined);

    const auth = useAuth();

    await auth.verify2fa('123456');
    expect(mockCall).toHaveBeenCalledWith({ url: 'auth/2fa/verify', method: 'POST', data: { token: '123456' } });
  });

  it('creates an LNURL auth and reads its status', async () => {
    mockCall.mockResolvedValueOnce({ k1: 'k1-value', lnurl: 'lnurl1abc' }).mockResolvedValueOnce({ isComplete: false });

    const auth = useAuth();

    await expect(auth.createLnurlAuth()).resolves.toEqual({ k1: 'k1-value', lnurl: 'lnurl1abc' });
    await expect(auth.getLnurlAuth('k1-value')).resolves.toEqual({ isComplete: false });
    expect(mockCall.mock.calls).toEqual([
      [{ url: 'lnurla', method: 'POST' }],
      [{ url: 'lnurla/status?k1=k1-value', method: 'GET' }],
    ]);
  });

  it('loads the merge preview without an authentication token and encodes the code', async () => {
    const preview: AccountMergePreview = {
      status: AccountMergeStatus.OPEN,
      reason: AccountMergeReason.IBAN,
      addresses: ['0x12***1234'],
      accountMail: 'mast***@example.com',
      loginKey: true,
    };
    mockCall.mockResolvedValue(preview);

    const auth = useAuth();

    await expect(auth.getMergePreview('a b&c')).resolves.toEqual(preview);
    expect(mockCall).toHaveBeenCalledWith({ url: 'auth/merge?code=a%20b%26c', method: 'GET', token: false });
  });

  it('confirms a merge with the session token when there is one', async () => {
    mockCall.mockResolvedValue({ kycHash: 'kyc-hash', accessToken: 'access-token' });

    const auth = useAuth();

    await expect(auth.confirmMerge('merge-code')).resolves.toEqual({
      kycHash: 'kyc-hash',
      accessToken: 'access-token',
    });
    // No token key: the API hook falls back to the stored session token, if any.
    expect(mockCall).toHaveBeenCalledWith({ url: 'auth/merge/confirm', method: 'POST', data: { code: 'merge-code' } });
  });

  it('rejects a merge without an authentication token', async () => {
    mockCall.mockResolvedValue(undefined);

    const auth = useAuth();

    await expect(auth.rejectMerge('merge-code')).resolves.toBeUndefined();
    expect(mockCall).toHaveBeenCalledWith({
      url: 'auth/merge/reject',
      method: 'POST',
      data: { code: 'merge-code' },
      token: false,
    });
  });
});
