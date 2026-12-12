const mockGetPaymentRoutes = jest.fn();
const mockGetUserPaymentLinksConfig = jest.fn();

// useState order in the provider: error, paymentRoutes, paymentLinks, paymentRoutesLoading, paymentLinksLoading,
// userPaymentLinksConfig, userPaymentLinksConfigLoading
const mockSetError = jest.fn();
const mockSetPaymentRoutes = jest.fn();
let stateSetters: jest.Mock[] = [];

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useMemo: (factory: () => unknown) => factory(),
  useEffect: (effect: () => void) => effect(),
  useState: (initial: unknown) => [initial, stateSetters.shift() ?? jest.fn()],
}));

jest.mock('../contexts/user.context', () => ({
  useUserContext: () => ({ user: { paymentLink: { active: false } } }),
}));

jest.mock('../hooks/payment-routes.hook', () => ({
  usePaymentRoutes: () => ({
    getPaymentRoutes: mockGetPaymentRoutes,
    getUserPaymentLinksConfig: mockGetUserPaymentLinksConfig,
  }),
}));

import { PaymentRoutesContextProvider } from '../contexts/payment-routes.context';

async function loadRoutes(): Promise<void> {
  stateSetters = [mockSetError, mockSetPaymentRoutes];
  PaymentRoutesContextProvider({});
  await new Promise((resolve) => setImmediate(resolve));
}

const route = (id: number, active: boolean, blockchain: string) => ({ id, active, asset: { blockchain } });

describe('PaymentRoutesContextProvider', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetUserPaymentLinksConfig.mockResolvedValue({});
  });

  it('keeps the active routes of each list, sorted by blockchain', async () => {
    mockGetPaymentRoutes.mockResolvedValue({
      buy: [route(1, true, 'Polygon'), route(2, false, 'Arbitrum'), route(3, true, 'Ethereum')],
      sell: [route(4, true, 'Bitcoin')],
      swap: [route(5, false, 'Base')],
    });

    await loadRoutes();

    expect(mockSetPaymentRoutes).toHaveBeenCalledWith({
      buy: [route(3, true, 'Ethereum'), route(1, true, 'Polygon')],
      sell: [route(4, true, 'Bitcoin')],
      swap: [],
    });
    expect(mockSetError).not.toHaveBeenCalled();
  });

  it('shows a list the API leaves out (a switched-off product) as no routes instead of failing', async () => {
    mockGetPaymentRoutes.mockResolvedValue({ buy: [], sell: [route(4, true, 'Bitcoin')] });

    await loadRoutes();

    expect(mockSetPaymentRoutes).toHaveBeenCalledWith({ buy: [], sell: [route(4, true, 'Bitcoin')], swap: [] });
    expect(mockSetError).not.toHaveBeenCalled();
  });

  it('passes an API error to the context error', async () => {
    mockGetPaymentRoutes.mockRejectedValue({ message: 'Unauthorized' });

    await loadRoutes();

    expect(mockSetPaymentRoutes).not.toHaveBeenCalled();
    expect(mockSetError).toHaveBeenCalledWith('Unauthorized');
  });
});
