import { Utils } from '@dfx.swiss/core';
import { useCallback, useMemo } from 'react';
import { AuthUrl, CompanyChallenge, SignIn } from '../definitions/auth';
import {
  ClientPayment,
  ClientPaymentQuery,
  KycClientUrl,
  PaymentSummary,
  PaymentSummaryQuery,
} from '../definitions/kyc-client';
import { useApi } from './api.hook';

export interface KycClientInterface {
  getCompanyChallenge: (address: string) => Promise<string>;
  signInCompany: (address: string, signature: string, key?: string) => Promise<SignIn>;
  getPayments: (token: string, query?: ClientPaymentQuery) => Promise<ClientPayment[]>;
  getPaymentSummary: (token: string, query: PaymentSummaryQuery) => Promise<PaymentSummary>;
}

export function useKycClient(): KycClientInterface {
  const { call } = useApi();

  const getCompanyChallenge = useCallback(
    async (address: string): Promise<string> => {
      const query = Utils.buildQuery({ address });
      return call<CompanyChallenge>({ url: `${AuthUrl.challenge}${query}`, method: 'GET', token: false }).then(
        (result) => result.challenge,
      );
    },
    [call],
  );

  const signInCompany = useCallback(
    (address: string, signature: string, key?: string) => {
      const data = { address, signature, ...(key === undefined ? {} : { key }) };
      return call<SignIn>({ url: AuthUrl.signIn, method: 'POST', data, token: false });
    },
    [call],
  );

  const getPayments = useCallback(
    async (token: string, query?: ClientPaymentQuery) => {
      if (!token) throw new Error('No company token provided');

      const params = Utils.buildQuery({ from: query?.from, to: query?.to, limit: query?.limit });
      return call<ClientPayment[]>({
        url: `${KycClientUrl.payments}${params}`,
        method: 'GET',
        version: 'v2',
        token,
        skipAuthHandling: true,
      });
    },
    [call],
  );

  const getPaymentSummary = useCallback(
    async (token: string, query: PaymentSummaryQuery) => {
      if (!token) throw new Error('No company token provided');

      const params = Utils.buildQuery({
        from: query.from,
        to: query.to,
        currency: query.currency,
        granularity: query.granularity,
      });
      return call<PaymentSummary>({
        url: `${KycClientUrl.paymentSummary}${params}`,
        method: 'GET',
        version: 'v2',
        token,
        skipAuthHandling: true,
      });
    },
    [call],
  );

  return useMemo(
    () => ({ getCompanyChallenge, signInCompany, getPayments, getPaymentSummary }),
    [getCompanyChallenge, signInCompany, getPayments, getPaymentSummary],
  );
}
