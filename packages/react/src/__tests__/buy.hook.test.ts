const mockGetAuthToken = jest.fn();
const mockCurrencies = jest.fn();

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));

jest.mock('../contexts/auth.context', () => ({
  useAuthContext: () => ({ getAuthToken: mockGetAuthToken, setAuthToken: jest.fn() }),
}));

jest.mock('../contexts/fiat.context', () => ({ useFiatContext: () => ({ currencies: mockCurrencies() }) }));

import { useBuy } from '../index';
import type { CreateVirtualIban, Fiat, VirtualIban } from '../index';

const mockFetch = jest.fn();
const originalFetch = globalThis.fetch;

function lastCall(): [string, RequestInit] {
  return mockFetch.mock.calls[mockFetch.mock.calls.length - 1] as [string, RequestInit];
}

function respond(body: unknown): void {
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => body });
}

beforeEach(() => {
  mockGetAuthToken.mockReset().mockReturnValue('customer-session');
  mockCurrencies.mockReset().mockReturnValue(undefined);
  mockFetch.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const virtualIban: VirtualIban = {
  id: 1,
  iban: 'LI0808811000000000001',
  currency: 'EUR',
  bank: 'Bank Frick',
  active: true,
  acceptsPayments: true,
};

describe('useBuy', () => {
  it('lists the personal IBANs with the customer session', async () => {
    respond([virtualIban]);

    const result = await useBuy().getPersonalIbans();

    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/buy\/personalIban$/);
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer customer-session');
    expect(result).toEqual([virtualIban]);
  });

  it('issues a personal IBAN for the requested currency', async () => {
    respond(virtualIban);
    const request: CreateVirtualIban = { currency: 'EUR' };

    const result = await useBuy().createPersonalIban(request);

    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/buy\/personalIban$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ currency: 'EUR' });
    expect(result).toEqual(virtualIban);
  });

  it('asks the public quote without the session token', async () => {
    const quote = { amount: 300, estimatedAmount: 0.0031, rate: 95500, isValid: true };
    respond(quote);
    const request = { currency: { id: 1 } as Fiat, asset: { id: 113 } as never, amount: 300 };

    const result = await useBuy().quoteFor(request);

    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/buy\/quote$/);
    expect(init.method).toBe('PUT');
    expect((init.headers as Record<string, string>).Authorization ?? '').not.toMatch(/Bearer/);
    expect(JSON.parse(init.body as string)).toEqual({ currency: { id: 1 }, asset: { id: 113 }, amount: 300 });
    expect(result).toEqual(quote);
    expect(mockGetAuthToken).not.toHaveBeenCalled();
  });

  it('requests payment infos', async () => {
    await useBuy().receiveFor({ currency: {} as Fiat, asset: {} as never, amount: 10 });

    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/buy\/paymentInfos$/);
    expect(init.method).toBe('PUT');
  });

  it('requests the invoice with and without the collection account', async () => {
    const buy = useBuy();

    await buy.invoiceFor(42);
    expect(lastCall()[0]).toMatch(/\/v1\/buy\/paymentInfos\/42\/invoice$/);

    await buy.invoiceFor(42, true);
    expect(lastCall()[0]).toMatch(/\/v1\/buy\/paymentInfos\/42\/invoice\?collectionAccount=true$/);
    expect(lastCall()[1].method).toBe('PUT');
  });

  it('confirms a payment info', async () => {
    await useBuy().confirmFor(7);

    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/buy\/paymentInfos\/7\/confirm$/);
    expect(init.method).toBe('PUT');
  });

  it('simulates a bank payment for a buy route', async () => {
    await useBuy().simulatePaymentFor(12, { amount: 100, currency: 'CHF' });

    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/buy\/12\/simulatePayment$/);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ amount: 100, currency: 'CHF' });
  });

  it('offers only currencies that can be sold by some method', () => {
    const fiat = (name: string, sellable: boolean, cardSellable: boolean, instantSellable: boolean) =>
      ({ name, sellable, cardSellable, instantSellable }) as Fiat;
    mockCurrencies.mockReturnValue([
      fiat('CHF', true, false, false),
      fiat('EUR', false, true, false),
      fiat('USD', false, false, true),
      fiat('GBP', false, false, false),
    ]);

    expect(useBuy().currencies?.map((c) => c.name)).toEqual(['CHF', 'EUR', 'USD']);
  });

  it('has no currencies while the fiat context has none', () => {
    expect(useBuy().currencies).toBeUndefined();
  });
});
