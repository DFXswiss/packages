const mockGetPaymentRoutes = jest.fn();
const mockGetPaymentLinks = jest.fn();
const mockGetUserPaymentLinksConfig = jest.fn();

// useState order in the provider: error, paymentRoutes, paymentLinks, paymentRoutesLoading, paymentLinksLoading,
// userPaymentLinksConfig, userPaymentLinksConfigLoading
const set = {
  error: jest.fn(),
  routes: jest.fn(),
  links: jest.fn(),
  routesLoading: jest.fn(),
  linksLoading: jest.fn(),
  config: jest.fn(),
  configLoading: jest.fn(),
};
let stateSetters: jest.Mock[] = [];
// useRef keeps its object across renders of the same provider, as React does.
let refs: { current: unknown }[] = [];
let refIndex = 0;
let mockUser: unknown;

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useMemo: (factory: () => unknown) => factory(),
  useEffect: (effect: () => void) => effect(),
  useState: (initial: unknown) => [initial, stateSetters.shift() ?? jest.fn()],
  useRef: (initial: unknown) => {
    refs[refIndex] ??= { current: initial };
    return refs[refIndex++];
  },
}));

jest.mock('../contexts/user.context', () => ({
  useUserContext: () => ({ user: mockUser }),
}));

jest.mock('../hooks/payment-routes.hook', () => ({
  usePaymentRoutes: () => ({
    getPaymentRoutes: mockGetPaymentRoutes,
    getPaymentLinks: mockGetPaymentLinks,
    getUserPaymentLinksConfig: mockGetUserPaymentLinksConfig,
  }),
}));

import { PaymentRoutesContextProvider } from '../contexts/payment-routes.context';

// Synthetic accounts only.
const inactive = (accountId = 1) => ({ accountId, paymentLink: { active: false } });
const active = (accountId = 1) => ({ accountId, paymentLink: { active: true } });

function render(user: unknown): void {
  mockUser = user;
  refIndex = 0;
  stateSetters = Object.values(set);
  PaymentRoutesContextProvider({});
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const errorMessages = () => set.error.mock.calls.map(([message]) => message).filter((m) => m !== undefined);
const last = (mock: jest.Mock) => mock.mock.calls[mock.mock.calls.length - 1]?.[0];

const route = (id: number, isActive: boolean, blockchain: string) => ({ id, active: isActive, asset: { blockchain } });
const routes = () => ({ buy: [route(1, true, 'Ethereum')], sell: [], swap: [] });

describe('PaymentRoutesContextProvider', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    refs = [];
    mockGetPaymentRoutes.mockResolvedValue(routes());
    mockGetPaymentLinks.mockResolvedValue([]);
    mockGetUserPaymentLinksConfig.mockResolvedValue({});
  });

  it('keeps the active routes of each list, sorted by blockchain', async () => {
    mockGetPaymentRoutes.mockResolvedValue({
      buy: [route(1, true, 'Polygon'), route(2, false, 'Arbitrum'), route(3, true, 'Ethereum')],
      sell: [route(4, true, 'Bitcoin')],
      swap: [route(5, false, 'Base')],
    });

    render(inactive());
    await settle();

    expect(set.routes).toHaveBeenLastCalledWith({
      buy: [route(3, true, 'Ethereum'), route(1, true, 'Polygon')],
      sell: [route(4, true, 'Bitcoin')],
      swap: [],
    });
    expect(errorMessages()).toEqual([]);
  });

  it('shows a list the API leaves out (a switched-off product) as no routes instead of failing', async () => {
    mockGetPaymentRoutes.mockResolvedValue({ buy: [], sell: [route(4, true, 'Bitcoin')] });

    render(inactive());
    await settle();

    expect(set.routes).toHaveBeenLastCalledWith({ buy: [], sell: [route(4, true, 'Bitcoin')], swap: [] });
    expect(errorMessages()).toEqual([]);
  });

  it('passes an API error of the payment routes to the context error', async () => {
    mockGetPaymentRoutes.mockRejectedValue({ message: 'Unauthorized' });

    render(inactive());
    await settle();

    expect(set.routes).not.toHaveBeenCalledWith(expect.anything());
    expect(errorMessages()).toEqual(['Unauthorized']);
    expect(last(set.routesLoading)).toBe(false);
  });

  it('asks neither the payment link config nor the payment links of an inactive account', async () => {
    render(inactive());
    await settle();

    expect(mockGetUserPaymentLinksConfig).not.toHaveBeenCalled();
    expect(mockGetPaymentLinks).not.toHaveBeenCalled();
    expect(set.routes).toHaveBeenLastCalledWith(routes());
    expect(errorMessages()).toEqual([]);
    expect(last(set.configLoading)).toBe(false);
    expect(last(set.linksLoading)).toBe(false);
    expect(last(set.routesLoading)).toBe(false);
  });

  it('loads the config and the links of an active account and keeps their real errors', async () => {
    mockGetUserPaymentLinksConfig.mockResolvedValue({ standard: 'OpenCryptoPay' });
    mockGetPaymentLinks.mockResolvedValue([{ id: 7 }]);

    render(active());
    await settle();

    expect(set.config).toHaveBeenLastCalledWith({ standard: 'OpenCryptoPay' });
    expect(set.links).toHaveBeenLastCalledWith([{ id: 7 }]);
    expect(last(set.configLoading)).toBe(false);
    expect(errorMessages()).toEqual([]);

    jest.clearAllMocks();
    mockGetPaymentRoutes.mockResolvedValue(routes());
    mockGetPaymentLinks.mockResolvedValue([]);
    mockGetUserPaymentLinksConfig.mockRejectedValue({ message: 'Cannot GET /v1/paymentLink/config' });
    render(active(2));
    await settle();

    expect(errorMessages()).toEqual(['Cannot GET /v1/paymentLink/config']);
    expect(last(set.configLoading)).toBe(false);
  });

  it('drops a config answer that arrives after the account turned inactive', async () => {
    const config = deferred<object>();
    mockGetUserPaymentLinksConfig.mockReturnValue(config.promise);

    render(active());
    render(inactive());
    config.resolve({ standard: 'OpenCryptoPay' });
    await settle();

    expect(mockGetUserPaymentLinksConfig).toHaveBeenCalledTimes(1);
    expect(set.config).not.toHaveBeenCalledWith(expect.anything());
    expect(last(set.config)).toBeUndefined();
    expect(last(set.configLoading)).toBe(false);
    expect(errorMessages()).toEqual([]);
  });

  it('drops answers and errors of the previous account after a switch', async () => {
    const oldRoutes = deferred<object>();
    const oldConfig = deferred<object>();
    mockGetPaymentRoutes.mockReturnValueOnce(oldRoutes.promise);
    mockGetUserPaymentLinksConfig.mockReturnValueOnce(oldConfig.promise);

    render(active(1));
    render(inactive(2));
    await settle();
    oldRoutes.resolve({ buy: [route(9, true, 'Polygon')], sell: [], swap: [] });
    oldConfig.reject({ message: 'Cannot GET /v1/paymentLink/config' });
    await settle();

    expect(set.routes).toHaveBeenLastCalledWith(routes());
    expect(set.routes).not.toHaveBeenCalledWith(expect.objectContaining({ buy: [route(9, true, 'Polygon')] }));
    expect(errorMessages()).toEqual([]);
    expect(last(set.routesLoading)).toBe(false);
  });

  it('clears the data of an account on sign-out and ignores its late answers', async () => {
    const late = deferred<object>();
    mockGetPaymentRoutes.mockReturnValueOnce(late.promise);

    render(active());
    render(undefined);
    late.reject({ message: 'Unauthorized' });
    await settle();

    expect(last(set.routes)).toBeUndefined();
    expect(last(set.links)).toBeUndefined();
    expect(last(set.config)).toBeUndefined();
    expect(last(set.error)).toBeUndefined();
    expect(errorMessages()).toEqual([]);
  });

  it('keeps the shown data when the same account is loaded again', async () => {
    render(inactive());
    await settle();
    set.routes.mockClear();
    set.error.mockClear();

    render(inactive());
    await settle();

    expect(set.routes).not.toHaveBeenCalledWith(undefined);
    expect(set.error).not.toHaveBeenCalled();
    expect(set.routes).toHaveBeenLastCalledWith(routes());
  });
});
