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

import {
  CustodyAccessLevel,
  CustodyAddressType,
  CustodyOrderType,
  CustodyValueCurrency,
  LegacyCustodyAccountId,
  useCustody,
} from '../index';
import type { CreateCustodyOrder, CustodyPdfQuery } from '../index';

function configs(): unknown[] {
  return mockCall.mock.calls.map((c: unknown[]) => c[0]);
}

const pdfQuery: CustodyPdfQuery = { currency: CustodyValueCurrency.CHF, date: new Date('2026-01-31T00:00:00.000Z') };
const pdfSuffix = 'currency=CHF&date=2026-01-31T00%3A00%3A00.000Z';

describe('useCustody', () => {
  beforeEach(() => {
    mockCall.mockReset().mockResolvedValue({});
  });

  it('signs up and returns the custody token', async () => {
    mockCall.mockResolvedValue({ accessToken: 'custody-token' });

    await expect(useCustody().signup({ addressType: CustodyAddressType.EVM })).resolves.toEqual({
      accessToken: 'custody-token',
    });
    expect(configs()).toEqual([{ url: 'custody', method: 'POST', data: { addressType: CustodyAddressType.EVM } }]);
  });

  it('manages accounts', async () => {
    const custody = useCustody();

    await custody.getAccounts();
    await custody.getAccount(LegacyCustodyAccountId);
    await custody.createAccount({ title: 'Safe' });
    await custody.updateAccount(7, { title: 'Safe 2' });

    expect(configs()).toEqual([
      { url: 'custody/account', method: 'GET' },
      { url: 'custody/account/legacy', method: 'GET' },
      { url: 'custody/account', method: 'POST', data: { title: 'Safe' } },
      { url: 'custody/account/7', method: 'PUT', data: { title: 'Safe 2' } },
    ]);
  });

  it('reads the own account and a specific account', async () => {
    const custody = useCustody();

    await custody.getBalance();
    await custody.getAccountBalance(7);
    await custody.getHistory();
    await custody.getAccountHistory(7);
    await custody.getOrders();
    await custody.getAccountOrders(LegacyCustodyAccountId);

    expect(configs()).toEqual([
      { url: 'custody', method: 'GET' },
      { url: 'custody/account/7/balance', method: 'GET' },
      { url: 'custody/history', method: 'GET' },
      { url: 'custody/account/7/history', method: 'GET' },
      { url: 'custody/order', method: 'GET' },
      { url: 'custody/account/legacy/order', method: 'GET' },
    ]);
  });

  it('creates and confirms orders with the custody token, not the session token', async () => {
    const custody = useCustody();
    const order: CreateCustodyOrder = {
      type: CustodyOrderType.WITHDRAWAL,
      sourceAsset: 'ZCHF',
      targetAsset: 'CHF',
      targetAmount: 5,
      targetIban: 'CH9300762011623852957',
    };

    await custody.createOrder(order, 'custody-token');
    await custody.createAccountOrder(7, order, 'custody-token');
    await custody.confirmOrder(42, 'custody-token');

    expect(configs()).toEqual([
      // skipAuthHandling: a 401 of the custody token must not be retried with the session token.
      { url: 'custody/order', method: 'POST', data: order, token: 'custody-token', skipAuthHandling: true },
      { url: 'custody/account/7/order', method: 'POST', data: order, token: 'custody-token', skipAuthHandling: true },
      { url: 'custody/order/42/confirm', method: 'POST', token: 'custody-token', skipAuthHandling: true },
    ]);
  });

  it('loads the PDF report of the own and of a specific account', async () => {
    const custody = useCustody();

    await custody.getPdf(pdfQuery);
    await custody.getAccountPdf(7, pdfQuery);

    expect(configs()).toEqual([
      { url: `custody/pdf?${pdfSuffix}`, method: 'GET' },
      { url: `custody/account/7/pdf?${pdfSuffix}`, method: 'GET' },
    ]);
  });

  it('lists, grants, changes and revokes access', async () => {
    const custody = useCustody();

    await custody.getAccess(3);
    await custody.grantAccess(LegacyCustodyAccountId, { mail: 'a@example.com', accessLevel: CustodyAccessLevel.READ });
    await custody.updateAccess(3, 9, { accessLevel: CustodyAccessLevel.WRITE });
    await custody.revokeAccess(3, 9);

    expect(configs()).toEqual([
      { url: 'custody/account/3/access', method: 'GET' },
      {
        url: 'custody/account/legacy/access',
        method: 'POST',
        data: { mail: 'a@example.com', accessLevel: CustodyAccessLevel.READ },
      },
      { url: 'custody/account/3/access/9', method: 'PUT', data: { accessLevel: CustodyAccessLevel.WRITE } },
      { url: 'custody/account/3/access/9', method: 'DELETE' },
    ]);
  });

  it('handles the invitations of the caller and of an account', async () => {
    const custody = useCustody();

    await custody.getInvitations();
    await custody.acceptInvitation(5);
    await custody.declineInvitation(6);
    await custody.getSentInvitations(3);
    await custody.withdrawInvitation(3, 6);

    expect(configs()).toEqual([
      { url: 'custody/account/invitation', method: 'GET' },
      { url: 'custody/account/invitation/5/accept', method: 'PUT' },
      { url: 'custody/account/invitation/6', method: 'DELETE' },
      { url: 'custody/account/3/invitation', method: 'GET' },
      { url: 'custody/account/3/invitation/6', method: 'DELETE' },
    ]);
  });
});
