import { ClientPayment, ClientPaymentQuery, KycClientUrl } from '../definitions/kyc-client';
import { Utils } from '../utils';
import { DfxHttpClient } from './DfxHttpClient';

export class KycClientApi {
  constructor(private readonly http: DfxHttpClient) {}

  async getPayments(token: string, query?: ClientPaymentQuery): Promise<ClientPayment[]> {
    if (!token) throw new Error('No company token provided');

    const params = Utils.buildQuery({ from: query?.from, to: query?.to, limit: query?.limit });
    return this.http.request<ClientPayment[]>({
      url: `${KycClientUrl.payments}${params}`,
      method: 'GET',
      version: 'v2',
      token,
    });
  }
}
