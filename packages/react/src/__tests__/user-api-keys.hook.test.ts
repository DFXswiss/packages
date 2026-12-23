const mockCall = jest.fn();

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));

jest.mock('../hooks/api.hook', () => ({
  useApi: () => ({ call: mockCall }),
  ResponseType: { JSON: 'json', TEXT: 'text', BLOB: 'blob' },
}));

import { ApiKeyType, useUser } from '../index';
import type { ApiKeyInfo } from '../index';

const keys: ApiKeyInfo[] = [
  { type: ApiKeyType.ACCOUNT, key: 'account-key', filter: ['buy'] },
  { type: ApiKeyType.WALLET, key: 'wallet-key', address: '0xabc', label: 'Old wallet' },
];

describe('useUser history API keys', () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  it('lists every key of the account', async () => {
    mockCall.mockResolvedValue(keys);

    await expect(useUser().getCTApiKeys()).resolves.toEqual(keys);
    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall).toHaveBeenCalledWith({ url: 'user/apiKeys/CT', method: 'GET' });
  });

  it('deletes the account key', async () => {
    mockCall.mockResolvedValue(undefined);

    await expect(useUser().deleteCTAccountApiKey()).resolves.toBeUndefined();
    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall).toHaveBeenCalledWith({ url: 'user/apiKeys/CT/account', method: 'DELETE' });
  });

  it('deletes the key of one wallet address, with the address encoded as one path segment', async () => {
    mockCall.mockResolvedValue(undefined);

    await expect(useUser().deleteCTWalletApiKey('addr/with?chars#')).resolves.toBeUndefined();
    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall).toHaveBeenCalledWith({
      url: 'user/apiKeys/CT/addresses/addr%2Fwith%3Fchars%23',
      method: 'DELETE',
    });
  });

  it('keeps the delete without a choice on its old route', async () => {
    mockCall.mockResolvedValue(undefined);

    await useUser().deleteCTApiKey();
    expect(mockCall).toHaveBeenCalledWith({ url: 'user/apiKey/CT', method: 'DELETE' });
  });

  it('passes a refusal through', async () => {
    const error = new Error('Address not found');
    mockCall.mockRejectedValue(error);

    await expect(useUser().deleteCTWalletApiKey('0xother')).rejects.toBe(error);
  });
});
