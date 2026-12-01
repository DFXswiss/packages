import { AssetApi } from '../client/AssetApi';
import { BankAccountApi } from '../client/BankAccountApi';
import { BankApi } from '../client/BankApi';
import { BuyApi } from '../client/BuyApi';
import { ChainApi } from '../client/ChainApi';
import { CountryApi } from '../client/CountryApi';
import { DfxHttpClient } from '../client/DfxHttpClient';
import { FiatApi } from '../client/FiatApi';
import { LanguageApi } from '../client/LanguageApi';
import { PaymentRoutesApi } from '../client/PaymentRoutesApi';
import { SellApi } from '../client/SellApi';
import { SettingsApi } from '../client/SettingsApi';
import { SwapApi } from '../client/SwapApi';
import { AssetCategory, AssetType } from '../definitions/asset';
import { ReceiveIbanStatus } from '../definitions/bank';
import { Blockchain } from '../definitions/blockchain';
import { SellAddressCheckResult } from '../definitions/sell';

// Pure type modules: imported so that they are loaded (and counted) even though they hold no runtime code.
import '../definitions/fees';
import '../definitions/file';
import '../definitions/jwt';
import '../definitions/price-step';
import '../definitions/session';

function createHttp(result: unknown = {}) {
  const request = jest.fn().mockResolvedValue(result);
  return { http: { request } as unknown as DfxHttpClient, request };
}

function lastConfig(request: jest.Mock): Record<string, unknown> {
  return request.mock.calls[request.mock.calls.length - 1][0];
}

describe('public list clients', () => {
  const cases: Array<[string, (http: DfxHttpClient) => Promise<unknown>, string]> = [
    ['CountryApi', (http) => new CountryApi(http).list(), 'country'],
    ['FiatApi', (http) => new FiatApi(http).list(), 'fiat'],
    ['LanguageApi', (http) => new LanguageApi(http).list(), 'language'],
    ['SettingsApi', (http) => new SettingsApi(http).getInfoBanner(), 'setting/infoBanner'],
    ['ChainApi', (http) => new ChainApi(http).list(), 'walletData/chains'],
    ['BankApi', (http) => new BankApi(http).list(), 'bank'],
    ['AssetApi', (http) => new AssetApi(http).list(), 'asset'],
  ];

  it.each(cases)('%s loads without a token', async (_name, run, url) => {
    const { http, request } = createHttp(['item']);
    await expect(run(http)).resolves.toEqual(['item']);
    expect(lastConfig(request)).toEqual({ url, method: 'GET', token: false });
  });
});

describe('AssetApi', () => {
  it('adds the blockchain filter and the private flag only when set', async () => {
    const { http, request } = createHttp([]);
    const api = new AssetApi(http);

    await api.list({ blockchains: [Blockchain.BITCOIN, Blockchain.SPARK], includePrivate: true });
    expect(lastConfig(request).url).toBe('asset?blockchains=Bitcoin,Spark&includePrivate=true');

    await api.list({ includePrivate: false });
    expect(lastConfig(request).url).toBe('asset');
  });

  it('exposes the asset enums', () => {
    expect(AssetType.COIN).toBe('Coin');
    expect(AssetCategory.PRIVATE).toBe('Private');
  });
});

describe('BankApi', () => {
  it('checks a receive IBAN with the session', async () => {
    const { http, request } = createHttp({ status: ReceiveIbanStatus.DFX_IBAN });
    await expect(new BankApi(http).checkReceiveIban('CH93')).resolves.toEqual({ status: 'DfxIban' });
    expect(lastConfig(request)).toEqual({ url: 'bank/receiveIban', method: 'PUT', data: { iban: 'CH93' } });
  });
});

describe('BankAccountApi', () => {
  it('lists, creates and updates bank accounts', async () => {
    const { http, request } = createHttp({});
    const api = new BankAccountApi(http);

    await api.list();
    expect(lastConfig(request)).toEqual({ url: 'bankAccount', method: 'GET' });

    await api.create({ iban: 'CH93', label: 'main' });
    expect(lastConfig(request)).toEqual({ url: 'bankAccount', method: 'POST', data: { iban: 'CH93', label: 'main' } });

    await api.update(7, { active: false });
    expect(lastConfig(request)).toEqual({ url: 'bankAccount/7', method: 'PUT', data: { active: false } });
  });
});

describe('PaymentRoutesApi', () => {
  it('loads the routes and deactivates one', async () => {
    const { http, request } = createHttp({});
    const api = new PaymentRoutesApi(http);

    await api.get();
    expect(lastConfig(request)).toEqual({ url: 'route', method: 'GET' });

    await api.deactivateRoute('sell', 3);
    expect(lastConfig(request)).toEqual({ url: 'sell/3', method: 'PUT', data: { active: false } });
  });
});

describe('BuyApi', () => {
  it('uses the buy routes', async () => {
    const { http, request } = createHttp({});
    const api = new BuyApi(http);
    const info = { amount: 10 } as never;

    await api.quote(info);
    expect(lastConfig(request)).toEqual({ url: 'buy/quote', method: 'PUT', data: info, token: false });

    await api.createPaymentInfo(info);
    expect(lastConfig(request)).toEqual({ url: 'buy/paymentInfos', method: 'PUT', data: info });

    await api.getPersonalIbans();
    expect(lastConfig(request)).toEqual({ url: 'buy/personalIban', method: 'GET' });

    await api.getInvoice(5);
    expect(lastConfig(request)).toEqual({ url: 'buy/paymentInfos/5/invoice', method: 'PUT' });

    await api.getInvoice(5, true);
    expect(lastConfig(request)).toEqual({ url: 'buy/paymentInfos/5/invoice?collectionAccount=true', method: 'PUT' });

    await api.confirm(6);
    expect(lastConfig(request)).toEqual({ url: 'buy/paymentInfos/6/confirm', method: 'PUT' });

    const payment = { amount: 100, currency: 'CHF', idempotencyKey: 'k' };
    await api.simulatePayment(8, payment);
    expect(lastConfig(request)).toEqual({ url: 'buy/8/simulatePayment', method: 'PUT', data: payment });
  });
});

describe('SellApi', () => {
  it('uses the sell routes', async () => {
    const { http, request } = createHttp({});
    const api = new SellApi(http);
    const info = { amount: 1 } as never;

    await api.quote(info);
    expect(lastConfig(request)).toEqual({ url: 'sell/quote', method: 'PUT', data: info, token: false });

    await api.createPaymentInfo(info);
    expect(lastConfig(request)).toEqual({ url: 'sell/paymentInfos', method: 'PUT', data: info });

    await api.createPaymentInfo(info, true);
    expect(lastConfig(request)).toEqual({ url: 'sell/paymentInfos?includeTx=true', method: 'PUT', data: info });

    const confirm = { signedTxHex: '00' } as never;
    await api.confirm(4, confirm);
    expect(lastConfig(request)).toEqual({ url: 'sell/paymentInfos/4/confirm', method: 'PUT', data: confirm });

    await api.simulatePayout(9);
    expect(lastConfig(request)).toEqual({ url: 'sell/9/simulatePayout', method: 'PUT' });

    await api.checkAddress(Blockchain.ETHEREUM);
    expect(lastConfig(request)).toEqual({ url: 'sell/address-check?blockchain=Ethereum', method: 'GET' });
    expect(SellAddressCheckResult.OK).toBe('Ok');
  });
});

describe('SwapApi', () => {
  it('uses the swap routes', async () => {
    const { http, request } = createHttp({});
    const api = new SwapApi(http);
    const info = { amount: 1 } as never;

    await api.quote(info);
    expect(lastConfig(request)).toEqual({ url: 'swap/quote', method: 'PUT', data: info, token: false });

    await api.createPaymentInfo(info);
    expect(lastConfig(request)).toEqual({ url: 'swap/paymentInfos', method: 'PUT', data: info });

    await api.createPaymentInfo(info, true);
    expect(lastConfig(request)).toEqual({ url: 'swap/paymentInfos?includeTx=true', method: 'PUT', data: info });

    const confirm = { txHash: '0x1' } as never;
    await api.confirm(2, confirm);
    expect(lastConfig(request)).toEqual({ url: 'swap/paymentInfos/2/confirm', method: 'PUT', data: confirm });
  });
});
