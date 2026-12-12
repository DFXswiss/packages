import { AssignPaymentLink, DfxApiClient } from '../index';

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Map([['content-type', 'application/json']]),
  } as unknown as Response;
}

describe('PaymentLinksApi assign', () => {
  it('sends the unique id of the blank link with the public name in the body of PUT paymentLink/assign', async () => {
    const link = { id: 7 };
    const fetchFn = jest.fn().mockResolvedValue(jsonResponse(link));
    const client = new DfxApiClient({ apiUrl: 'https://api.example.test/v1', fetchFn });
    const request: AssignPaymentLink = { uniqueId: 'pl_blank', publicName: 'shop' };

    await expect(client.paymentLinks.assign({ externalLinkId: 'shop-1' }, request)).resolves.toEqual(link);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example.test/v1/paymentLink/assign?externalLinkId=shop-1');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ uniqueId: 'pl_blank', publicName: 'shop' });
  });
});
