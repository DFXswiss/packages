import { useCallback, useMemo } from 'react';
import { useFiatContext } from '../contexts/fiat.context';
import {
  Buy,
  BuyUrl,
  BuyPaymentInfo,
  CreateVirtualIban,
  PdfDocument,
  SimulateBankPayment,
  VirtualIban,
} from '../definitions/buy';
import { Fiat } from '../definitions/fiat';
import { useApi } from './api.hook';

export interface BuyInterface {
  /**
   * The public buy quote (`PUT buy/quote`), sent without the session token: the price of the pair and amount with
   * the standard fee, independent of the signed-in account. It carries no payment details and confirms nothing.
   */
  quoteFor: (info: BuyPaymentInfo) => Promise<Buy>;
  receiveFor: (info: BuyPaymentInfo) => Promise<Buy>;
  /** Personal IBANs of the authenticated account, across all currencies. */
  getPersonalIbans: () => Promise<VirtualIban[]>;
  /**
   * Issues a personal IBAN for the authenticated account.
   *
   * Rejections - an insufficient KYC level, an unsupported currency - arrive as an ApiException,
   * never as a VirtualIban.
   */
  createPersonalIban: (data: CreateVirtualIban) => Promise<VirtualIban>;
  invoiceFor: (txId: number, collectionAccount?: boolean) => Promise<PdfDocument>;
  confirmFor: (txId: number) => Promise<void>;
  /** Simulates an incoming bank payment for a buy route (`PUT buy/:id/simulatePayment`; DEV, LOC, STG only). */
  simulatePaymentFor: (buyRouteId: number, payment: SimulateBankPayment) => Promise<void>;
  currencies?: Fiat[];
}

export function useBuy(): BuyInterface {
  const { call } = useApi();
  const { currencies } = useFiatContext();

  const quoteFor = useCallback(
    async (info: BuyPaymentInfo): Promise<Buy> => {
      return call<Buy>({ url: BuyUrl.quote, method: 'PUT', data: info, token: false });
    },
    [call],
  );

  const receiveFor = useCallback(
    async (info: BuyPaymentInfo): Promise<Buy> => {
      return call<Buy>({ url: BuyUrl.receive, method: 'PUT', data: info });
    },
    [call],
  );

  const getPersonalIbans = useCallback(async (): Promise<VirtualIban[]> => {
    return call<VirtualIban[]>({ url: BuyUrl.personalIban, method: 'GET' });
  }, [call]);

  const createPersonalIban = useCallback(
    async (data: CreateVirtualIban): Promise<VirtualIban> => {
      return call<VirtualIban>({ url: BuyUrl.personalIban, method: 'POST', data });
    },
    [call],
  );

  const invoiceFor = useCallback(
    async (txId: number, collectionAccount?: boolean): Promise<PdfDocument> =>
      call<PdfDocument>({
        url: collectionAccount ? `${BuyUrl.invoice(txId)}?collectionAccount=true` : BuyUrl.invoice(txId),
        method: 'PUT',
      }),
    [call],
  );

  const confirmFor = useCallback(
    async (txId: number): Promise<void> => {
      return call<void>({ url: BuyUrl.confirm(txId), method: 'PUT' });
    },
    [call],
  );

  const simulatePaymentFor = useCallback(
    async (buyRouteId: number, payment: SimulateBankPayment): Promise<void> => {
      return call<void>({ url: BuyUrl.simulatePayment(buyRouteId), method: 'PUT', data: payment });
    },
    [call],
  );

  return useMemo(
    () => ({
      quoteFor,
      receiveFor,
      getPersonalIbans,
      createPersonalIban,
      invoiceFor,
      confirmFor,
      simulatePaymentFor,
      currencies: currencies?.filter((c) => c.sellable || c.cardSellable || c.instantSellable),
    }),
    [
      quoteFor,
      receiveFor,
      getPersonalIbans,
      createPersonalIban,
      invoiceFor,
      confirmFor,
      simulatePaymentFor,
      currencies,
    ],
  );
}
