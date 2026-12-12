const mockCall = jest.fn();

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));

jest.mock('../hooks/api.hook', () => ({
  ...jest.requireActual('../hooks/api.hook'),
  useApi: () => ({ call: mockCall }),
}));

import { AssignPaymentLink } from '@dfx.swiss/core';
import { usePaymentRoutes } from '../index';

describe('usePaymentRoutes assignPaymentLink', () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  it('sends the unique id of the blank link with the public name in the body of PUT paymentLink/assign', async () => {
    const link = { id: 7 };
    mockCall.mockResolvedValue(link);
    const request: AssignPaymentLink = { uniqueId: 'pl_blank', publicName: 'shop' };

    await expect(usePaymentRoutes().assignPaymentLink(request, '42', 'shop-1')).resolves.toBe(link);

    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall).toHaveBeenCalledWith({
      url: 'paymentLink/assign?linkId=42&externalLinkId=shop-1',
      method: 'PUT',
      data: { uniqueId: 'pl_blank', publicName: 'shop' },
    });
  });
});
