import { TransactionError, TransactionUrl } from '../index';

describe('transaction definitions', () => {
  it('builds the transaction routes', () => {
    expect(TransactionUrl.get).toBe('transaction');
    expect(TransactionUrl.single).toBe('transaction/single');
    expect(TransactionUrl.detail).toBe('transaction/detail');
    expect(TransactionUrl.csv).toBe('transaction/detail/csv');
    expect(TransactionUrl.unassigned).toBe('transaction/unassigned');
    expect(TransactionUrl.target).toBe('transaction/target');
    expect(TransactionUrl.refund(7)).toBe('transaction/7/refund');
    expect(TransactionUrl.bankRefund(7)).toBe('transaction/7/refund/bank');
    expect(TransactionUrl.setTarget(7)).toBe('transaction/7/target');
    expect(TransactionUrl.invoice(7)).toBe('transaction/7/invoice');
    expect(TransactionUrl.invoice('uid')).toBe('transaction/uid/invoice');
    expect(TransactionUrl.receipt(7)).toBe('transaction/7/receipt');
  });

  it('mirrors the quote error of a missing tax self-certification', () => {
    expect(TransactionError.TAX_RESIDENCE_REQUIRED).toBe('TaxResidenceRequired');
  });
});
