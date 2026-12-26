import { DetailTransaction } from './transaction';

export const KycClientUrl = {
  payments: 'kyc/client/payments',
  paymentSummary: 'kyc/client/payments/summary',
};

export interface ClientPayment extends DetailTransaction {
  dfxReference: number;
}

export interface ClientPaymentQuery {
  from?: Date;
  to?: Date;
  limit?: number;
}

export type PaymentSummaryCurrency = 'CHF' | 'EUR' | 'USD';

export type PaymentSummaryDays = 30 | 90 | 365;

export type PaymentSummaryGranularity = 'day' | 'week' | 'month';

export interface PaymentSummaryQuery {
  days: PaymentSummaryDays;
  currency: PaymentSummaryCurrency;
  granularity: PaymentSummaryGranularity;
}

export interface PaymentSummaryBreakdown {
  key: string;
  volume: string;
  transactions: number;
  currency?: string;
}

export interface PaymentSummaryBucket {
  from: string;
  to: string;
  volume: {
    buy: string;
    sell: string;
    total: string;
  };
  transactions: {
    buy: number;
    sell: number;
    swap: number;
    total: number;
  };
}

export interface PaymentSummary {
  from: string;
  to: string;
  currency: PaymentSummaryCurrency;
  granularity: PaymentSummaryGranularity;
  volume: string;
  transactions: number;
  averageVolume: string;
  incompleteAmounts: number;
  assets: PaymentSummaryBreakdown[];
  fiats: PaymentSummaryBreakdown[];
  blockchains: PaymentSummaryBreakdown[];
  paymentMethods: PaymentSummaryBreakdown[];
  buckets: PaymentSummaryBucket[];
}
