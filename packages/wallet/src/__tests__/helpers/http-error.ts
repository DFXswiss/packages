import { ApiException, DfxHttpClient } from '@dfx.swiss/core';

/** The error the real client makes of an answer with this HTTP status and this JSON body. */
export async function httpError(status: number, body: Record<string, unknown>): Promise<ApiException> {
  const answer = { ok: false, status, statusText: '', json: async () => body };
  const http = new DfxHttpClient({
    apiUrl: 'https://wallet-api.test/v1',
    fetchFn: (async () => answer) as unknown as typeof fetch,
  });
  const error: unknown = await http.request({ url: 'route', method: 'POST' }).catch((caught: unknown) => caught);
  if (!(error instanceof ApiException)) throw new Error('expected an ApiException');
  return error;
}
