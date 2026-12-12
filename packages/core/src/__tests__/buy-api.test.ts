import { BuyApi } from '../client/BuyApi';
import { DfxHttpClient } from '../client/DfxHttpClient';
import { Asset } from '../definitions/asset';
import { Buy, BuyPaymentInfo, CreateVirtualIban, PersonalIbanProvider, VirtualIban, VirtualIbanStatus } from '../index';
import { Fiat } from '../definitions/fiat';
import { TransactionError } from '../definitions/transaction';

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

describe('BuyApi', () => {
  describe('getPersonalIbans', () => {
    it('requests the personal IBAN list', async () => {
      const response: VirtualIban[] = [
        {
          id: 1,
          iban: 'CH9300762011623852957',
          currency: 'CHF',
          bank: 'Bank Frick',
          active: true,
          acceptsPayments: true,
        },
      ];
      const mockHttp = createMockHttpClient(response);
      const api = new BuyApi(mockHttp);

      const result = await api.getPersonalIbans();

      expect(mockHttp.request).toHaveBeenCalledTimes(1);
      expect(mockHttp.request).toHaveBeenCalledWith({ url: 'buy/personalIban', method: 'GET' });
      expect(result).toEqual(response);
    });

    it('does not opt out of the auth token', async () => {
      const mockHttp = createMockHttpClient([]);
      const api = new BuyApi(mockHttp);

      await api.getPersonalIbans();

      expect(mockHttp.request.mock.calls[0][0]).not.toHaveProperty('token');
    });
  });

  describe('createPersonalIban', () => {
    const virtualIban: VirtualIban = {
      id: 1,
      iban: 'LI0808811000000000001',
      bban: '000000000001',
      currency: 'EUR',
      bank: 'Bank Frick',
      active: true,
      acceptsPayments: true,
      status: VirtualIbanStatus.ACTIVE,
    };

    it('posts the requested currency to the personal IBAN endpoint', async () => {
      const mockHttp = createMockHttpClient(virtualIban);
      const api = new BuyApi(mockHttp);
      const request: CreateVirtualIban = { currency: 'EUR' };

      const result = await api.createPersonalIban(request);

      expect(result).toEqual(virtualIban);
      expect(mockHttp.request).toHaveBeenCalledTimes(1);
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'buy/personalIban',
        method: 'POST',
        data: { currency: 'EUR' },
      });
    });

    it('propagates API rejections instead of resolving', async () => {
      const mockHttp = createMockHttpClient();
      (mockHttp.request as jest.Mock).mockRejectedValue(new Error('KYC level 50 or higher required'));
      const api = new BuyApi(mockHttp);

      await expect(api.createPersonalIban({ currency: 'EUR' })).rejects.toThrow('KYC level 50 or higher required');
    });
  });

  describe('getInvoice', () => {
    it('requests the invoice without a collectionAccount query when omitted', async () => {
      const mockHttp = createMockHttpClient({ pdfData: 'base64' });
      const api = new BuyApi(mockHttp);

      const result = await api.getInvoice(42);

      expect(mockHttp.request).toHaveBeenCalledTimes(1);
      expect(mockHttp.request).toHaveBeenCalledWith({ url: 'buy/paymentInfos/42/invoice', method: 'PUT' });
      expect(result).toEqual({ pdfData: 'base64' });
    });

    it('appends collectionAccount=true when the switch is set', async () => {
      const mockHttp = createMockHttpClient({ pdfData: 'base64' });
      const api = new BuyApi(mockHttp);

      const result = await api.getInvoice(42, true);

      expect(mockHttp.request).toHaveBeenCalledTimes(1);
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'buy/paymentInfos/42/invoice?collectionAccount=true',
        method: 'PUT',
      });
      expect(result).toEqual({ pdfData: 'base64' });
    });

    it('does not append a collectionAccount query when the switch is false', async () => {
      const mockHttp = createMockHttpClient({ pdfData: 'base64' });
      const api = new BuyApi(mockHttp);

      const result = await api.getInvoice(42, false);

      expect(mockHttp.request).toHaveBeenCalledTimes(1);
      expect(mockHttp.request).toHaveBeenCalledWith({ url: 'buy/paymentInfos/42/invoice', method: 'PUT' });
      expect(result).toEqual({ pdfData: 'base64' });
    });
  });

  describe('quote', () => {
    it('returns the LightningAddressRequired quote error as TransactionError.LIGHTNING_ADDRESS_REQUIRED', async () => {
      const mockHttp = createMockHttpClient({ isValid: false, error: 'LightningAddressRequired' });
      const api = new BuyApi(mockHttp);

      const result = await api.quote({ currency: {} as Fiat, asset: {} as Asset, amount: 100 });

      expect(mockHttp.request).toHaveBeenCalledWith(expect.objectContaining({ url: 'buy/quote', method: 'PUT' }));
      expect(result.isValid).toBe(false);
      expect(result.error).toBe(TransactionError.LIGHTNING_ADDRESS_REQUIRED);
    });
  });

  describe('createPaymentInfo', () => {
    it('forwards personalIbanProvider as its wire string literal to the HTTP client', async () => {
      const mockHttp = createMockHttpClient({} as Buy);
      const api = new BuyApi(mockHttp);

      const paymentInfo: BuyPaymentInfo = {
        currency: {} as Fiat,
        asset: {} as Asset,
        personalIbanProvider: PersonalIbanProvider.YAPEAL,
      };

      await api.createPaymentInfo(paymentInfo);

      expect(mockHttp.request).toHaveBeenCalledTimes(1);
      expect(mockHttp.request).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ personalIbanProvider: 'Yapeal' }),
        }),
      );
    });
  });
});

describe('PersonalIbanProvider', () => {
  it('pins the wire format of the enum values', () => {
    expect(PersonalIbanProvider.FRICK).toBe('Frick');
    expect(PersonalIbanProvider.YAPEAL).toBe('Yapeal');
  });
});
