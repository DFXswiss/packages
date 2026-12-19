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

import { RecommendationMethod, RecommendationStatus, RecommendationType, useRecommendation } from '../index';
import type { CreateRecommendation, Recommendation } from '../index';

const recommendation: Recommendation = {
  id: 42,
  code: 'ABC123',
  status: RecommendationStatus.CREATED,
  type: RecommendationType.INVITATION,
  method: RecommendationMethod.WALLET,
  name: 'Wallet',
};

describe('useRecommendation', () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  it('lists the recommendations of the account', async () => {
    mockCall.mockResolvedValue([recommendation]);

    await expect(useRecommendation().getRecommendations()).resolves.toEqual([recommendation]);
    expect(mockCall).toHaveBeenCalledWith({ url: 'recommendation', method: 'GET' });
  });

  it('creates a recommendation', async () => {
    mockCall.mockResolvedValue(recommendation);
    const data: CreateRecommendation = { recommendedAlias: 'Alias', recommendedMail: 'someone@example.com' };

    await expect(useRecommendation().createRecommendation(data)).resolves.toBe(recommendation);
    expect(mockCall).toHaveBeenCalledWith({ url: 'recommendation', method: 'POST', data });
  });

  it('confirms by id', async () => {
    mockCall.mockResolvedValue(undefined);

    await expect(useRecommendation().confirmRecommendation(42)).resolves.toBeUndefined();
    expect(mockCall).toHaveBeenCalledWith({ url: 'recommendation/42/confirm', method: 'PUT' });
  });

  it('rejects by id', async () => {
    mockCall.mockResolvedValue(undefined);

    await expect(useRecommendation().rejectRecommendation(42)).resolves.toBeUndefined();
    expect(mockCall).toHaveBeenCalledWith({ url: 'recommendation/42/reject', method: 'PUT' });
  });

  it('passes API errors through', async () => {
    const error = { statusCode: 404, message: 'Recommendation not found' };
    mockCall.mockRejectedValue(error);

    await expect(useRecommendation().confirmRecommendation(1)).rejects.toBe(error);
  });
});
