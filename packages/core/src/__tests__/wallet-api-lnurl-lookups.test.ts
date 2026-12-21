import { DfxHttpClient } from '../client/DfxHttpClient';
import {
  WalletApi,
  WalletApiUrl,
  type SparkWalletLnurlShown,
  type SparkWalletSendRequest,
  type WalletLnurlCreateLookupRequest,
  type WalletLnurlLookup,
  type WalletLnurlLookupStatus,
  type WalletLnurlOffer,
  type WalletLnurlOfferInvoice,
  type WalletSparkCreateSendRequest,
  type WalletSparkSendLnurl,
} from '../index';

// Through the package root (CONTRIBUTING, "Adding or changing an API call"): the LNURL lookups of scan to pay and the
// Spark send of a lookup.

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

function lastCall(mock: ReturnType<typeof createMockHttpClient>) {
  const calls = mock.request.mock.calls;
  return calls[calls.length - 1][0];
}

const ID = '0193002d-0000-7000-8000-0000000000b1';

const INVOICE: WalletLnurlOfferInvoice = {
  bolt11: 'lnbc1example',
  amountMsat: 5_742_000,
  amountSats: 5742,
  expiresAt: '2026-12-16T12:00:00.000Z',
  paymentHash: '11'.repeat(32),
  descriptionHash: '22'.repeat(32),
};

const OFFER: WalletLnurlOffer = {
  kind: 'openCryptoPay',
  link: 'https://api.dfx.swiss/v1/lnurlp/pl_1',
  host: 'api.dfx.swiss',
  linkId: 'pl_1',
  callback: 'https://api.dfx.swiss/v1/lnurlp/cb/pl_1',
  metadata: '[["text/plain","Shop - CHF 4.5"]]',
  description: 'Shop - CHF 4.5',
  merchant: { displayName: 'Shop' },
  minSendableMsat: 5_742_000,
  maxSendableMsat: 5_742_000,
  quote: { id: 'plq_1', expiresAt: '2026-12-16T11:55:00.000Z' },
  fiat: { asset: 'CHF', amount: 4.5 },
  invoice: INVOICE,
  expiresAt: '2026-12-16T11:55:00.000Z',
};

const STATUS: WalletLnurlLookupStatus = 'invoice';

const LOOKUP: WalletLnurlLookup = {
  id: ID,
  kind: 'lnurlPay',
  target: OFFER.link,
  address: null,
  amountSats: null,
  seenAmountSats: null,
  status: STATUS,
  errorCode: null,
  offer: OFFER,
  requestedAt: '2026-12-16T11:50:00.000Z',
  resolvedAt: '2026-12-16T11:50:01.000Z',
};

describe('the LNURL lookups of scan to pay', () => {
  it('writes a lookup of what was scanned, with the amounts the user gave', async () => {
    const mock = createMockHttpClient(LOOKUP);
    const request: WalletLnurlCreateLookupRequest = { input: 'LNURL1XYZ', amountSats: 5742, seenAmountSats: 5742 };
    await expect(new WalletApi(mock).lnurlCreateLookup(request, 'token')).resolves.toEqual(LOOKUP);
    expect(lastCall(mock)).toEqual({ url: 'wallet/lnurl/lookups', method: 'POST', data: request, token: 'token' });
  });

  it('reads a lookup, waiting while it is pending when asked to', async () => {
    const mock = createMockHttpClient(LOOKUP);
    const api = new WalletApi(mock);
    await expect(api.lnurlLookup(ID)).resolves.toEqual(LOOKUP);
    expect(lastCall(mock)).toMatchObject({ url: `wallet/lnurl/lookups/${ID}`, method: 'GET' });
    await api.lnurlLookup(ID, { waitSeconds: 20 }, 'token');
    expect(lastCall(mock)).toEqual({ url: `wallet/lnurl/lookups/${ID}?waitSeconds=20`, method: 'GET', token: 'token' });
    await api.lnurlLookup(ID, { waitSeconds: 0 });
    expect(lastCall(mock).url).toBe(`wallet/lnurl/lookups/${ID}?waitSeconds=0`);
    expect(WalletApiUrl.lnurlLookup('a b')).toBe('wallet/lnurl/lookups/a%20b');
    await expect(api.lnurlLookup('..')).rejects.toThrow('Path segment leaves wallet-api');
  });

  it('renews a lookup at the route of its id, without a body', async () => {
    const mock = createMockHttpClient(LOOKUP);
    await expect(new WalletApi(mock).lnurlRenewLookup(ID, 'token')).resolves.toEqual(LOOKUP);
    expect(lastCall(mock)).toEqual({ url: `wallet/lnurl/lookups/${ID}/renew`, method: 'POST', token: 'token' });
    expect(WalletApiUrl.lnurlLookupRenew('a/b')).toBe('wallet/lnurl/lookups/a%2Fb/renew');
  });

  it('creates a Spark send of a lookup with its id instead of a destination', async () => {
    const lnurl: WalletSparkSendLnurl = { lookupId: ID, offer: OFFER };
    const mock = createMockHttpClient({ id: 's-1', lnurl });
    const request: WalletSparkCreateSendRequest = { lookupId: ID, clientRequestId: ID };
    await expect(new WalletApi(mock).sparkCreateSend(request, 'token')).resolves.toEqual({ id: 's-1', lnurl });
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/send', method: 'POST', data: request, token: 'token' });
  });

  it('describes the send request of a lookup and what the device shows of it', () => {
    const request: SparkWalletSendRequest = { lookupId: ID, scanned: 'LNURL1XYZ' };
    const shown: SparkWalletLnurlShown = {
      lookupId: ID,
      kind: 'openCryptoPay',
      description: OFFER.description,
      merchant: { displayName: 'Shop' },
      fiat: { asset: 'CHF', amount: 4.5 },
      host: OFFER.host,
      amountSats: 5742,
      paymentHash: INVOICE.paymentHash,
      expiresAt: OFFER.expiresAt as string,
    };
    expect(request.destination).toBeUndefined();
    expect(shown.amountSats).toBe(INVOICE.amountSats);
  });
});
