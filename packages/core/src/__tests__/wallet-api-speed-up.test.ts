import { DfxHttpClient } from '../client/DfxHttpClient';
import {
  ApiException,
  WalletApi,
  WalletApiUrl,
  walletApiRefusal,
  type WalletApiErrorCode,
  type WalletBitcoinChildPaysForParentPrepare,
  type WalletBitcoinChildPaysForParentRequest,
  type WalletBitcoinHistoryEntry,
  type WalletBitcoinOutgoing,
  type WalletBitcoinReplacementKind,
  type WalletBitcoinSpeedUpPrepare,
  type WalletBitcoinSpeedUpPrepareBase,
  type WalletBitcoinSpeedUpRequest,
  type WalletBitcoinSpeedUpState,
} from '../index';

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

const TXID = 'a'.repeat(64);

const base: WalletBitcoinSpeedUpPrepareBase = {
  prepareId: 'p',
  expiresAt: '2026-12-15T03:00:00.000Z',
  blockchain: 'BitcoinRegtest',
  psbt: 'cHNidP8=',
  txid: 'b'.repeat(64),
  destination: 'bcrt1qdest',
  currentFee: 282,
  currentFeeRate: 2,
  fee: 1410,
  feeRate: 10,
  additionalFee: 1128,
  remaining: 59_000,
  vsize: 141,
  totalInput: 100_410,
  inputs: [{ txid: 'c'.repeat(64), vout: 0, value: 100_410, address: 'bcrt1qown' }],
  outputs: [{ address: 'bcrt1qdest', value: 40_000, kind: 'destination' }],
  feeRateLimits: { min: 1, max: 100 },
  originalTransactionHex: '02000000',
};

// Imported through the package root, as a consumer does (CONTRIBUTING, "Adding or changing an API call").
describe('WalletApi speed-up of an unconfirmed Bitcoin transaction (feature bitcoinSpeedUp)', () => {
  it('posts the outgoing speed-up of a payment with its request and the wallet session, the txid encoded', async () => {
    expect(WalletApiUrl.bitcoinPrepareSpeedUp('BitcoinRegtest', 'a/b')).toBe(
      'wallet/bitcoin/BitcoinRegtest/outgoing/a%2Fb/speed-up',
    );
    const prepare: WalletBitcoinSpeedUpPrepare = {
      ...base,
      kind: 'speedUp',
      replacesTxid: TXID,
      currentTxid: TXID,
      amount: 40_000,
      change: 59_000,
      changeAddress: 'bcrt1qown',
      changeAddedToFee: 0,
      addedInputs: 0,
      versionTransactionsHex: ['02000000'],
    };
    const mock = createMockHttpClient(prepare);
    const api = new WalletApi(mock);
    const request: WalletBitcoinSpeedUpRequest = { feeRateSatPerVb: 12.5, addresses: ['bcrt1qown'] };
    await expect(api.bitcoinPrepareSpeedUp('BitcoinRegtest', TXID, request, 'explicit')).resolves.toEqual(prepare);
    expect(mock.request).toHaveBeenLastCalledWith({
      url: `wallet/bitcoin/BitcoinRegtest/outgoing/${TXID}/speed-up`,
      method: 'POST',
      data: request,
      token: 'explicit',
    });
    api.setSessionToken('stored');
    await api.bitcoinPrepareSpeedUp('Bitcoin', 'x', { feeRateSatPerVb: 2 });
    expect(mock.request).toHaveBeenLastCalledWith({
      url: 'wallet/bitcoin/Bitcoin/outgoing/x/speed-up',
      method: 'POST',
      data: { feeRateSatPerVb: 2 },
      token: 'stored',
    });
    await expect(api.bitcoinPrepareSpeedUp('Bitcoin', '..', { feeRateSatPerVb: 2 })).rejects.toThrow(
      'Path segment leaves wallet-api',
    );
  });

  it('posts the incoming speed-up (child pays for parent) with its request and the wallet session', async () => {
    expect(WalletApiUrl.bitcoinPrepareChildPaysForParent('BitcoinRegtest', 'a/b')).toBe(
      'wallet/bitcoin/BitcoinRegtest/incoming/a%2Fb/speed-up',
    );
    const prepare: WalletBitcoinChildPaysForParentPrepare = {
      ...base,
      kind: 'childPaysForParent',
      parentTxid: TXID,
      amount: 59_000,
      packageFee: { fee: 600, ancestorCount: 1, ancestorVsize: 141 },
    };
    const mock = createMockHttpClient(prepare);
    const api = new WalletApi(mock);
    const request: WalletBitcoinChildPaysForParentRequest = { addresses: ['bcrt1qown'], feeRateSatPerVb: 5 };
    await expect(api.bitcoinPrepareChildPaysForParent('BitcoinRegtest', TXID, request, 'explicit')).resolves.toEqual(
      prepare,
    );
    expect(mock.request).toHaveBeenLastCalledWith({
      url: `wallet/bitcoin/BitcoinRegtest/incoming/${TXID}/speed-up`,
      method: 'POST',
      data: request,
      token: 'explicit',
    });
    await expect(api.bitcoinPrepareChildPaysForParent('Bitcoin', '.', request)).rejects.toThrow(
      'Path segment leaves wallet-api',
    );
  });

  it('names the state and kind of a row and the codes of a speed-up', () => {
    const speedUp: WalletBitcoinSpeedUpState = { possible: false, reason: 'PaymentAlreadyConfirmed' };
    const kinds: WalletBitcoinReplacementKind[] = ['cancel', 'speedUp'];
    const history: WalletBitcoinHistoryEntry = {
      txid: TXID,
      confirmed: false,
      height: null,
      time: null,
      confirmations: 0,
      netAmount: 1,
      fee: 1,
      direction: 'incoming',
      speedUp: { possible: true },
      replacementKind: null,
    };
    const row: WalletBitcoinOutgoing = {
      txid: TXID,
      prepareId: null,
      status: 'broadcast',
      amount: 1,
      fee: 1,
      destination: 'd',
      createdAt: 'c',
      broadcastAt: null,
      confirmedAt: null,
      blockHeight: null,
      attempts: 1,
      reason: null,
      speedUp,
      replacementKind: 'speedUp',
      currentTxid: TXID,
      parentTxid: null,
    };
    const codes: WalletApiErrorCode[] = [
      'SpeedUpNotPossible',
      'PaymentAlreadyConfirmed',
      'PaymentSpentOnward',
      'PaymentNotReplaceable',
      'FeeRateTooLow',
      'SpeedUpSendsEverything',
      'ParentNotFound',
      'ParentConfirmed',
      'ParentReplaced',
      'ParentIsOutgoingPayment',
      'OutputNotSpendable',
      'OutputAlreadySpent',
      'OutputBelowCost',
      'AncestryUnknown',
      'ParentFeeSufficient',
      'PaymentSpedUp',
      // The common answers of both speed-up routes, of the release of a prepare and of submit.
      'AddressesOfSeveralWallets',
      'PrepareAlreadySubmitted',
      'SubmitRateLimited',
      'PrepareExpired',
    ];
    expect([history.speedUp?.possible, row.speedUp?.reason, kinds]).toEqual([
      true,
      'PaymentAlreadyConfirmed',
      ['cancel', 'speedUp'],
    ]);
    expect(codes).toHaveLength(20);
  });

  it('reads `replacedBy` of PaymentSpedUp and `min` of FeeRateTooLow from a refusal', () => {
    const spedUp = new ApiException(
      409,
      'sped up',
      'PaymentSpedUp',
      undefined,
      false,
      undefined,
      'The payment was sped up.',
      undefined,
      undefined,
      'd'.repeat(64),
    );
    expect(walletApiRefusal(spedUp)).toEqual({
      statusCode: 409,
      code: 'PaymentSpedUp',
      userMessage: 'The payment was sped up.',
      retryable: false,
      replacedBy: 'd'.repeat(64),
    });
    // A `replacedBy` that is no text is not taken.
    const tooLow = {
      statusCode: 422,
      code: 'FeeRateTooLow',
      userMessage: 'Choose a higher fee rate.',
      retryable: false,
      min: 2.1,
      replacedBy: 42,
    };
    expect(walletApiRefusal(tooLow)).toEqual({
      statusCode: 422,
      code: 'FeeRateTooLow',
      userMessage: 'Choose a higher fee rate.',
      retryable: false,
      min: 2.1,
    });
  });
});
