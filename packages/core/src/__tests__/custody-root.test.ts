import {
  CustodyAccessLevel,
  CustodyAddressType,
  CustodyOrderType,
  CustodyValueCurrency,
  DfxApiClient,
  LegacyCustodyAccountId,
} from '../index';
import type { CreateCustodyOrder, CustodyPdfQuery } from '../index';

type CustodyApi = DfxApiClient['custody'];

// Every custody call as a consumer reaches it: client.custody of a DfxApiClient from the package root, through the
// real HTTP client. Route, method, body and the token that goes out are checked per call.

const API = 'https://api.dfx.swiss/v1';
const order: CreateCustodyOrder = {
  type: CustodyOrderType.DEPOSIT,
  sourceAsset: 'EUR',
  targetAsset: 'ZCHF',
  sourceAmount: 1,
};
const pdf: CustodyPdfQuery = { currency: CustodyValueCurrency.CHF, date: new Date('2026-01-31T00:00:00.000Z') };
const pdfQuery = '?currency=CHF&date=2026-01-31T00%3A00%3A00.000Z';

type Case = [string, (custody: CustodyApi) => Promise<unknown>, string, string, unknown, string];

const cases: Case[] = [
  [
    'signup',
    (c) => c.signup({ addressType: CustodyAddressType.EVM }),
    'POST',
    'custody',
    { addressType: 'EVM' },
    'session',
  ],
  ['listAccounts', (c) => c.listAccounts(), 'GET', 'custody/account', undefined, 'session'],
  ['getAccount', (c) => c.getAccount(LegacyCustodyAccountId), 'GET', 'custody/account/legacy', undefined, 'session'],
  ['createAccount', (c) => c.createAccount({ title: 'Safe' }), 'POST', 'custody/account', { title: 'Safe' }, 'session'],
  ['updateAccount', (c) => c.updateAccount(7, { title: 'S' }), 'PUT', 'custody/account/7', { title: 'S' }, 'session'],
  ['getBalance', (c) => c.getBalance(), 'GET', 'custody', undefined, 'session'],
  ['getAccountBalance', (c) => c.getAccountBalance(7), 'GET', 'custody/account/7/balance', undefined, 'session'],
  ['getHistory', (c) => c.getHistory(), 'GET', 'custody/history', undefined, 'session'],
  ['getAccountHistory', (c) => c.getAccountHistory(7), 'GET', 'custody/account/7/history', undefined, 'session'],
  ['getOrders', (c) => c.getOrders(), 'GET', 'custody/order', undefined, 'session'],
  ['getAccountOrders', (c) => c.getAccountOrders(7), 'GET', 'custody/account/7/order', undefined, 'session'],
  ['createOrder', (c) => c.createOrder(order, 'custody'), 'POST', 'custody/order', order, 'custody'],
  [
    'createAccountOrder',
    (c) => c.createAccountOrder(7, order, 'custody'),
    'POST',
    'custody/account/7/order',
    order,
    'custody',
  ],
  ['confirmOrder', (c) => c.confirmOrder(42, 'custody'), 'POST', 'custody/order/42/confirm', undefined, 'custody'],
  ['getPdf', (c) => c.getPdf(pdf), 'GET', `custody/pdf${pdfQuery}`, undefined, 'session'],
  ['getAccountPdf', (c) => c.getAccountPdf(7, pdf), 'GET', `custody/account/7/pdf${pdfQuery}`, undefined, 'session'],
  ['listAccess', (c) => c.listAccess(3), 'GET', 'custody/account/3/access', undefined, 'session'],
  [
    'grantAccess',
    (c) => c.grantAccess(3, { mail: 'a@example.com', accessLevel: CustodyAccessLevel.READ }),
    'POST',
    'custody/account/3/access',
    { mail: 'a@example.com', accessLevel: 'Read' },
    'session',
  ],
  [
    'updateAccess',
    (c) => c.updateAccess(3, 9, { accessLevel: CustodyAccessLevel.WRITE }),
    'PUT',
    'custody/account/3/access/9',
    { accessLevel: 'Write' },
    'session',
  ],
  ['revokeAccess', (c) => c.revokeAccess(3, 9), 'DELETE', 'custody/account/3/access/9', undefined, 'session'],
  ['getInvitations', (c) => c.getInvitations(), 'GET', 'custody/account/invitation', undefined, 'session'],
  [
    'acceptInvitation',
    (c) => c.acceptInvitation(5),
    'PUT',
    'custody/account/invitation/5/accept',
    undefined,
    'session',
  ],
  ['declineInvitation', (c) => c.declineInvitation(6), 'DELETE', 'custody/account/invitation/6', undefined, 'session'],
  ['listSentInvitations', (c) => c.listSentInvitations(3), 'GET', 'custody/account/3/invitation', undefined, 'session'],
  [
    'withdrawInvitation',
    (c) => c.withdrawInvitation(3, 6),
    'DELETE',
    'custody/account/3/invitation/6',
    undefined,
    'session',
  ],
];

describe('client.custody through the package root', () => {
  it.each(cases)('%s', async (_name, run, method, path, body, token) => {
    const fetchFn = jest.fn().mockResolvedValue({ ok: true, status: 200, json: jest.fn().mockResolvedValue({}) });
    const client = new DfxApiClient({ apiUrl: API, fetchFn });
    client.setToken('session');

    await run(client.custody);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(`${API}/${path}`);
    expect(init.method).toBe(method);
    expect(init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(init.body === undefined ? undefined : JSON.parse(init.body)).toEqual(
      body === undefined ? undefined : JSON.parse(JSON.stringify(body)),
    );
  });
});
