import {
  DfxApiClient,
  RecommendationMethod,
  RecommendationStatus,
  RecommendationType,
  RecommendationUrl,
} from '../index';
import type { Recommendation } from '../index';

// The recommendation calls as a consumer reaches them: client.recommendation of a DfxApiClient from the package root,
// through the real HTTP client. Route, method, JSON body and the session token are checked per call.

const API = 'https://api.dfx.swiss/v1';

const recommendation: Recommendation = {
  id: 42,
  code: 'ABC123',
  status: RecommendationStatus.CREATED,
  type: RecommendationType.INVITATION,
  method: RecommendationMethod.MAIL,
  name: 'Alias',
};

/** A client with the session token set whose fetch answers `body`, or an empty body when `body` is undefined. */
function createClient(body?: unknown) {
  const json = body === undefined ? jest.fn().mockRejectedValue(new SyntaxError()) : jest.fn().mockResolvedValue(body);
  const fetchFn = jest.fn().mockResolvedValue({ ok: true, status: 200, json });
  const client = new DfxApiClient({ apiUrl: API, fetchFn });
  client.setToken('session');

  return { client, fetchFn };
}

function expectRequest(fetchFn: jest.Mock, method: string, path: string, data?: unknown) {
  expect(fetchFn).toHaveBeenCalledTimes(1);
  const [url, init] = fetchFn.mock.calls[0];
  expect(url).toBe(`${API}/${path}`);
  expect(init.method).toBe(method);
  expect(init.headers.Authorization).toBe('Bearer session');
  expect(init.body).toBe(data === undefined ? undefined : JSON.stringify(data));
}

describe('client.recommendation through the package root', () => {
  it('builds the confirm and reject routes from the id', () => {
    expect(RecommendationUrl.recommendation).toBe('recommendation');
    expect(RecommendationUrl.confirm(7)).toBe('recommendation/7/confirm');
    expect(RecommendationUrl.reject(7)).toBe('recommendation/7/reject');
  });

  it('accepts the wallet method the API reports for wallet invitations', () => {
    expect(RecommendationMethod.WALLET).toBe('Wallet');
  });

  it('lists the recommendations of the authenticated account', async () => {
    const { client, fetchFn } = createClient([recommendation]);

    await expect(client.recommendation.list()).resolves.toEqual([recommendation]);
    expectRequest(fetchFn, 'GET', 'recommendation');
  });

  it('posts alias and mail to the recommendation endpoint', async () => {
    const { client, fetchFn } = createClient(recommendation);
    const data = { recommendedAlias: 'Alias', recommendedMail: 'someone@example.com' };

    await expect(client.recommendation.create(data)).resolves.toEqual(recommendation);
    expectRequest(fetchFn, 'POST', 'recommendation', data);
  });

  it('sends the alias alone when no mail is given', async () => {
    const { client, fetchFn } = createClient(recommendation);

    await client.recommendation.create({ recommendedAlias: 'Alias' });
    expectRequest(fetchFn, 'POST', 'recommendation', { recommendedAlias: 'Alias' });
  });

  it('confirms by id', async () => {
    const { client, fetchFn } = createClient();

    await expect(client.recommendation.confirm(42)).resolves.toBeUndefined();
    expectRequest(fetchFn, 'PUT', 'recommendation/42/confirm');
  });

  it('rejects by id', async () => {
    const { client, fetchFn } = createClient();

    await expect(client.recommendation.reject(42)).resolves.toBeUndefined();
    expectRequest(fetchFn, 'PUT', 'recommendation/42/reject');
  });
});
