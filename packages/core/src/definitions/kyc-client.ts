import { DetailTransaction } from './transaction';

export const KycClientUrl = {
  payments: 'kyc/client/payments',
};

export interface ClientPayment extends DetailTransaction {
  dfxReference: number;
}

export interface ClientPaymentQuery {
  from?: Date;
  to?: Date;
  limit?: number;
}
