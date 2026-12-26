import { useCallback, useMemo } from 'react';
import { ResponseType, useApi } from './api.hook';
import { Utils } from '../utils';
import {
  AssignPaymentLink,
  CreatePaymentLink,
  CreatePaymentLinkPayment,
  PaymentLink,
  PaymentLinkConfig,
  PaymentLinkHistory,
  PaymentLinkHistoryQuery,
  PaymentLinkInvoicePaymentQuery,
  PaymentLinkMerchantInfo,
  PaymentLinkPaymentQuery,
  PaymentLinkPayResponse,
  PaymentLinkPos,
  PaymentLinksUrl,
  PaymentRoute,
  PaymentRoutes,
  PaymentRoutesUrl,
  PaymentRouteType,
  PaymentStandard,
  PaymentStandardType,
  UpdatePaymentLink,
  UpdatePaymentLinkConfig,
} from '../definitions/route';
import { Sell } from '../definitions/sell';
import { CustomFile } from '../definitions/file';

export interface PaymentRoutesInterface {
  getPaymentRoutes: () => Promise<PaymentRoutes>;
  getPaymentLinks: (
    linkId?: string,
    externalLinkId?: string,
    externalPaymentId?: string,
  ) => Promise<PaymentLink | PaymentLink[]>;
  createPaymentLink: (request: CreatePaymentLink) => Promise<PaymentLink>;
  updatePaymentLink: (
    request: UpdatePaymentLink,
    linkId?: string,
    externalLinkId?: string,
    externalPaymentId?: string,
  ) => Promise<PaymentLink>;
  assignPaymentLink: (request: AssignPaymentLink, linkId?: string, externalLinkId?: string) => Promise<PaymentLink>;
  getUserPaymentLinksConfig: () => Promise<PaymentLinkConfig>;
  updateUserPaymentLinksConfig: (config: UpdatePaymentLinkConfig) => Promise<void>;
  createPaymentLinkPayment: (
    request: CreatePaymentLinkPayment,
    linkId?: string,
    externalLinkId?: string,
  ) => Promise<PaymentLink>;
  cancelPaymentLinkPayment: (
    linkId?: string,
    externalLinkId?: string,
    externalPaymentId?: string,
  ) => Promise<PaymentLink>;
  deletePaymentRoute: (id: number, type: PaymentRouteType) => Promise<PaymentRoute>;
  getPaymentRecipient: (route: string) => Promise<Sell>;
  getInvoicePayment: (params: PaymentLinkInvoicePaymentQuery) => Promise<PaymentLinkPayResponse>;
  getPaymentMerchantInfo: (route: string) => Promise<PaymentLinkMerchantInfo>;
  getPaymentStickers: (
    route: string,
    externalIds?: string,
    ids?: string,
    type?: string,
    mode?: string,
    language?: string,
  ) => Promise<CustomFile>;
  createPosLink: (linkId?: string, externalLinkId?: string, externalPaymentId?: string) => Promise<PaymentLinkPos>;
  /** The payment standards the API supports. Public - no session needed. */
  getPaymentStandards: () => Promise<PaymentStandard[]>;
  getPaymentStandard: (id: PaymentStandardType) => Promise<PaymentStandard>;
  /**
   * Long-polls until the payment changes (its status or, in multiple mode, its transaction count),
   * then returns the link with that payment. It also resolves on a timeout - read the returned status.
   */
  waitForPaymentLinkPayment: (query: PaymentLinkPaymentQuery) => Promise<PaymentLink>;
  confirmPaymentLinkPayment: (query: PaymentLinkPaymentQuery) => Promise<PaymentLink>;
  /**
   * Payment links with their payments within a period: the one link of `externalLinkId`, or, with a
   * session and no `externalLinkId`, every link of the account. With an access `key` the API needs
   * `externalLinkId`. Without `status` it returns completed payments only.
   */
  getPaymentLinkHistory: (query: PaymentLinkHistoryQuery) => Promise<PaymentLinkHistory[]>;
}

export function usePaymentRoutes(): PaymentRoutesInterface {
  const { call } = useApi();

  const getPaymentRoutes = useCallback(async (): Promise<PaymentRoutes> => {
    return call<PaymentRoutes>({ url: PaymentRoutesUrl.get, method: 'GET' });
  }, [call]);

  const getPaymentLinks = useCallback(
    async (
      linkId?: string,
      externalLinkId?: string,
      externalPaymentId?: string,
    ): Promise<PaymentLink | PaymentLink[]> => {
      const queryParams = Utils.buildQueryParams({ linkId, externalLinkId, externalPaymentId });

      return call<PaymentLink | PaymentLink[]>({
        url: `${PaymentLinksUrl.get}?${queryParams}`,
        method: 'GET',
      });
    },
    [call],
  );

  const createPaymentLink = useCallback(
    async (request: CreatePaymentLink): Promise<PaymentLink> => {
      return call({
        url: PaymentLinksUrl.create,
        method: 'POST',
        data: request,
      });
    },
    [call],
  );

  const updatePaymentLink = useCallback(
    async (
      request: UpdatePaymentLink,
      linkId?: string,
      externalLinkId?: string,
      externalPaymentId?: string,
    ): Promise<PaymentLink> => {
      const queryParams = Utils.buildQueryParams({ linkId, externalLinkId, externalPaymentId });

      return call<PaymentLink>({
        url: `${PaymentLinksUrl.update}?${queryParams}`,
        method: 'PUT',
        data: request,
      });
    },
    [call],
  );

  const assignPaymentLink = useCallback(
    async (request: AssignPaymentLink, linkId?: string, externalLinkId?: string): Promise<PaymentLink> => {
      const queryParams = Utils.buildQueryParams({ linkId, externalLinkId });

      return call<PaymentLink>({
        url: `${PaymentLinksUrl.assign}?${queryParams}`,
        method: 'PUT',
        data: request,
      });
    },
    [call],
  );

  const getUserPaymentLinksConfig = useCallback(async (): Promise<PaymentLinkConfig> => {
    return call<PaymentLinkConfig>({ url: PaymentLinksUrl.userPaymentLinksConfig, method: 'GET' });
  }, [call]);

  const updateUserPaymentLinksConfig = useCallback(
    async (config: UpdatePaymentLinkConfig): Promise<void> => {
      return call<void>({
        url: PaymentLinksUrl.userPaymentLinksConfig,
        method: 'PUT',
        data: config,
      });
    },
    [call],
  );

  const createPaymentLinkPayment = useCallback(
    async (request: CreatePaymentLinkPayment, linkId?: string, externalLinkId?: string): Promise<PaymentLink> => {
      const queryParams = Utils.buildQueryParams({ linkId, externalLinkId });

      return call<PaymentLink>({
        url: `${PaymentLinksUrl.payment}?${queryParams}`,
        method: 'POST',
        data: request,
      });
    },
    [call],
  );

  const cancelPaymentLinkPayment = useCallback(
    async (linkId?: string, externalLinkId?: string, externalPaymentId?: string): Promise<PaymentLink> => {
      const queryParams = Utils.buildQueryParams({ linkId, externalLinkId, externalPaymentId });

      return call<PaymentLink>({
        url: `${PaymentLinksUrl.payment}?${queryParams}`,
        method: 'DELETE',
      });
    },
    [call],
  );

  const deletePaymentRoute = useCallback(
    async (id: number, type: PaymentRouteType): Promise<PaymentRoute> => {
      return call<PaymentRoute>({ url: `${type}/${id}`, method: 'PUT', data: { active: false } });
    },
    [call],
  );

  const createPosLink = useCallback(
    async (linkId?: string, externalLinkId?: string, externalPaymentId?: string): Promise<PaymentLinkPos> => {
      const queryParams = Utils.buildQueryParams({ linkId, externalLinkId, externalPaymentId });

      return call<PaymentLinkPos>({ url: `${PaymentLinksUrl.pos}?${queryParams}`, method: 'PUT' });
    },
    [call],
  );

  const getPaymentRecipient = useCallback(
    async (route: string): Promise<Sell> => {
      return call<Sell>({
        url: PaymentLinksUrl.recipient(route),
        method: 'GET',
      });
    },
    [call],
  );

  const getInvoicePayment = useCallback(
    async (params: PaymentLinkInvoicePaymentQuery): Promise<PaymentLinkPayResponse> => {
      const query = Utils.buildQuery({ ...params });

      return call<PaymentLinkPayResponse>({
        url: `${PaymentLinksUrl.payment}${query}`,
        method: 'GET',
        token: false,
      });
    },
    [call],
  );

  const getPaymentMerchantInfo = useCallback(
    async (route: string): Promise<PaymentLinkMerchantInfo> => {
      const query = Utils.buildQuery({ route });

      return call<PaymentLinkMerchantInfo>({
        url: `${PaymentLinksUrl.merchant}${query}`,
        method: 'GET',
        token: false,
      });
    },
    [call],
  );

  const getPaymentStickers = useCallback(
    async (
      route: string,
      externalIds?: string,
      ids?: string,
      type?: string,
      mode?: string,
      language?: string,
    ): Promise<CustomFile> => {
      const params: Record<string, string> = { route };
      if (externalIds) params.externalIds = externalIds;
      if (ids) params.ids = ids;
      if (type) params.type = type;
      if (mode) params.mode = mode;
      if (language) params.lang = language;
      return call<CustomFile>({
        url: `${PaymentLinksUrl.stickers}?${new URLSearchParams(params).toString()}`,
        method: 'GET',
        responseType: ResponseType.BLOB,
      });
    },
    [call],
  );

  const getPaymentStandards = useCallback(async (): Promise<PaymentStandard[]> => {
    return call<PaymentStandard[]>({ url: PaymentLinksUrl.standard, method: 'GET', token: false });
  }, [call]);

  const getPaymentStandard = useCallback(
    async (id: PaymentStandardType): Promise<PaymentStandard> => {
      return call<PaymentStandard>({ url: PaymentLinksUrl.standardById(id), method: 'GET', token: false });
    },
    [call],
  );

  const waitForPaymentLinkPayment = useCallback(
    async (query: PaymentLinkPaymentQuery): Promise<PaymentLink> => {
      return call<PaymentLink>({
        url: `${PaymentLinksUrl.paymentWait}${Utils.buildQuery({ ...query })}`,
        method: 'GET',
      });
    },
    [call],
  );

  const confirmPaymentLinkPayment = useCallback(
    async (query: PaymentLinkPaymentQuery): Promise<PaymentLink> => {
      return call<PaymentLink>({
        url: `${PaymentLinksUrl.paymentConfirm}${Utils.buildQuery({ ...query })}`,
        method: 'PUT',
      });
    },
    [call],
  );

  const getPaymentLinkHistory = useCallback(
    async (query: PaymentLinkHistoryQuery): Promise<PaymentLinkHistory[]> => {
      return call<PaymentLinkHistory[]>({
        url: `${PaymentLinksUrl.history}${Utils.buildQuery({ ...query })}`,
        method: 'GET',
      });
    },
    [call],
  );

  return useMemo(
    () => ({
      getPaymentRoutes,
      getPaymentLinks,
      createPaymentLink,
      updatePaymentLink,
      assignPaymentLink,
      getUserPaymentLinksConfig,
      updateUserPaymentLinksConfig,
      createPaymentLinkPayment,
      cancelPaymentLinkPayment,
      deletePaymentRoute,
      getPaymentRecipient,
      getInvoicePayment,
      getPaymentMerchantInfo,
      getPaymentStickers,
      createPosLink,
      getPaymentStandards,
      getPaymentStandard,
      waitForPaymentLinkPayment,
      confirmPaymentLinkPayment,
      getPaymentLinkHistory,
    }),
    [
      getPaymentRoutes,
      getPaymentLinks,
      createPaymentLink,
      updatePaymentLink,
      assignPaymentLink,
      getUserPaymentLinksConfig,
      updateUserPaymentLinksConfig,
      createPaymentLinkPayment,
      cancelPaymentLinkPayment,
      deletePaymentRoute,
      getPaymentRecipient,
      getInvoicePayment,
      getPaymentMerchantInfo,
      getPaymentStickers,
      createPosLink,
      getPaymentStandards,
      getPaymentStandard,
      waitForPaymentLinkPayment,
      confirmPaymentLinkPayment,
      getPaymentLinkHistory,
    ],
  );
}
