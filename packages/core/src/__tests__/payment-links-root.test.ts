import { DfxApiClient, PaymentLinkPaymentStatus, PaymentStandardType } from '../index';

// The pay flow calls as a consumer reaches them: client.paymentLinks of a DfxApiClient from the package root, through
// the real HTTP client. Route, method and whether the session token goes out are checked per call.

type PaymentLinksApi = DfxApiClient['paymentLinks'];
type Case = [string, (api: PaymentLinksApi) => Promise<unknown>, string, string, boolean];

const API = 'https://api.dfx.swiss/v1';

const cases: Case[] = [
  ['getStandards', (a) => a.getStandards(), 'GET', 'paymentLink/standard', false],
  [
    'getStandard',
    (a) => a.getStandard(PaymentStandardType.PAY_TO_ADDRESS),
    'GET',
    'paymentLink/standard/PayToAddress',
    false,
  ],
  ['waitForPayment', (a) => a.waitForPayment({ linkId: '7' }), 'GET', 'paymentLink/payment/wait?linkId=7', true],
  [
    'confirmPayment',
    (a) => a.confirmPayment({ externalPaymentId: 'p1', key: 'k' }),
    'PUT',
    'paymentLink/payment/confirm?externalPaymentId=p1&key=k',
    true,
  ],
  [
    'getHistory',
    (a) => a.getHistory({ externalLinkId: 'ext1', status: [PaymentLinkPaymentStatus.PENDING] }),
    'GET',
    'paymentLink/history?externalLinkId=ext1&status=Pending',
    true,
  ],
  [
    'getInvoicePayment',
    (a) => a.getInvoicePayment({ route: 'shop', message: 'inv/1', amount: '5' }),
    'GET',
    'paymentLink/payment?route=shop&message=inv%2F1&amount=5',
    false,
  ],
];

describe('client.paymentLinks pay flow through the package root', () => {
  it.each(cases)('%s', async (_name, run, method, path, withSession) => {
    const fetchFn = jest.fn().mockResolvedValue({ ok: true, status: 200, json: jest.fn().mockResolvedValue({}) });
    const client = new DfxApiClient({ apiUrl: API, fetchFn });
    client.setToken('session');

    await run(client.paymentLinks);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(`${API}/${path}`);
    expect(init.method).toBe(method);
    expect(init.headers.Authorization).toBe(withSession ? 'Bearer session' : undefined);
  });
});
