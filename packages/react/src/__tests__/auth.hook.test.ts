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
import { useAuth } from '../hooks/auth.hook';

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

  it('loads the merge preview without an authentication token and encodes the code', async () => {
    const preview = {
      status: AccountMergeStatus.OPEN,
      reason: AccountMergeReason.IBAN,
      addresses: ['0x12***1234'],
      accountMail: 'mast***@example.com',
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

  it('returns a merge confirmation that waits for the other account', async () => {
    mockCall.mockResolvedValue({ waitingForOtherAccount: true });

    const auth = useAuth();

    await expect(auth.confirmMerge('merge-code')).resolves.toEqual({ waitingForOtherAccount: true });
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
