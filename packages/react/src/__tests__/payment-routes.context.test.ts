const mockGetPaymentRoutes = jest.fn();
const mockGetPaymentLinks = jest.fn();
const mockGetUserPaymentLinksConfig = jest.fn();
const mockCreatePaymentLink = jest.fn();
const mockUpdatePaymentLink = jest.fn();
const mockAssignPaymentLink = jest.fn();
const mockCreatePaymentLinkPayment = jest.fn();
const mockCancelPaymentLinkPayment = jest.fn();
const mockDeletePaymentRoute = jest.fn();
const mockUpdateUserPaymentLinksConfig = jest.fn();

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
const mockContextValue = { context: 'value' };

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useContext: () => mockContextValue,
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
    createPaymentLink: mockCreatePaymentLink,
    updatePaymentLink: mockUpdatePaymentLink,
    assignPaymentLink: mockAssignPaymentLink,
    createPaymentLinkPayment: mockCreatePaymentLinkPayment,
    cancelPaymentLinkPayment: mockCancelPaymentLinkPayment,
    deletePaymentRoute: mockDeletePaymentRoute,
    updateUserPaymentLinksConfig: mockUpdateUserPaymentLinksConfig,
  }),
}));

import { PaymentRoutesContextProvider, usePaymentRoutesContext } from '../contexts/payment-routes.context';

// Synthetic accounts only.
const inactive = (accountId = 1) => ({ accountId, paymentLink: { active: false } });
const active = (accountId = 1) => ({ accountId, paymentLink: { active: true } });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Context = any;

function render(user: unknown): Context {
  mockUser = user;
  refIndex = 0;
  stateSetters = Object.values(set);
  return (PaymentRoutesContextProvider({}) as { props: { value: Context } }).props.value;
}

// The value an updater passed to a state setter computes from `previous`.
function applied(mock: jest.Mock, previous: unknown): unknown {
  const updater = last(mock);
  return typeof updater === 'function' ? updater(previous) : updater;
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

  it('turns a permission denied of the payment links into no links and keeps any other error', async () => {
    mockGetPaymentLinks.mockRejectedValue({ message: 'permission denied' });
    render(active());
    await settle();
    expect(set.links).toHaveBeenLastCalledWith([]);
    expect(errorMessages()).toEqual([]);

    mockGetPaymentLinks.mockRejectedValue({ message: 'Internal server error' });
    render(active(2));
    await settle();
    expect(errorMessages()).toEqual(['Internal server error']);

    mockGetPaymentLinks.mockRejectedValue({});
    render(active(3));
    await settle();
    expect(errorMessages()).toEqual(['Internal server error', 'Unknown error']);
  });

  it('drops a late payment links answer or error of the previous account', async () => {
    const oldLinks = deferred<object[]>();
    mockGetPaymentLinks.mockReturnValueOnce(oldLinks.promise);

    render(active(1));
    render(inactive(2));
    oldLinks.reject({ message: 'Internal server error' });
    await settle();

    expect(errorMessages()).toEqual([]);
    expect(set.links).not.toHaveBeenCalledWith(expect.anything());
    expect(last(set.linksLoading)).toBe(false);
  });

  it('removes a deleted route as a new object, reloads the links and ends the loading', async () => {
    mockDeletePaymentRoute.mockResolvedValue(undefined);
    const context = render(active());
    await settle();
    mockGetPaymentLinks.mockClear();

    await context.deletePaymentRoute(1, 'buy');

    const before = { buy: [route(1, true, 'Ethereum'), route(2, true, 'Polygon')], sell: [], swap: [] };
    const after = applied(set.routes, before);
    expect(after).toEqual({ buy: [route(2, true, 'Polygon')], sell: [], swap: [] });
    expect(after).not.toBe(before);
    expect(before.buy).toHaveLength(2);
    expect(applied(set.routes, undefined)).toBeUndefined();
    expect(mockGetPaymentLinks).toHaveBeenCalledTimes(1);
    expect(last(set.routesLoading)).toBe(false);

    for (const [type, list] of [
      ['sell', 'sell'],
      ['swap', 'swap'],
    ] as const) {
      await context.deletePaymentRoute(4, type);
      const routesBefore = { buy: [], sell: [route(4, true, 'Bitcoin')], swap: [route(4, true, 'Base')] };
      expect((applied(set.routes, routesBefore) as Record<string, unknown[]>)[list]).toEqual([]);
    }
    await context.deletePaymentRoute(5, 'other');
    const unchanged = routes();
    expect(applied(set.routes, unchanged)).toBe(unchanged);
  });

  it('changes nothing of the next account when a delete of the previous one ends after a switch', async () => {
    const deletion = deferred<void>();
    mockDeletePaymentRoute.mockReturnValue(deletion.promise);
    const context = render(active(1));
    await settle();
    const deletePromise = context.deletePaymentRoute(1, 'buy');
    render(inactive(2));
    await settle();
    set.routes.mockClear();
    set.routesLoading.mockClear();
    mockGetPaymentLinks.mockClear();

    deletion.resolve();
    await deletePromise;

    expect(set.routes).not.toHaveBeenCalled();
    expect(set.routesLoading).not.toHaveBeenCalled();
    expect(mockGetPaymentLinks).not.toHaveBeenCalled();
  });

  it('merges an updated config, reloads the links and drops the result after a switch', async () => {
    mockUpdateUserPaymentLinksConfig.mockResolvedValue(undefined);
    const context = render(active());
    await settle();
    mockGetPaymentLinks.mockClear();

    await context.updateUserPaymentLinksConfig({ standard: 'OpenCryptoPay' });

    expect(applied(set.config, { scanTimeout: 1 })).toEqual({ scanTimeout: 1, standard: 'OpenCryptoPay' });
    expect(mockGetPaymentLinks).toHaveBeenCalledTimes(1);
    expect(last(set.configLoading)).toBe(false);

    const update = deferred<void>();
    mockUpdateUserPaymentLinksConfig.mockReturnValue(update.promise);
    const pending = context.updateUserPaymentLinksConfig({ standard: 'Lightning' });
    render(inactive(2));
    await settle();
    set.config.mockClear();
    set.configLoading.mockClear();
    mockGetPaymentLinks.mockClear();
    update.resolve();
    await pending;

    expect(set.config).not.toHaveBeenCalled();
    expect(set.configLoading).not.toHaveBeenCalled();
    expect(mockGetPaymentLinks).not.toHaveBeenCalled();
  });

  it('adds or replaces a link as a new list in every payment link action', async () => {
    const link = (id: number, name: string) => ({ id, name });
    mockCreatePaymentLink.mockResolvedValue(link(3, 'new'));
    mockUpdatePaymentLink.mockResolvedValue(link(1, 'changed'));
    mockAssignPaymentLink.mockResolvedValue(link(1, 'assigned'));
    mockCreatePaymentLinkPayment.mockResolvedValue(link(1, 'paying'));
    mockCancelPaymentLinkPayment.mockResolvedValue(link(1, 'cancelled'));
    const context = render(active());
    await settle();
    const before = [link(1, 'old'), link(2, 'other')];

    expect(await context.createPaymentLink({})).toEqual(link(3, 'new'));
    const added = applied(set.links, before);
    expect(added).toEqual([...before, link(3, 'new')]);
    expect(added).not.toBe(before);
    expect(applied(set.links, undefined)).toEqual([link(3, 'new')]);

    for (const [action, name] of [
      [() => context.updatePaymentLink({}, '1'), 'changed'],
      [() => context.assignPaymentLink({}, '1'), 'assigned'],
      [() => context.createPaymentLinkPayment({}, '1'), 'paying'],
      [() => context.cancelPaymentLinkPayment('1'), 'cancelled'],
    ] as const) {
      await action();
      const replaced = applied(set.links, before);
      expect(replaced).toEqual([link(1, name), link(2, 'other')]);
      expect(replaced).not.toBe(before);
      expect(last(set.linksLoading)).toBe(false);
    }
    expect(before).toEqual([link(1, 'old'), link(2, 'other')]);
  });

  it('keeps a payment link action of the previous account out of the next one and passes its error on', async () => {
    const creation = deferred<object>();
    mockCreatePaymentLink.mockReturnValue(creation.promise);
    const context = render(active(1));
    await settle();
    const pending = context.createPaymentLink({});
    render(active(2));
    await settle();
    set.links.mockClear();
    set.linksLoading.mockClear();
    creation.resolve({ id: 9 });

    expect(await pending).toEqual({ id: 9 });
    expect(set.links).not.toHaveBeenCalled();
    expect(set.linksLoading).not.toHaveBeenCalled();

    mockUpdatePaymentLink.mockRejectedValue({ message: 'Bad request' });
    await expect(context.updatePaymentLink({}, '1')).rejects.toEqual({ message: 'Bad request' });
  });

  it('does nothing without an account', async () => {
    const context = render(undefined);
    await settle();

    expect(await context.createPaymentLink({})).toBeUndefined();
    await context.updatePaymentLink({});
    await context.createPaymentLinkPayment({});
    await context.cancelPaymentLinkPayment();
    await context.deletePaymentRoute(1, 'buy');
    await context.updateUserPaymentLinksConfig({});
    expect(mockCreatePaymentLink).not.toHaveBeenCalled();
    expect(mockUpdatePaymentLink).not.toHaveBeenCalled();
    expect(mockCreatePaymentLinkPayment).not.toHaveBeenCalled();
    expect(mockCancelPaymentLinkPayment).not.toHaveBeenCalled();
    expect(mockDeletePaymentRoute).not.toHaveBeenCalled();
    expect(mockUpdateUserPaymentLinksConfig).not.toHaveBeenCalled();
    expect(mockGetPaymentRoutes).not.toHaveBeenCalled();
  });

  it('sorts fiat routes by currency and keeps the order of other routes', async () => {
    const fiat = (id: number, name: string) => ({ id, active: true, currency: { name } });
    const other = (id: number) => ({ id, active: true });
    mockGetPaymentRoutes.mockResolvedValue({
      buy: [],
      sell: [fiat(1, 'EUR'), fiat(2, 'CHF')],
      swap: [other(3), other(4)],
    });

    render(inactive());
    await settle();

    expect(set.routes).toHaveBeenLastCalledWith({
      buy: [],
      sell: [fiat(2, 'CHF'), fiat(1, 'EUR')],
      swap: [other(3), other(4)],
    });
  });

  it('passes an error without a message of routes or config as an unknown error', async () => {
    mockGetPaymentRoutes.mockRejectedValue({});
    mockGetUserPaymentLinksConfig.mockRejectedValue({});

    render(active());
    await settle();

    expect(errorMessages()).toEqual(['Unknown error', 'Unknown error']);
  });

  it('exposes the context through usePaymentRoutesContext', () => {
    expect(usePaymentRoutesContext()).toBe(mockContextValue);
  });
});
