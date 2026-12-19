import { DfxHttpClient } from '../client/DfxHttpClient';
import { PaymentLinksApi } from '../client/PaymentLinksApi';
import {
  Blockchain,
  PaymentLinkMode,
  PaymentLinkPayResponse,
  PaymentLinkPaymentStatus,
  PaymentStandardType,
  ResponseType,
  hasPaymentQuote,
} from '../index';
import type { PaymentLinkHistoryQuery, PaymentLinkPaymentQuery, PaymentStandard } from '../index';

function createMockHttpClient(response?: any) {
  const requestMock = jest.fn().mockResolvedValue(response);

  return {
    request: requestMock,
    requestAbsolute: jest.fn(),
    getBaseUrl: jest.fn().mockReturnValue('https://api.dfx.swiss'),
    getApiUrl: jest.fn().mockReturnValue('https://api.dfx.swiss/v1'),
    setToken: jest.fn(),
    getToken: jest.fn(),
  } as unknown as DfxHttpClient & { request: jest.Mock };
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

describe('PaymentLinksApi pay flow', () => {
  describe('getStandards', () => {
    it('reads the public standard list without a token', async () => {
      const standards: PaymentStandard[] = [
        { id: PaymentStandardType.OPEN_CRYPTO_PAY, label: 'OpenCryptoPay', description: 'Open standard' },
      ];
      const mockHttp = createMockHttpClient(standards);
      const api = new PaymentLinksApi(mockHttp);

      await expect(api.getStandards()).resolves.toEqual(standards);

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'paymentLink/standard',
        method: 'GET',
        token: false,
      });
    });

    it('reads a single standard by id', async () => {
      const mockHttp = createMockHttpClient({});
      const api = new PaymentLinksApi(mockHttp);

      await api.getStandard(PaymentStandardType.PAY_TO_ADDRESS);

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'paymentLink/standard/PayToAddress',
        method: 'GET',
        token: false,
      });
    });
  });

  describe('waitForPayment', () => {
    it('passes the link identification as query parameters', async () => {
      const mockHttp = createMockHttpClient({});
      const api = new PaymentLinksApi(mockHttp);

      await api.waitForPayment({ externalLinkId: 'ext 1', key: 'k' });

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'paymentLink/payment/wait?externalLinkId=ext%201&key=k',
        method: 'GET',
      });
    });

    it('omits parameters that were not set', async () => {
      const mockHttp = createMockHttpClient({});
      const api = new PaymentLinksApi(mockHttp);

      await api.waitForPayment({ linkId: '7' });

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'paymentLink/payment/wait?linkId=7',
        method: 'GET',
      });
    });
  });

  describe('confirmPayment', () => {
    it('confirms via PUT', async () => {
      const mockHttp = createMockHttpClient({});
      const api = new PaymentLinksApi(mockHttp);

      const query: PaymentLinkPaymentQuery = { externalPaymentId: 'p1', key: 'k' };
      await api.confirmPayment(query);

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'paymentLink/payment/confirm?externalPaymentId=p1&key=k',
        method: 'PUT',
      });
    });
  });

  describe('getHistory', () => {
    it('sends statuses as a comma separated list and dates in ISO form', async () => {
      const mockHttp = createMockHttpClient([]);
      const api = new PaymentLinksApi(mockHttp);

      const query: PaymentLinkHistoryQuery = {
        externalLinkId: 'ext1',
        status: [PaymentLinkPaymentStatus.PENDING, PaymentLinkPaymentStatus.COMPLETED],
        from: new Date('2026-01-01T00:00:00.000Z'),
      };
      await api.getHistory(query);

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'paymentLink/history?externalLinkId=ext1&status=Pending,Completed&from=2026-01-01T00%3A00%3A00.000Z',
        method: 'GET',
      });
    });

    it('sends no query at all for an empty filter', async () => {
      const mockHttp = createMockHttpClient([]);
      const api = new PaymentLinksApi(mockHttp);

      await api.getHistory({});

      expect(mockHttp.request).toHaveBeenCalledWith({ url: 'paymentLink/history', method: 'GET' });
    });
  });

  describe('getInvoicePayment', () => {
    it('builds the full query, uses GET, and skips the auth token', async () => {
      const mockHttp = createMockHttpClient({ ...requestBase, error: 'Not Found', message: 'none', statusCode: 404 });
      const api = new PaymentLinksApi(mockHttp);

      await api.getInvoicePayment({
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

      expect(mockHttp.request).toHaveBeenCalledWith({
        url:
          'paymentLink/payment?routeId=42&route=shop&externalId=ext%201&message=inv%2F1&label=L&note=N' +
          '&amount=10.5&currency=CHF&expiryDate=2027-01-01T00%3A00%3A00.000Z' +
          '&standard=OpenCryptoPay&webhookUrl=https%3A%2F%2Fexample.com%2Fhook',
        method: 'GET',
        token: false,
      });
    });

    it('omits optional fields that were not set', async () => {
      const mockHttp = createMockHttpClient({ ...requestBase, error: 'Not Found', message: 'none', statusCode: 404 });
      const api = new PaymentLinksApi(mockHttp);

      await api.getInvoicePayment({
        route: 'shop',
        message: 'inv-1',
        amount: '5',
      });

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'paymentLink/payment?route=shop&message=inv-1&amount=5',
        method: 'GET',
        token: false,
      });
    });

    it('identifies the route by routeId and the payment by externalId', async () => {
      const mockHttp = createMockHttpClient({ ...requestBase, error: 'Not Found', message: 'none', statusCode: 404 });
      const api = new PaymentLinksApi(mockHttp);

      await api.getInvoicePayment({
        routeId: '42',
        externalId: 'ext-1',
        amount: '5',
      });

      expect(mockHttp.request).toHaveBeenCalledWith({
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
      const mockHttp = createMockHttpClient(quoted);
      const api = new PaymentLinksApi(mockHttp);

      const result = await api.getInvoicePayment({ route: 'shop', message: 'inv-1', amount: '5' });

      expect(hasPaymentQuote(result)).toBe(true);
      expect(result).toEqual(quoted);
    });

    it('returns a terminal error response', async () => {
      const terminal: PaymentLinkPayResponse = {
        ...requestBase,
        error: 'Not Found',
        message: 'No pending payment',
        statusCode: 404,
      };
      const mockHttp = createMockHttpClient(terminal);
      const api = new PaymentLinksApi(mockHttp);

      const result = await api.getInvoicePayment({ route: 'shop', message: 'inv-1', amount: '5' });

      expect(hasPaymentQuote(result)).toBe(false);
      expect(result).toEqual(terminal);
    });
  });
});

describe('PaymentLinksApi link management', () => {
  it('lists links with and without a filter', async () => {
    const mockHttp = createMockHttpClient([]);
    const api = new PaymentLinksApi(mockHttp);

    await api.list();
    await api.list({ externalLinkId: 'ext1' });

    expect(mockHttp.request.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { url: 'paymentLink', method: 'GET' },
      { url: 'paymentLink?externalLinkId=ext1', method: 'GET' },
    ]);
  });

  it('creates, updates and assigns a link', async () => {
    const mockHttp = createMockHttpClient({});
    const api = new PaymentLinksApi(mockHttp);

    await api.create({ label: 'Shop' } as never);
    await api.update({ linkId: '7' }, { label: 'Shop 2' } as never);
    await api.assign({ linkId: '7' }, { externalId: 'e' } as never);

    expect(mockHttp.request.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { url: 'paymentLink', method: 'POST', data: { label: 'Shop' } },
      { url: 'paymentLink?linkId=7', method: 'PUT', data: { label: 'Shop 2' } },
      { url: 'paymentLink/assign?linkId=7', method: 'PUT', data: { externalId: 'e' } },
    ]);
  });

  it('reads the recipient and reads and writes the config', async () => {
    const mockHttp = createMockHttpClient({});
    const api = new PaymentLinksApi(mockHttp);

    await api.getRecipient('r1');
    await api.getConfig();
    await api.updateConfig({ standards: [] } as never);

    expect(mockHttp.request.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { url: 'paymentLink/recipient?id=r1', method: 'GET' },
      { url: 'paymentLink/config', method: 'GET' },
      { url: 'paymentLink/config', method: 'PUT', data: { standards: [] } },
    ]);
  });

  it('creates and cancels a payment', async () => {
    const mockHttp = createMockHttpClient({});
    const api = new PaymentLinksApi(mockHttp);

    await api.createPayment({ linkId: '7' }, { amount: 1 } as never);
    await api.cancelPayment({ linkId: '7' });

    expect(mockHttp.request.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { url: 'paymentLink/payment?linkId=7', method: 'POST', data: { amount: 1 } },
      { url: 'paymentLink/payment?linkId=7', method: 'DELETE' },
    ]);
  });

  it('loads the stickers as a blob and creates a POS link', async () => {
    const mockHttp = createMockHttpClient({});
    const api = new PaymentLinksApi(mockHttp);

    await api.getStickers({ route: 'r1' });
    await api.createPos({ linkId: '7' });

    expect(mockHttp.request.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { url: 'paymentLink/stickers?route=r1', method: 'GET', responseType: ResponseType.BLOB },
      { url: 'paymentLink/pos?linkId=7', method: 'PUT' },
    ]);
  });
});

describe('hasPaymentQuote', () => {
  it('is true for a quoted pay request', () => {
    const response: PaymentLinkPayResponse = {
      ...requestBase,
      tag: 'payRequest',
      callback: 'https://example.com/callback',
      metadata: '[]',
      minSendable: 1,
      maxSendable: 2,
      payerData: { refund: { mandatory: false }, wallet: { mandatory: false } },
      quote: { id: 'q1', expiration: new Date(), payment: 'pay1' },
      requestedAmount: { asset: 'CHF', amount: 1 },
      // The API sends quoted transfer amounts as decimal strings.
      transferAmounts: [
        { method: Blockchain.LIGHTNING, minFee: 0, assets: [{ asset: 'BTC', amount: '0.00000001' }], available: true },
      ],
    };

    expect(hasPaymentQuote(response)).toBe(true);
  });

  it('is false for an idle terminal response', () => {
    const response: PaymentLinkPayResponse = {
      ...requestBase,
      error: 'Not Found',
      message: 'No pending payment',
      statusCode: 404,
    };

    expect(hasPaymentQuote(response)).toBe(false);
  });
});
