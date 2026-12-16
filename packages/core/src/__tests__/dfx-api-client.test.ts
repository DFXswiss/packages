import { Blockchain, CustodyAccessLevel, DfxApiClient } from '../index';

describe('DfxApiClient', () => {
  it('talks to the production API when no URL is given', () => {
    const client = new DfxApiClient();

    expect(client.getApiUrl()).toBe('https://api.dfx.swiss/v1');
    expect(client.getBaseUrl()).toBe('https://api.dfx.swiss');
  });

  it('uses the configured URL and keeps the session token', () => {
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1' });

    client.setToken('session');

    expect(client.getApiUrl()).toBe('https://stg.api.dfx.swiss/v1');
    expect(client.getBaseUrl()).toBe('https://stg.api.dfx.swiss');
    expect(client.getToken()).toBe('session');
  });

  it('reaches the custody calls as client.custody with the configured URL and session', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 202, json: jest.fn().mockRejectedValue(new Error()) });
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });
    client.setToken('session');

    await expect(
      client.custody.grantAccess(3, { mail: 'a@example.com', accessLevel: CustodyAccessLevel.READ }),
    ).resolves.toBeUndefined();

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://stg.api.dfx.swiss/v1/custody/account/3/access');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer session');
  });

  it('reaches the blockchain helpers as client.blockchain with the configured URL and session', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: jest.fn().mockResolvedValue({ txHash: '0xdeadbeef' }) });
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });
    client.setToken('session');

    await expect(
      client.blockchain.broadcastTransaction({ blockchain: Blockchain.SOLANA, signedTransaction: 'signed' }),
    ).resolves.toEqual({ txHash: '0xdeadbeef' });

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://stg.api.dfx.swiss/v1/blockchain/broadcast');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer session');
    expect(JSON.parse(init.body)).toEqual({ blockchain: Blockchain.SOLANA, signedTransaction: 'signed' });
  });
});
