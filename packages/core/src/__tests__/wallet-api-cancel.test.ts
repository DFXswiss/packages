import { DfxHttpClient } from '../client/DfxHttpClient';
import {
  WalletApi,
  WalletApiUrl,
  type WalletApiErrorCode,
  type WalletBitcoinCancellation,
  type WalletBitcoinCancellationState,
  type WalletBitcoinCancelPrepare,
  type WalletBitcoinOutgoing,
} from '../index';

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

// Imported through the package root, as a consumer does (CONTRIBUTING, "Adding or changing an API call").
describe('WalletApi cancellation of a sent Bitcoin payment (feature bitcoinCancel)', () => {
  const prepare: WalletBitcoinCancelPrepare = {
    prepareId: 'p',
    expiresAt: '2026-12-11T20:00:00.000Z',
    blockchain: 'BitcoinRegtest',
    replacesTxid: 'a'.repeat(64),
    psbt: 'cHNidP8=',
    txid: 'b'.repeat(64),
    refundAddress: 'bcrt1qown',
    refund: 99_608,
    fee: 392,
    feeRate: 4,
    vsize: 110,
    originalFee: 282,
    originalAmount: 40_000,
    totalInput: 100_000,
    inputs: [{ txid: 'c'.repeat(64), vout: 0, value: 100_000, address: 'bcrt1qown' }],
    outputs: [{ address: 'bcrt1qown', value: 99_608, kind: 'destination' }],
  };

  it('posts the cancel route of the payment with the explicit or stored wallet session, the txid encoded', async () => {
    expect(WalletApiUrl.bitcoinPrepareCancel('BitcoinRegtest', 'a/b')).toBe(
      'wallet/bitcoin/BitcoinRegtest/outgoing/a%2Fb/cancel',
    );
    const mock = createMockHttpClient(prepare);
    const api = new WalletApi(mock);
    await expect(api.bitcoinPrepareCancel('BitcoinRegtest', 'a'.repeat(64), 'explicit')).resolves.toEqual(prepare);
    expect(mock.request).toHaveBeenLastCalledWith({
      url: `wallet/bitcoin/BitcoinRegtest/outgoing/${'a'.repeat(64)}/cancel`,
      method: 'POST',
      token: 'explicit',
    });
    api.setSessionToken('stored');
    await api.bitcoinPrepareCancel('Bitcoin', 'x');
    expect(mock.request).toHaveBeenLastCalledWith({
      url: 'wallet/bitcoin/Bitcoin/outgoing/x/cancel',
      method: 'POST',
      token: 'stored',
    });
    await expect(api.bitcoinPrepareCancel('Bitcoin', '..')).rejects.toThrow('Path segment leaves wallet-api');
  });

  it('names the states, the outgoing fields and the codes of a cancellation', () => {
    const states: WalletBitcoinCancellationState[] = ['pending', 'cancelled', 'confirmedFirst', 'failed'];
    const cancellation: WalletBitcoinCancellation = { txid: 'b', state: 'failed', fee: 1, refund: 2, reason: 'r' };
    const row: WalletBitcoinOutgoing = {
      txid: 'a',
      prepareId: null,
      status: 'replaced',
      amount: 1,
      fee: 1,
      destination: 'd',
      createdAt: 'c',
      broadcastAt: null,
      confirmedAt: null,
      blockHeight: null,
      attempts: 1,
      reason: null,
      replacesTxid: null,
      cancellable: false,
      cancellation,
    };
    const codes: WalletApiErrorCode[] = [
      'PaymentNotFound',
      'PaymentConfirmed',
      'PaymentNotBroadcast',
      'PaymentNotCancellable',
      'CancelPending',
      'PaymentHasDescendants',
      'CancelNotAffordable',
      'PaymentCancelled',
    ];
    expect(states).toHaveLength(4);
    expect(row.cancellation?.state).toBe('failed');
    expect(codes).toHaveLength(8);
  });
});
