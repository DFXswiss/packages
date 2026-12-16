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

import { PaymentLinkMode, PaymentLinkPaymentStatus, PaymentStandardType, usePaymentRoutes } from '../index';
import type {
  PaymentLinkHistoryQuery,
  PaymentLinkInvoicePaymentQuery,
  PaymentLinkPaymentQuery,
  PaymentLinkPayResponse,
  PaymentRouteType,
} from '../index';

function lastConfig(): unknown {
  return mockCall.mock.calls[mockCall.mock.calls.length - 1][0];
}

const requestBase = {
  id: 'pl_1',
  displayName: 'Shop',
  standard: PaymentStandardType.OPEN_CRYPTO_PAY,
  possibleStandards: [PaymentStandardType.OPEN_CRYPTO_PAY],
  displayQr: true,
  recipient: { name: 'Shop' },
  mode: PaymentLinkMode.SINGLE,
  transferAmounts: [],
};

describe('usePaymentRoutes getInvoicePayment', () => {
  beforeEach(() => {
    mockCall.mockReset();
    mockCall.mockResolvedValue({ ...requestBase, error: 'Not Found', message: 'none', statusCode: 404 });
  });

  it('builds the full query, uses GET, and skips the auth token', async () => {
    const { getInvoicePayment } = usePaymentRoutes();

    await getInvoicePayment({
      routeId: '42',
      route: 'shop',
      externalId: 'ext 1',
      message: 'inv/1',
      label: 'L',
      note: 'N',
      amount: '10.5',
      currency: 'CHF',
      expiryDate: new Date('2027-01-01T00:00:00.000Z'),
      standard: PaymentStandardType.OPEN_CRYPTO_PAY,
      webhookUrl: 'https://example.com/hook',
    });

    expect(mockCall).toHaveBeenCalledWith({
      url:
        'paymentLink/payment?routeId=42&route=shop&externalId=ext%201&message=inv%2F1&label=L&note=N' +
        '&amount=10.5&currency=CHF&expiryDate=2027-01-01T00%3A00%3A00.000Z' +
        '&standard=OpenCryptoPay&webhookUrl=https%3A%2F%2Fexample.com%2Fhook',
      method: 'GET',
      token: false,
    });
  });

  it('omits optional fields that were not set', async () => {
    const { getInvoicePayment } = usePaymentRoutes();
    const query: PaymentLinkInvoicePaymentQuery = {
      route: 'shop',
      message: 'inv-1',
      amount: '5',
    };

    await getInvoicePayment(query);

    expect(mockCall).toHaveBeenCalledWith({
      url: 'paymentLink/payment?route=shop&message=inv-1&amount=5',
      method: 'GET',
      token: false,
    });
  });

  it('identifies the route by routeId and the payment by externalId', async () => {
    const { getInvoicePayment } = usePaymentRoutes();

    await getInvoicePayment({
      routeId: '42',
      externalId: 'ext-1',
      amount: '5',
    });

    expect(mockCall).toHaveBeenCalledWith({
      url: 'paymentLink/payment?routeId=42&externalId=ext-1&amount=5',
      method: 'GET',
      token: false,
    });
  });

  it('returns a quoted pay request', async () => {
    const quoted: PaymentLinkPayResponse = {
      ...requestBase,
      tag: 'payRequest',
      callback: 'https://example.com/callback',
      metadata: '[]',
      minSendable: 1,
      maxSendable: 2,
      quote: { id: 'q1', expiration: new Date(), payment: 'pay1' },
      requestedAmount: { asset: 'CHF', amount: 1 },
    };
    mockCall.mockResolvedValue(quoted);

    const { getInvoicePayment } = usePaymentRoutes();
    const result = await getInvoicePayment({ route: 'shop', message: 'inv-1', amount: '5' });

    expect(result).toEqual(quoted);
  });

  it('returns a terminal error response', async () => {
    const terminal: PaymentLinkPayResponse = {
      ...requestBase,
      error: 'Not Found',
      message: 'No pending payment',
      statusCode: 404,
    };
    mockCall.mockResolvedValue(terminal);

    const { getInvoicePayment } = usePaymentRoutes();
    const result = await getInvoicePayment({ route: 'shop', message: 'inv-1', amount: '5' });

    expect(result).toEqual(terminal);
  });
});

describe('usePaymentRoutes', () => {
  beforeEach(() => {
    mockCall.mockReset().mockResolvedValue({});
  });

  describe('pay flow', () => {
    it('reads the payment standards without a token', async () => {
      const hook = usePaymentRoutes();

      await hook.getPaymentStandards();
      expect(lastConfig()).toEqual({ url: 'paymentLink/standard', method: 'GET', token: false });

      await hook.getPaymentStandard(PaymentStandardType.PAY_TO_ADDRESS);
      expect(lastConfig()).toEqual({ url: 'paymentLink/standard/PayToAddress', method: 'GET', token: false });
    });

    it('waits for and confirms a payment with the link identification as query', async () => {
      const hook = usePaymentRoutes();
      const query: PaymentLinkPaymentQuery = { externalLinkId: 'ext 1', key: 'k' };

      await hook.waitForPaymentLinkPayment(query);
      expect(lastConfig()).toEqual({ url: 'paymentLink/payment/wait?externalLinkId=ext%201&key=k', method: 'GET' });

      await hook.confirmPaymentLinkPayment({ externalPaymentId: 'p1' });
      expect(lastConfig()).toEqual({ url: 'paymentLink/payment/confirm?externalPaymentId=p1', method: 'PUT' });
    });

    it('reads the history with statuses as a list and dates in ISO form', async () => {
      const query: PaymentLinkHistoryQuery = {
        status: [PaymentLinkPaymentStatus.PENDING, PaymentLinkPaymentStatus.COMPLETED],
        to: new Date('2026-01-31T00:00:00.000Z'),
      };

      await usePaymentRoutes().getPaymentLinkHistory(query);
      expect(lastConfig()).toEqual({
        url: 'paymentLink/history?status=Pending,Completed&to=2026-01-31T00%3A00%3A00.000Z',
        method: 'GET',
      });

      await usePaymentRoutes().getPaymentLinkHistory({});
      expect(lastConfig()).toEqual({ url: 'paymentLink/history', method: 'GET' });
    });
  });

  describe('routes and links', () => {
    it('reads the routes and lists the links', async () => {
      const hook = usePaymentRoutes();

      await hook.getPaymentRoutes();
      expect(lastConfig()).toEqual({ url: 'route', method: 'GET' });

      await hook.getPaymentLinks('7', undefined, 'p1');
      expect(lastConfig()).toEqual({ url: 'paymentLink?linkId=7&externalPaymentId=p1', method: 'GET' });
    });

    it('creates, updates and assigns a link', async () => {
      const hook = usePaymentRoutes();

      await hook.createPaymentLink({ label: 'Shop' } as never);
      expect(lastConfig()).toEqual({ url: 'paymentLink', method: 'POST', data: { label: 'Shop' } });

      await hook.updatePaymentLink({ label: 'Shop 2' } as never, '7');
      expect(lastConfig()).toEqual({ url: 'paymentLink?linkId=7', method: 'PUT', data: { label: 'Shop 2' } });

      await hook.assignPaymentLink({ externalId: 'e' } as never, undefined, 'ext1');
      expect(lastConfig()).toEqual({
        url: 'paymentLink/assign?externalLinkId=ext1',
        method: 'PUT',
        data: { externalId: 'e' },
      });
    });

    it('reads and writes the payment link config', async () => {
      const hook = usePaymentRoutes();

      await hook.getUserPaymentLinksConfig();
      expect(lastConfig()).toEqual({ url: 'paymentLink/config', method: 'GET' });

      await hook.updateUserPaymentLinksConfig({ standards: [] } as never);
      expect(lastConfig()).toEqual({ url: 'paymentLink/config', method: 'PUT', data: { standards: [] } });
    });

    it('creates and cancels a payment', async () => {
      const hook = usePaymentRoutes();

      await hook.createPaymentLinkPayment({ amount: 1 } as never, '7');
      expect(lastConfig()).toEqual({ url: 'paymentLink/payment?linkId=7', method: 'POST', data: { amount: 1 } });

      await hook.cancelPaymentLinkPayment(undefined, 'ext1');
      expect(lastConfig()).toEqual({ url: 'paymentLink/payment?externalLinkId=ext1', method: 'DELETE' });
    });

    it('deactivates a route, reads the recipient and creates a POS link', async () => {
      const hook = usePaymentRoutes();

      const type: PaymentRouteType = 'sell';
      await hook.deletePaymentRoute(3, type);
      expect(lastConfig()).toEqual({ url: 'sell/3', method: 'PUT', data: { active: false } });

      await hook.getPaymentRecipient('r1');
      expect(lastConfig()).toEqual({ url: 'paymentLink/recipient?id=r1', method: 'GET' });

      await hook.createPosLink('7');
      expect(lastConfig()).toEqual({ url: 'paymentLink/pos?linkId=7', method: 'PUT' });
    });

    it('loads the stickers as a blob with only the given options', async () => {
      const hook = usePaymentRoutes();

      await hook.getPaymentStickers('r1');
      expect(lastConfig()).toEqual({ url: 'paymentLink/stickers?route=r1', method: 'GET', responseType: 'blob' });

      await hook.getPaymentStickers('r1', 'e1', 'i1', 'T', 'M', 'de');
      expect(lastConfig()).toEqual({
        url: 'paymentLink/stickers?route=r1&externalIds=e1&ids=i1&type=T&mode=M&lang=de',
        method: 'GET',
        responseType: 'blob',
      });
    });
  });
});
