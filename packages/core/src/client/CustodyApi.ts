import { PdfDocument } from '../definitions/buy';
import {
  CreateCustodyAccount,
  CreateCustodyAccountAccess,
  CreateCustodyOrder,
  CustodyAccount,
  CustodyAccountAccess,
  CustodyAccountId,
  CustodyAccountInvitation,
  CustodyAccountSentInvitation,
  CustodyAuth,
  CustodyBalance,
  CustodyHistory,
  CustodyOrder,
  CustodyOrderHistory,
  CustodyPdfQuery,
  CustodySignup,
  CustodyUrl,
  PersistedCustodyAccountId,
  UpdateCustodyAccount,
  UpdateCustodyAccountAccess,
} from '../definitions/custody';
import { Utils } from '../utils';
import { DfxHttpClient } from './DfxHttpClient';

export class CustodyApi {
  constructor(private readonly http: DfxHttpClient) {}

  /**
   * Signs the account up for custody and returns a custody access token.
   *
   * That token addresses the custody address, not the address the caller signed in with. Order
   * calls need it; keep it next to the session token rather than replacing it.
   */
  async signup(data: CustodySignup): Promise<CustodyAuth> {
    return this.http.request<CustodyAuth>({ url: CustodyUrl.signup, method: 'POST', data });
  }

  /** Custody accounts the caller owns or has been granted access to, including the legacy one. */
  async listAccounts(): Promise<CustodyAccount[]> {
    return this.http.request<CustodyAccount[]>({ url: CustodyUrl.account, method: 'GET' });
  }

  async getAccount(id: CustodyAccountId): Promise<CustodyAccount> {
    return this.http.request<CustodyAccount>({ url: CustodyUrl.accountById(id), method: 'GET' });
  }

  async createAccount(data: CreateCustodyAccount): Promise<CustodyAccount> {
    return this.http.request<CustodyAccount>({ url: CustodyUrl.account, method: 'POST', data });
  }

  /** The legacy account cannot be renamed - it has no row to rename. */
  async updateAccount(id: PersistedCustodyAccountId, data: UpdateCustodyAccount): Promise<CustodyAccount> {
    return this.http.request<CustodyAccount>({ url: CustodyUrl.accountById(id), method: 'PUT', data });
  }

  /** Balances of the caller's own custody account. For a specific account use getAccountBalance. */
  async getBalance(): Promise<CustodyBalance> {
    return this.http.request<CustodyBalance>({ url: CustodyUrl.balance, method: 'GET' });
  }

  async getAccountBalance(id: CustodyAccountId): Promise<CustodyBalance> {
    return this.http.request<CustodyBalance>({ url: CustodyUrl.accountBalance(id), method: 'GET' });
  }

  async getHistory(): Promise<CustodyHistory> {
    return this.http.request<CustodyHistory>({ url: CustodyUrl.history, method: 'GET' });
  }

  async getAccountHistory(id: CustodyAccountId): Promise<CustodyHistory> {
    return this.http.request<CustodyHistory>({ url: CustodyUrl.accountHistory(id), method: 'GET' });
  }

  async getOrders(): Promise<CustodyOrderHistory[]> {
    return this.http.request<CustodyOrderHistory[]>({ url: CustodyUrl.order, method: 'GET' });
  }

  async getAccountOrders(id: CustodyAccountId): Promise<CustodyOrderHistory[]> {
    return this.http.request<CustodyOrderHistory[]>({ url: CustodyUrl.accountOrder(id), method: 'GET' });
  }

  /**
   * Quotes an order and reserves it. Nothing moves until the order is confirmed.
   *
   * The custody token from signup is required, not the session token. It is not optional on
   * purpose: leaving it out would send the session token instead and fail on the API side.
   */
  async createOrder(data: CreateCustodyOrder, token: string): Promise<CustodyOrder> {
    return this.http.request<CustodyOrder>({ url: CustodyUrl.order, method: 'POST', data, token });
  }

  /**
   * Quotes an order on a specific account the caller owns or holds write access to, booked against
   * that account rather than the caller's own Safe. Takes a persisted id only - for the legacy account
   * use createOrder. Requires the custody token, like createOrder.
   */
  async createAccountOrder(
    id: PersistedCustodyAccountId,
    data: CreateCustodyOrder,
    token: string,
  ): Promise<CustodyOrder> {
    return this.http.request<CustodyOrder>({ url: CustodyUrl.accountOrder(id), method: 'POST', data, token });
  }

  /** Confirms a quoted order. Requires the custody token, like createOrder. */
  async confirmOrder(orderId: number, token: string): Promise<void> {
    return this.http.request<void>({ url: CustodyUrl.confirmOrder(orderId), method: 'POST', token });
  }

  /** Balance report of the caller's own custody account, as a base64 encoded PDF. */
  async getPdf(params: CustodyPdfQuery): Promise<PdfDocument> {
    const query = Utils.buildQuery({ ...params });
    return this.http.request<PdfDocument>({ url: `${CustodyUrl.pdf}${query}`, method: 'GET' });
  }

  async getAccountPdf(id: CustodyAccountId, params: CustodyPdfQuery): Promise<PdfDocument> {
    const query = Utils.buildQuery({ ...params });
    return this.http.request<PdfDocument>({ url: `${CustodyUrl.accountPdf(id)}${query}`, method: 'GET' });
  }

  async listAccess(id: PersistedCustodyAccountId): Promise<CustodyAccountAccess[]> {
    return this.http.request<CustodyAccountAccess[]>({ url: CustodyUrl.accountAccess(id), method: 'GET' });
  }

  /**
   * Invites the person behind the e-mail address to an account. Nothing is granted until the recipient
   * accepts the invitation (acceptInvitation); the API answers the same, with no body, whether the
   * address is registered or not. Unlike the other access calls, this one also takes the legacy marker.
   */
  async grantAccess(id: CustodyAccountId, data: CreateCustodyAccountAccess): Promise<void> {
    return this.http.request<void>({ url: CustodyUrl.accountAccess(id), method: 'POST', data });
  }

  async updateAccess(
    id: PersistedCustodyAccountId,
    accessId: number,
    data: UpdateCustodyAccountAccess,
  ): Promise<CustodyAccountAccess> {
    return this.http.request<CustodyAccountAccess>({
      url: CustodyUrl.accountAccessById(id, accessId),
      method: 'PUT',
      data,
    });
  }

  async revokeAccess(id: PersistedCustodyAccountId, accessId: number): Promise<void> {
    return this.http.request<void>({ url: CustodyUrl.accountAccessById(id, accessId), method: 'DELETE' });
  }

  /** Open access invitations addressed to the caller. */
  async getInvitations(): Promise<CustodyAccountInvitation[]> {
    return this.http.request<CustodyAccountInvitation[]>({ url: CustodyUrl.invitation, method: 'GET' });
  }

  /** Accepts an invitation and returns the account the caller now has access to. */
  async acceptInvitation(invitationId: number): Promise<CustodyAccount> {
    return this.http.request<CustodyAccount>({ url: CustodyUrl.acceptInvitation(invitationId), method: 'PUT' });
  }

  async declineInvitation(invitationId: number): Promise<void> {
    return this.http.request<void>({ url: CustodyUrl.invitationById(invitationId), method: 'DELETE' });
  }

  /** Open invitations the account has sent. */
  async listSentInvitations(id: PersistedCustodyAccountId): Promise<CustodyAccountSentInvitation[]> {
    return this.http.request<CustodyAccountSentInvitation[]>({ url: CustodyUrl.accountInvitation(id), method: 'GET' });
  }

  async withdrawInvitation(id: PersistedCustodyAccountId, invitationId: number): Promise<void> {
    return this.http.request<void>({
      url: CustodyUrl.accountInvitationById(id, invitationId),
      method: 'DELETE',
    });
  }
}
