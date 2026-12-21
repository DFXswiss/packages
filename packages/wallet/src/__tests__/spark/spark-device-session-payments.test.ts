/**
 * `SparkDeviceSession.payments`: the history list of the wallet is wallet-api's answer of `GET spark/payments`,
 * handed on unchanged, with the paging of the route. The device derives nothing from it.
 */
import type { WalletSparkPayment, WalletSparkPayments } from '@dfx.swiss/core';
import { SparkDeviceSession } from '../../index';
import { fakeWalletApi } from './fake-signers';

const SENT: WalletSparkPayment = {
  id: '0193f0a1-7c5e-7d2a-9a41-5d3c6f0e8f2b',
  direction: 'out',
  kind: 'lightning',
  status: 'completed',
  amountSats: 2500,
  feeSats: 3,
  time: '2026-12-14T10:15:30.000Z',
  invoice: 'lnbc25u1pexample',
  address: null,
  description: 'tea',
};
const RECEIVED: WalletSparkPayment = {
  id: '0193f0a1-7c5e-7d2a-9a41-5d3c6f0e8f2c',
  direction: 'in',
  kind: 'spark',
  status: 'pending',
  amountSats: 1000,
  feeSats: 0,
  time: '2026-12-14T10:10:00.000Z',
  invoice: null,
  address: null,
  description: null,
};

function setup() {
  const api = fakeWalletApi();
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    token: 'tok',
  });
  return { api, session };
}

describe('SparkDeviceSession.payments', () => {
  it('answers the very answer of wallet-api: every payment unchanged and in its order', async () => {
    const { api, session } = setup();
    const answer: WalletSparkPayments = { payments: [SENT, RECEIVED] };
    api.sparkPayments.mockResolvedValue(answer);

    const result = await session.payments();

    expect(result).toBe(answer);
    expect(result.payments[0]).toBe(SENT);
    expect(result.payments[1]).toBe(RECEIVED);
    expect(JSON.stringify(result)).toBe(JSON.stringify({ payments: [SENT, RECEIVED] }));
  });

  it('passes the paging of the route on, with the wallet session, also while the session is not running', async () => {
    const { api, session } = setup();
    expect(session.sessionState.status).toBe('idle');

    await session.payments({ offset: 40, limit: 20 });
    expect(api.sparkPayments).toHaveBeenLastCalledWith({ offset: 40, limit: 20 }, 'tok');
    await session.payments();
    expect(api.sparkPayments).toHaveBeenLastCalledWith({}, 'tok');
  });

  it('passes a refusal of wallet-api on', async () => {
    const { api, session } = setup();
    const refusal = Object.assign(new Error('BadRequest'), { statusCode: 400, code: 'BadRequest' });
    api.sparkPayments.mockRejectedValue(refusal);

    await expect(session.payments({ offset: 10_001 })).rejects.toBe(refusal);
  });
});
