// Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call"): a
// missing export fails these tests.
import {
  ApiException,
  DfxHttpClient,
  WALLET_EVM_NETWORK_IDS,
  WALLET_NETWORK_IDS,
  WalletApi,
  walletApiRefusal,
  WalletApiUrl,
  type WalletApiErrorCode,
  type WalletAssetValue,
  type WalletDestination,
  type WalletDestinationUnsupportedReason,
  type WalletEvmAccount,
  type WalletEvmAction,
  type WalletEvmBalance,
  type WalletEvmConfirmationBeginResponse,
  type WalletEvmFeeChoice,
  type WalletEvmFees,
  type WalletEvmFiat,
  type WalletEvmFiatValue,
  type WalletEvmGasPrice,
  type WalletEvmNetworkId,
  type WalletEvmPayment,
  type WalletEvmPaymentFee,
  type WalletEvmPaymentKind,
  type WalletEvmPaymentRefusal,
  type WalletEvmPaymentState,
  type WalletEvmPossible,
  type WalletEvmPrepareRequest,
  type WalletEvmSigning,
  type WalletEvmSpeedUpRequest,
  type WalletEvmSubmitRequest,
  type WalletEvmTransactionEntry,
  type WalletEvmTransactionKind,
  type WalletEvmTransactionPage,
  type WalletEvmTransactionsQuery,
  type WalletEvmUnsignedTransaction,
  type WalletHex,
  type WalletHistoryEntry,
  type WalletHistoryEvmPayment,
} from '../index';

const OWN: WalletHex = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const RECIPIENT: WalletHex = '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0';
const HASH: WalletHex = `0x${'ab'.repeat(32)}`;
const TIME = '2026-12-30T19:00:00.000Z';

const action: WalletEvmAction = { type: 'transfer', assetId: 'Polygon:POL', recipient: RECIPIENT, amount: '1000' };
const price: WalletEvmGasPrice = { type: 'eip1559', maxFeePerGas: '60000000000', maxPriorityFeePerGas: '25000000000' };
const transaction: WalletEvmUnsignedTransaction = {
  ...price,
  chainId: 900000137,
  nonce: 4,
  to: RECIPIENT,
  value: '1000',
  data: '0x',
  gasLimit: '21000',
};
const signing: WalletEvmSigning = { transaction, signingHash: HASH };
const fee: WalletEvmPaymentFee = { assetId: 'Polygon:POL', ceiling: '1260000000000000', l1DataFee: '0' };
const value: WalletEvmFiatValue = { amount: '1.00', fee: null };
const fiat: WalletEvmFiat = { chf: value, sourceTime: TIME, stale: false, testValue: true };
const possible: WalletEvmPossible = { possible: false, reason: 'PaymentNotBroadcast' };
const payment: WalletEvmPayment = {
  prepareId: 'p-1',
  network: 'Polygon',
  from: OWN,
  state: 'prepared',
  kind: 'payment',
  replaces: null,
  versionTransactions: [],
  action,
  signing,
  fee,
  fiat,
  speedUp: possible,
  cancel: possible,
  refusal: null,
  expiresAt: TIME,
  hash: null,
  confirmations: 0,
};

function setup(answer?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(answer));
  const api = new WalletApi({ request } as unknown as DfxHttpClient);
  api.setSessionToken('stored');
  return { api, request };
}

describe('the EVM networks', () => {
  it('are the six of the family, in the registry order and frozen', () => {
    const all: Record<WalletEvmNetworkId, true> = {
      Ethereum: true,
      BinanceSmartChain: true,
      Polygon: true,
      Arbitrum: true,
      Optimism: true,
      Base: true,
    };
    expect([...WALLET_EVM_NETWORK_IDS]).toEqual(Object.keys(all));
    expect(Object.isFrozen(WALLET_EVM_NETWORK_IDS)).toBe(true);
    expect(WALLET_NETWORK_IDS.filter((id) => id in all)).toEqual([...WALLET_EVM_NETWORK_IDS]);
  });
});

describe('WalletApi on the EVM networks', () => {
  type Call = [name: string, call: (api: WalletApi, token?: string) => Promise<unknown>, config: object];
  const prepare: WalletEvmPrepareRequest = {
    assetId: 'Polygon:POL',
    recipient: RECIPIENT,
    fee: 'normal',
    amount: '1000',
  };
  const everything: WalletEvmPrepareRequest = {
    assetId: 'Polygon:POL',
    recipient: OWN,
    fee: 'slow',
    max: true,
    allowOwnDestination: true,
  };
  const speedUp: WalletEvmSpeedUpRequest = { fee: 'fast' };
  const submit: WalletEvmSubmitRequest = {
    prepareId: 'p-1',
    transaction: '0x02',
    confirmation: { challengeId: 'c-1', signature: 's' },
  };
  const outcome: WalletEvmSubmitRequest = { prepareId: 'p-1' };
  const query: WalletEvmTransactionsQuery = { limit: 20, cursor: 'a+b', assetId: 'Polygon:USDC' };

  const calls: Call[] = [
    ['account', (api, t) => api.evmAccount('Polygon', t), { url: 'wallet/evm/Polygon/account', method: 'GET' }],
    [
      'the first page of the transactions',
      (api, t) => api.evmTransactions('Base', undefined, t),
      { url: 'wallet/evm/Base/transactions', method: 'GET' },
    ],
    [
      'a page of the transactions of one asset',
      (api, t) => api.evmTransactions('Polygon', query, t),
      { url: 'wallet/evm/Polygon/transactions?limit=20&cursor=a%2Bb&assetId=Polygon%3AUSDC', method: 'GET' },
    ],
    ['fees', (api, t) => api.evmFees('Arbitrum', t), { url: 'wallet/evm/Arbitrum/fees', method: 'GET' }],
    [
      'prepare of an amount',
      (api, t) => api.evmPrepare('Polygon', prepare, t),
      { url: 'wallet/evm/Polygon/prepare', method: 'POST', data: prepare },
    ],
    [
      'prepare of everything',
      (api, t) => api.evmPrepare('Polygon', everything, t),
      { url: 'wallet/evm/Polygon/prepare', method: 'POST', data: everything },
    ],
    [
      'the state of a payment',
      (api, t) => api.evmPayment('Polygon', 'p/1', t),
      { url: 'wallet/evm/Polygon/payments/p%2F1', method: 'GET' },
    ],
    [
      'the release of a prepared payment',
      (api, t) => api.evmCancelPrepare('Polygon', 'p-1', t),
      { url: 'wallet/evm/Polygon/prepare/p-1/cancel', method: 'POST' },
    ],
    [
      'the begin of the confirmation',
      (api, t) => api.evmConfirmBegin('Polygon', 'p-1', t),
      { url: 'wallet/evm/Polygon/prepare/p-1/confirm/begin', method: 'POST' },
    ],
    [
      'submit',
      (api, t) => api.evmSubmit('BinanceSmartChain', submit, t),
      { url: 'wallet/evm/BinanceSmartChain/submit', method: 'POST', data: submit },
    ],
    [
      'the outcome of a submit',
      (api, t) => api.evmSubmit('Ethereum', outcome, t),
      { url: 'wallet/evm/Ethereum/submit', method: 'POST', data: outcome },
    ],
    [
      'speed-up',
      (api, t) => api.evmPrepareSpeedUp('Polygon', 'p-1', speedUp, t),
      { url: 'wallet/evm/Polygon/payments/p-1/speed-up', method: 'POST', data: speedUp },
    ],
    [
      'cancel',
      (api, t) => api.evmPrepareCancel('Optimism', 'p-1', t),
      { url: 'wallet/evm/Optimism/payments/p-1/cancel', method: 'POST' },
    ],
  ];

  // No call needs a key: PRF, password and e-mail sessions send the same.
  it.each(calls)('sends %s with the explicit or the stored wallet session', async (_name, call, config) => {
    const { api, request } = setup(payment);
    await expect(call(api, 'explicit')).resolves.toBe(payment);
    expect(request).toHaveBeenLastCalledWith({ ...config, token: 'explicit' });
    await call(api);
    expect(request).toHaveBeenLastCalledWith({ ...config, token: 'stored' });
  });

  it('refuses a payment id that leaves the route, before anything is sent', async () => {
    const { api, request } = setup();
    const refused = 'Path segment leaves wallet-api';
    await expect(api.evmPayment('Polygon', '..')).rejects.toThrow(refused);
    await expect(api.evmCancelPrepare('Polygon', '..')).rejects.toThrow(refused);
    await expect(api.evmConfirmBegin('Polygon', '..')).rejects.toThrow(refused);
    await expect(api.evmPrepareSpeedUp('Polygon', '..', speedUp)).rejects.toThrow(refused);
    await expect(api.evmPrepareCancel('Polygon', '.')).rejects.toThrow(refused);
    await expect(api.evmAccount('..' as WalletEvmNetworkId)).rejects.toThrow(refused);
    expect(request).not.toHaveBeenCalled();
  });

  it('reads the value of an amount of any asset without a session', async () => {
    const answer: WalletAssetValue = {
      assetId: 'Polygon:POL',
      amount: '1000000000000000000',
      currency: 'chf',
      value: '0.42',
      sourceTime: TIME,
      stale: false,
      testValue: true,
    };
    const { api, request } = setup(answer);
    await expect(api.assetValue('Polygon:POL', 10n ** 18n, 'chf')).resolves.toBe(answer);
    const url = 'wallet/prices/value?assetId=Polygon%3APOL&amount=1000000000000000000&currency=chf';
    expect(request).toHaveBeenLastCalledWith({ url, method: 'GET', token: false });
    expect(WalletApiUrl.assetValue('Polygon:POL', '1000000000000000000', 'chf')).toBe(url);
  });
});

describe('the types of the EVM answers', () => {
  // Type-only names: a missing export or a field of another type fails the type check of this file.
  it('names every answer, state, kind and refusal', () => {
    const balance: WalletEvmBalance = { assetId: 'Polygon:POL', amount: '5' };
    const account: WalletEvmAccount = {
      network: 'Polygon',
      address: OWN,
      chainId: 900000137,
      syncedAt: null,
      complete: false,
      balances: [balance],
      outgoing: [payment],
      unresolved: false,
    };
    const kinds: Record<WalletEvmTransactionKind, true> = {
      native: true,
      internal: true,
      token: true,
      fee: true,
      adjustment: true,
    };
    const entry: WalletEvmTransactionEntry = {
      id: 't',
      hash: null,
      kind: 'adjustment',
      assetId: 'Polygon:POL',
      amount: '-5',
      counterparty: null,
      fee: null,
      time: TIME,
      confirmations: 0,
      success: true,
    };
    const page: WalletEvmTransactionPage = { entries: [entry], nextCursor: null, syncedAt: TIME, complete: true };
    const choices: WalletEvmFeeChoice[] = ['slow', 'normal', 'fast'];
    const legacy = { type: 'legacy' as const, gasPrice: '50000000', transferCost: '1050000000000' };
    const fees: WalletEvmFees = { slow: legacy, normal: legacy, fast: legacy, syncedAt: TIME };
    const states: Record<WalletEvmPaymentState, true> = {
      estimating: true,
      prepared: true,
      refused: true,
      queued: true,
      broadcast: true,
      confirmed: true,
      rejected: true,
      reverted: true,
      replaced: true,
      expired: true,
    };
    const paymentKinds: WalletEvmPaymentKind[] = ['payment', 'speedUp', 'cancel'];
    const refusals: WalletEvmPaymentRefusal[] = [
      { code: 'WouldRevert' },
      {
        code: 'InsufficientFundsForFee',
        assetId: 'Polygon:POL',
        required: '10',
        available: '4',
        missing: '6',
      },
    ];
    const own: WalletHistoryEvmPayment = { network: 'Polygon', prepareId: 'p-1', outcome: null };
    const history: Partial<WalletHistoryEntry> = { kind: 'adjustment', evm: own };
    const codes: WalletApiErrorCode[] = [
      'WalletNetworkDisabled',
      'EvmNetworkUnknown',
      'AddressNotRegistered',
      'AssetUnsupported',
      'NonceTaken',
      'AssetWithoutPrice',
    ];
    expect(account.outgoing[0].signing?.transaction.chainId).toBe(900000137);
    expect(page.entries[0].kind in kinds).toBe(true);
    expect(choices.every((choice) => fees[choice].type === 'legacy')).toBe(true);
    expect(Object.keys(states)).toHaveLength(10);
    expect(paymentKinds).toHaveLength(3);
    expect(refusals).toHaveLength(2);
    expect(history.evm?.outcome).toBeNull();
    expect(codes).toHaveLength(6);
  });
});

describe('the answers of the EVM payment routes', () => {
  it('name the address that has to sign', async () => {
    const { api, request } = setup(payment);
    const answer = await api.evmPayment('Polygon', 'p-1');
    expect(request).toHaveBeenLastCalledWith({
      url: 'wallet/evm/Polygon/payments/p-1',
      method: 'GET',
      token: 'stored',
    });
    // Required: a payment without it is no `WalletEvmPayment`.
    const from: WalletHex = answer.from;
    expect(from).toBe(OWN);
    const { from: _from, ...without } = payment;
    // @ts-expect-error `from` is required.
    const incomplete: WalletEvmPayment = without;
    expect(incomplete).not.toHaveProperty('from');
  });

  it('tell the two forms of a begun confirmation apart by their kind', async () => {
    const passkey: WalletEvmConfirmationBeginResponse = {
      kind: 'passkey',
      challenge: 'c',
      challengeId: 'c-1',
      prepareId: 'p-1',
      rpId: 'app.dfx.swiss',
      timeout: 60000,
      userVerification: 'required',
      allowCredentials: [{ id: 'k', type: 'public-key' }],
    };
    const password: WalletEvmConfirmationBeginResponse = {
      kind: 'password',
      challenge: 'c',
      challengeId: 'c-2',
      prepareId: 'p-1',
      keyParameters: {
        kdf: { name: 'argon2id', version: 19, memoryKiB: 65536, iterations: 3, parallelism: 1, salt: 's' },
        algorithm: 'Ed25519',
        keyInfo: 'dfx-wallet-email-confirm-v1',
      },
    };
    for (const begun of [passkey, password]) {
      const { api, request } = setup(begun);
      const answer = await api.evmConfirmBegin('Polygon', 'p-1');
      expect(request).toHaveBeenLastCalledWith({
        url: 'wallet/evm/Polygon/prepare/p-1/confirm/begin',
        method: 'POST',
        token: 'stored',
      });
      // Only an e-mail account's answer carries the key parameters, only a passkey's the WebAuthn options.
      const read =
        answer.kind === 'password'
          ? { key: answer.keyParameters?.keyInfo, rpId: undefined }
          : { key: answer.keyParameters, rpId: answer.rpId };
      expect(read).toEqual(
        begun.kind === 'password'
          ? { key: 'dfx-wallet-email-confirm-v1', rpId: undefined }
          : { key: undefined, rpId: 'app.dfx.swiss' },
      );
      expect(answer.challengeId).toBe(begun.challengeId);
    }

    const bound = { challenge: 'c', challengeId: 'c-1', prepareId: 'p-1' };
    // @ts-expect-error `kind` is required: wallet-api always sends it.
    const unnamed: WalletEvmConfirmationBeginResponse = bound;
    const keyed = { ...bound, kind: 'passkey' as const, keyParameters: password.keyParameters };
    // @ts-expect-error A passkey's answer has no key parameters.
    const mixed: WalletEvmConfirmationBeginResponse = keyed;
    // @ts-expect-error A passkey's answer names no end.
    const passkeyEnd: unknown = passkey.expiresAt;
    // @ts-expect-error An e-mail account's answer names no end.
    const passwordEnd: unknown = password.expiresAt;
    expect([unnamed, mixed]).toHaveLength(2);
    expect([passkeyEnd, passwordEnd]).toEqual([undefined, undefined]);
  });
});

describe('an EVM destination', () => {
  it('names the networks, and for ERC-681 the network, asset and amount', () => {
    const address: WalletDestination = {
      kind: 'evmAddress',
      family: 'evm',
      normalized: RECIPIENT,
      networks: ['Ethereum', 'Base'],
    };
    const request: WalletDestination = { ...address, network: 'Base', assetId: 'Base:ETH', amount: '1000' };
    expect(request.networks).toContain(request.network);
  });

  it('keeps the reason of a refusal', () => {
    // `hostNotAllowed`: a scan-to-pay host that is not listed; the others: EVM texts, in wallet-api's design only.
    const all: Record<WalletDestinationUnsupportedReason, true> = {
      hostNotAllowed: true,
      notAPayment: true,
      nameNotSupported: true,
      assetNotListed: true,
    };
    const reasons = Object.keys(all) as WalletDestinationUnsupportedReason[];
    expect(reasons).toHaveLength(4);
    for (const reason of reasons) {
      const error = Object.assign(
        new ApiException(400, 'x', 'DestinationUnsupported', undefined, false, undefined, 'Not possible.'),
        { reason },
      );
      expect(walletApiRefusal(error)).toEqual({
        statusCode: 400,
        code: 'DestinationUnsupported',
        userMessage: 'Not possible.',
        retryable: false,
        reason,
      });
    }
    const odd = { statusCode: 400, code: 'x', userMessage: 'y', retryable: false, reason: 7 };
    expect(walletApiRefusal(odd)).not.toHaveProperty('reason');
  });
});
