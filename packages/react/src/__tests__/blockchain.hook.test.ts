const mockCall = jest.fn();

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));

jest.mock('../hooks/api.hook', () => ({
  useApi: () => ({ call: mockCall }),
  ResponseType: { JSON: 'json', TEXT: 'text', BLOB: 'blob' },
}));

import { Blockchain, useBlockchain } from '../index';
import type { BroadcastTransaction, CreateBlockchainTransaction, GetBlockchainBalances } from '../index';

describe('useBlockchain', () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  it('reads the balances of an address and returns them as the API sends them', async () => {
    const balances = { balances: [{ assetId: 1, balance: 2.5 }] };
    mockCall.mockResolvedValue(balances);
    const request: GetBlockchainBalances = { address: '0xabc', blockchain: Blockchain.ETHEREUM, assetIds: [1] };

    await expect(useBlockchain().getBalances(request)).resolves.toBe(balances);
    expect(mockCall).toHaveBeenCalledWith({ url: 'blockchain/balances', method: 'POST', data: request });
  });

  it('builds an unsigned transaction', async () => {
    mockCall.mockResolvedValue({ rawTransaction: 'AAA=', encoding: 'base64' });
    const request: CreateBlockchainTransaction = {
      blockchain: Blockchain.SOLANA,
      fromAddress: 'from',
      toAddress: 'to',
      amount: 1,
    };

    await useBlockchain().createTransaction(request);
    expect(mockCall).toHaveBeenCalledWith({ url: 'blockchain/transaction', method: 'POST', data: request });
  });

  it('broadcasts a signed transaction', async () => {
    mockCall.mockResolvedValue({ txHash: '0xdeadbeef' });
    const request: BroadcastTransaction = { blockchain: Blockchain.TRON, signedTransaction: 'signed' };

    await expect(useBlockchain().broadcastTransaction(request)).resolves.toEqual({ txHash: '0xdeadbeef' });
    expect(mockCall).toHaveBeenCalledWith({ url: 'blockchain/broadcast', method: 'POST', data: request });
  });

  it('passes API errors through', async () => {
    const error = { statusCode: 400, message: 'Unsupported blockchain' };
    mockCall.mockRejectedValue(error);

    await expect(
      useBlockchain().createTransaction({
        blockchain: Blockchain.BITCOIN,
        fromAddress: 'a',
        toAddress: 'b',
        amount: 1,
      }),
    ).rejects.toBe(error);
  });
});
