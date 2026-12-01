import type {
  SdkClaimDepositResponse,
  SdkInputType,
  SdkLightningAddressInfo,
  SdkLnurlPayRequestDetails,
  SdkPayment,
} from '../../spark/sdk-types';
import {
  feeOf,
  newIdempotencyKey,
  onchainQuotes,
  PreparedSend,
  preparedFromResponse,
  SendTarget,
  SPARK_BOLT11_COMPLETION_TIMEOUT_SECS,
  SPARK_HISTORY_LIMIT,
  SPARK_STORAGE_PREFIX,
  SparkSdk,
  targetFromParsed,
  toSats,
  toSparkDeposit,
  toWalletPayment,
} from '../../spark/spark-sdk';
import { WalletError } from '../../util/errors';
import {
  bolt11PrepareResponse,
  fakeInstance,
  fakeLoader,
  fakeModule,
  FakeSdkInstance,
  KAT_IDENTITY,
  KAT_MNEMONIC,
  katKeys,
  onchainPrepareResponse,
  OTHER_IDENTITY,
  sdkPayment,
  sparkPrepareResponse,
} from './fake-breez';

const NOW = 1_700_000_000_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOGIN_TEXT =
  'By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address._Your_ID:_spark1abc';

const PAY_REQUEST: SdkLnurlPayRequestDetails = {
  callback: 'https://ln.example/lnurlp/alice/callback',
  minSendable: 1_000,
  maxSendable: 100_000_000,
  metadataStr: '[["text/plain","alice"]]',
  commentAllowed: 140,
  domain: 'ln.example',
  url: 'https://ln.example/.well-known/lnurlp/alice',
};

function bolt11Input(overrides: Record<string, unknown> = {}): SdkInputType {
  return {
    type: 'bolt11Invoice',
    invoice: { bolt11: 'lnbc10u1pinvoice' },
    network: 'bitcoin',
    amountMsat: 1_000_000,
    description: 'coffee',
    paymentHash: 'cc'.repeat(32),
    timestamp: NOW / 1000 - 60,
    expiry: 3600,
    ...overrides,
  } as SdkInputType;
}

function sparkInvoiceInput(overrides: Record<string, unknown> = {}): SdkInputType {
  return {
    type: 'sparkInvoice',
    invoice: 'spark1invoice',
    identityPublicKey: OTHER_IDENTITY,
    network: 'bitcoin',
    ...overrides,
  } as SdkInputType;
}

function expectCode(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(WalletError);
  expect((error as WalletError).code).toBe(code);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error,
  );
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

async function connected(instance: FakeSdkInstance = fakeInstance()): Promise<SparkSdk> {
  return SparkSdk.connect({
    enabled: true,
    loader: fakeLoader(fakeModule(instance)),
    apiKey: 'breez-key',
    keys: katKeys(),
  });
}

// ---------------------------------------------------------------------------------------------------------------

describe('toSats', () => {
  it('accepts whole numbers and bigints', () => {
    expect(toSats(0)).toBe(0);
    expect(toSats(1234)).toBe(1234);
    expect(toSats(BigInt(5678))).toBe(5678);
    expect(toSats(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['an unsafe number', Number.MAX_SAFE_INTEGER + 1],
    ['a negative bigint', BigInt(-1)],
    ['an oversized bigint', BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1)],
  ])('refuses %s', (_label, amount) => {
    expectCode(
      thrown(() => toSats(amount)),
      'spark-invalid-amount',
    );
  });
});

describe('toWalletPayment', () => {
  it('maps a Lightning receive field by field and never copies the preimage', () => {
    const payment = toWalletPayment(sdkPayment());
    expect(payment).toEqual({
      id: 'payment-1',
      direction: 'receive',
      status: 'completed',
      amountSats: 1000,
      feeSats: 0,
      timestamp: 1_700_000_000_000,
      method: 'lightning',
      description: 'coffee',
      invoice: 'lnbc10u1pfake',
      paymentHash: 'bb'.repeat(32),
    });
    expect(JSON.stringify(payment)).not.toContain('aa'.repeat(32));
    expect(payment).not.toHaveProperty('preimage');
  });

  it('maps a send with fees given as numbers', () => {
    const payment = toWalletPayment(sdkPayment({ paymentType: 'send', amount: 2500, fees: 7 }));
    expect(payment).toMatchObject({ direction: 'send', amountSats: 2500, feeSats: 7 });
  });

  it('keeps the Lightning address of an LNURL payment', () => {
    const payment = toWalletPayment(
      sdkPayment({
        details: {
          type: 'lightning',
          invoice: 'lnbc1',
          htlcDetails: { paymentHash: 'dd' },
          lnurlPayInfo: { lnAddress: 'alice@ln.example' },
        },
      }),
    );
    expect(payment?.lightningAddress).toBe('alice@ln.example');
    expect(payment).not.toHaveProperty('description');
  });

  it('omits the Lightning address when the LNURL info has none', () => {
    const payment = toWalletPayment(
      sdkPayment({
        details: { type: 'lightning', invoice: 'lnbc1', htlcDetails: { paymentHash: 'dd' }, lnurlPayInfo: {} },
      }),
    );
    expect(payment).not.toHaveProperty('lightningAddress');
  });

  it('reads the payment hash from the HTLC details and omits it when there are none', () => {
    const withHash = sdkPayment({
      details: { type: 'lightning', invoice: 'lnbc1', htlcDetails: { paymentHash: 'ee' } },
    });
    expect(toWalletPayment(withHash)).toMatchObject({ paymentHash: 'ee' });
    expect(toWalletPayment(sdkPayment({ details: { type: 'lightning', invoice: 'lnbc1' } }))).not.toHaveProperty(
      'paymentHash',
    );
  });

  it('keeps the payment hash of a Spark HTLC transfer but not its preimage', () => {
    const payment = toWalletPayment(
      sdkPayment({
        method: 'spark',
        details: { type: 'spark', htlcDetails: { paymentHash: 'ff'.repeat(32), preimage: '11'.repeat(32) } },
      }),
    );
    expect(payment).toMatchObject({ method: 'spark', paymentHash: 'ff'.repeat(32) });
    expect(JSON.stringify(payment)).not.toContain('11'.repeat(32));
  });

  it.each([
    ['pending', 'pending'],
    ['failed', 'failed'],
    ['completed', 'completed'],
    ['something-new', 'pending'],
  ])('maps status %s to %s', (status, expected) => {
    expect(toWalletPayment(sdkPayment({ status: status as SdkPayment['status'] }))?.status).toBe(expected);
  });

  it('maps a Spark transfer with an invoice description', () => {
    const payment = toWalletPayment(
      sdkPayment({ method: 'spark', details: { type: 'spark', invoiceDetails: { description: 'rent' } } }),
    );
    expect(payment).toMatchObject({ method: 'spark', description: 'rent' });
  });

  it('maps a Spark transfer without invoice details', () => {
    const payment = toWalletPayment(sdkPayment({ method: 'spark', details: { type: 'spark' } }));
    expect(payment).not.toHaveProperty('description');
  });

  it('maps a payment without details', () => {
    const payment = toWalletPayment(sdkPayment({ method: 'spark', details: undefined }));
    expect(payment).toEqual(expect.objectContaining({ method: 'spark' }));
    expect(payment).not.toHaveProperty('invoice');
  });

  it.each(['deposit', 'withdraw'] as const)('keeps the transaction id of a %s', (method) => {
    const payment = toWalletPayment(sdkPayment({ method, details: { type: method, txId: 'ab'.repeat(32) } }));
    expect(payment).toMatchObject({ method, txId: 'ab'.repeat(32) });
  });

  it('drops token payments (by method or by details)', () => {
    expect(toWalletPayment(sdkPayment({ method: 'token', details: undefined }))).toBeUndefined();
    expect(toWalletPayment(sdkPayment({ method: 'unknown', details: { type: 'token', txHash: 'x' } }))).toBeUndefined();
  });

  it('derives the method from the details when the SDK reports unknown', () => {
    expect(toWalletPayment(sdkPayment({ method: 'unknown' }))?.method).toBe('lightning');
    expect(toWalletPayment(sdkPayment({ method: 'unknown', details: undefined }))?.method).toBe('unknown');
    const odd = sdkPayment({ method: 'unknown', details: { type: 'other' } as unknown as SdkPayment['details'] });
    expect(toWalletPayment(odd)?.method).toBe('unknown');
  });

  it('refuses an amount that is not whole sats', () => {
    expectCode(
      thrown(() => toWalletPayment(sdkPayment({ amount: -5 }))),
      'spark-invalid-amount',
    );
  });
});

describe('targetFromParsed', () => {
  describe('BOLT11', () => {
    it('is a payment request with amount, description and expiry', () => {
      expect(targetFromParsed(bolt11Input(), NOW)).toEqual({
        kind: 'request',
        method: 'bolt11',
        paymentRequest: 'lnbc10u1pinvoice',
        amountSats: 1000,
        description: 'coffee',
        expiresAt: NOW - 60_000 + 3_600_000,
      });
    });

    it('leaves the amount open for an amountless invoice', () => {
      expect(targetFromParsed(bolt11Input({ amountMsat: undefined }), NOW)).not.toHaveProperty('amountSats');
      expect(targetFromParsed(bolt11Input({ amountMsat: 0 }), NOW)).not.toHaveProperty('amountSats');
    });

    it('rounds a millisatoshi amount up to whole sats', () => {
      expect(targetFromParsed(bolt11Input({ amountMsat: 1_500 }), NOW)).toMatchObject({ amountSats: 2 });
    });

    it('omits an empty description', () => {
      expect(targetFromParsed(bolt11Input({ description: undefined }), NOW)).not.toHaveProperty('description');
    });

    it.each(['testnet3', 'testnet4', 'signet', 'regtest'])('refuses network %s', (network) => {
      expect(targetFromParsed(bolt11Input({ network }), NOW)).toEqual({ kind: 'unsupported', reason: 'network' });
    });

    it('refuses an expired invoice, including the exact expiry instant', () => {
      expect(targetFromParsed(bolt11Input({ expiry: 30 }), NOW)).toEqual({ kind: 'unsupported', reason: 'expired' });
      expect(targetFromParsed(bolt11Input({ expiry: 60 }), NOW)).toEqual({ kind: 'unsupported', reason: 'expired' });
    });

    it('uses the current time by default', () => {
      const fresh = bolt11Input({ timestamp: Math.floor(Date.now() / 1000), expiry: 600 });
      expect(targetFromParsed(fresh).kind).toBe('request');
    });
  });

  describe('Spark', () => {
    it('is a payment request for a mainnet Spark address (network "bitcoin")', () => {
      const input = {
        type: 'sparkAddress',
        address: 'spark1abc',
        identityPublicKey: OTHER_IDENTITY,
        network: 'bitcoin',
      };
      expect(targetFromParsed(input as SdkInputType, NOW)).toEqual({
        kind: 'request',
        method: 'spark',
        paymentRequest: 'spark1abc',
      });
    });

    it('refuses a regtest Spark address', () => {
      const input = {
        type: 'sparkAddress',
        address: 'sparkrt1abc',
        identityPublicKey: OTHER_IDENTITY,
        network: 'regtest',
      };
      expect(targetFromParsed(input as SdkInputType, NOW)).toEqual({ kind: 'unsupported', reason: 'network' });
    });

    it('does not take the SDK connect network name "mainnet" for a parsed Spark network', () => {
      const address = {
        type: 'sparkAddress',
        address: 'spark1abc',
        identityPublicKey: OTHER_IDENTITY,
        network: 'mainnet',
      };
      expect(targetFromParsed(address as SdkInputType, NOW)).toEqual({ kind: 'unsupported', reason: 'network' });
      expect(targetFromParsed(sparkInvoiceInput({ network: 'mainnet' }), NOW)).toEqual({
        kind: 'unsupported',
        reason: 'network',
      });
    });

    it('is a payment request for a Spark invoice with amount, description and expiry', () => {
      const input = sparkInvoiceInput({ amount: BigInt(700), description: 'pizza', expiryTime: NOW / 1000 + 60 });
      expect(targetFromParsed(input, NOW)).toEqual({
        kind: 'request',
        method: 'spark',
        paymentRequest: 'spark1invoice',
        amountSats: 700,
        description: 'pizza',
        expiresAt: NOW + 60_000,
      });
    });

    it('leaves the amount open for a Spark invoice without or with a zero amount', () => {
      expect(targetFromParsed(sparkInvoiceInput(), NOW)).toEqual({
        kind: 'request',
        method: 'spark',
        paymentRequest: 'spark1invoice',
      });
      expect(targetFromParsed(sparkInvoiceInput({ amount: BigInt(0) }), NOW)).not.toHaveProperty('amountSats');
    });

    it('refuses token invoices', () => {
      expect(targetFromParsed(sparkInvoiceInput({ tokenIdentifier: 'btkn1usd' }), NOW)).toEqual({
        kind: 'unsupported',
        reason: 'token',
      });
    });

    it('refuses regtest and expired Spark invoices', () => {
      expect(targetFromParsed(sparkInvoiceInput({ network: 'regtest' }), NOW)).toEqual({
        kind: 'unsupported',
        reason: 'network',
      });
      expect(targetFromParsed(sparkInvoiceInput({ expiryTime: NOW / 1000 }), NOW)).toEqual({
        kind: 'unsupported',
        reason: 'expired',
      });
    });
  });

  describe('on-chain', () => {
    it('is an on-chain target for a mainnet address', () => {
      const input = { type: 'bitcoinAddress', address: 'bc1qexample', network: 'bitcoin' } as SdkInputType;
      expect(targetFromParsed(input, NOW)).toEqual({ kind: 'onchain', paymentRequest: 'bc1qexample' });
    });

    it('refuses a testnet4 address', () => {
      const input = { type: 'bitcoinAddress', address: 'tb1qexample', network: 'testnet4' } as SdkInputType;
      expect(targetFromParsed(input, NOW)).toEqual({ kind: 'unsupported', reason: 'network' });
    });
  });

  describe('LNURL', () => {
    it('is an LNURL receiver with sat limits and comment length, without the parser tag', () => {
      const target = targetFromParsed({ type: 'lnurlPay', ...PAY_REQUEST } as SdkInputType, NOW);
      expect(target).toEqual({
        kind: 'lnurl',
        payRequest: PAY_REQUEST,
        minSats: 1,
        maxSats: 100_000,
        commentMaxLength: 140,
        domain: 'ln.example',
      });
      expect((target as { payRequest: object }).payRequest).not.toHaveProperty('type');
    });

    it('rounds the limits inward', () => {
      const target = targetFromParsed(
        { type: 'lnurlPay', ...PAY_REQUEST, minSendable: 1_001, maxSendable: 5_999 },
        NOW,
      );
      expect(target).toMatchObject({ minSats: 2, maxSats: 5 });
    });

    it('allows no comment when the receiver accepts none', () => {
      const target = targetFromParsed({ type: 'lnurlPay', ...PAY_REQUEST, commentAllowed: 0 }, NOW);
      expect(target).toMatchObject({ commentMaxLength: 0 });
    });

    it.each([
      ['min above max', { minSendable: 10_000, maxSendable: 5_000 }],
      ['no whole sat', { minSendable: 0, maxSendable: 999 }],
      ['zero minimum', { minSendable: 0, maxSendable: 100_000 }],
    ])('refuses unusable limits (%s)', (_label, limits) => {
      expect(targetFromParsed({ type: 'lnurlPay', ...PAY_REQUEST, ...limits }, NOW)).toEqual({
        kind: 'unsupported',
        reason: 'amount',
      });
    });

    it('keeps the Lightning address it was resolved from', () => {
      const input = { type: 'lightningAddress', address: 'alice@ln.example', payRequest: PAY_REQUEST } as SdkInputType;
      expect(targetFromParsed(input, NOW)).toMatchObject({ kind: 'lnurl', lightningAddress: 'alice@ln.example' });
    });
  });

  describe('BIP-21', () => {
    const onchain = { type: 'bitcoinAddress', address: 'bc1qexample', network: 'bitcoin' } as SdkInputType;

    it('prefers the Lightning invoice over the address', () => {
      const input = { type: 'bip21', uri: 'bitcoin:bc1q', amountSat: 1000, paymentMethods: [onchain, bolt11Input()] };
      expect(targetFromParsed(input as SdkInputType, NOW)).toMatchObject({ kind: 'request', method: 'bolt11' });
    });

    it('takes the URI amount for an address without one', () => {
      const input = { type: 'bip21', uri: 'bitcoin:bc1q', amountSat: 4200, paymentMethods: [onchain] };
      expect(targetFromParsed(input as SdkInputType, NOW)).toEqual({
        kind: 'onchain',
        paymentRequest: 'bc1qexample',
        amountSats: 4200,
        amountFromUri: true,
      });
    });

    it('marks the URI amount of an amountless invoice as coming from the URI', () => {
      const amountless = bolt11Input({ amountMsat: undefined });
      const input = { type: 'bip21', uri: 'x', amountSat: 77, paymentMethods: [amountless] } as SdkInputType;
      expect(targetFromParsed(input, NOW)).toMatchObject({ kind: 'request', amountSats: 77, amountFromUri: true });
    });

    it('keeps the amount of the invoice and leaves an amountless URI open', () => {
      const withInvoice = { type: 'bip21', uri: 'x', amountSat: 9, paymentMethods: [bolt11Input()] } as SdkInputType;
      expect(targetFromParsed(withInvoice, NOW)).toMatchObject({ amountSats: 1000 });
      expect(targetFromParsed(withInvoice, NOW)).not.toHaveProperty('amountFromUri');
      const amountless = { type: 'bip21', uri: 'x', paymentMethods: [onchain] } as SdkInputType;
      expect(targetFromParsed(amountless, NOW)).not.toHaveProperty('amountSats');
    });

    it('falls back to an LNURL receiver', () => {
      const lnurl = { type: 'lnurlPay', ...PAY_REQUEST } as SdkInputType;
      const input = { type: 'bip21', uri: 'x', amountSat: 5, paymentMethods: [lnurl] } as SdkInputType;
      expect(targetFromParsed(input, NOW)).toMatchObject({ kind: 'lnurl' });
      expect(targetFromParsed(input, NOW)).not.toHaveProperty('amountSats');
    });

    it('refuses token URIs', () => {
      const input = { type: 'bip21', uri: 'x', assetId: 'usdt', paymentMethods: [onchain] } as SdkInputType;
      expect(targetFromParsed(input, NOW)).toEqual({ kind: 'unsupported', reason: 'token' });
    });

    it('reports why no method is payable', () => {
      const testnet = { type: 'bitcoinAddress', address: 'tb1q', network: 'testnet4' } as SdkInputType;
      const input = { type: 'bip21', uri: 'x', paymentMethods: [testnet] } as SdkInputType;
      expect(targetFromParsed(input, NOW)).toEqual({ kind: 'unsupported', reason: 'network' });
      const empty = { type: 'bip21', uri: 'x', paymentMethods: [] } as unknown as SdkInputType;
      expect(targetFromParsed(empty, NOW)).toEqual({ kind: 'unsupported', reason: 'kind' });
    });
  });

  it.each(['lnurlWithdraw', 'lnurlAuth', 'bolt12Offer', 'url', 'somethingNew'])('refuses %s', (type) => {
    expect(targetFromParsed({ type } as SdkInputType, NOW)).toEqual({ kind: 'unsupported', reason: 'kind' });
  });
});

describe('fees and prepared sends', () => {
  it('adds the Spark and L1 fee per on-chain speed', () => {
    const response = onchainPrepareResponse();
    const method = response.paymentMethod as { feeQuote: Parameters<typeof onchainQuotes>[0] };
    expect(onchainQuotes(method.feeQuote)).toEqual({ fast: 500, medium: 350, slow: 200, expiresAt: 1_700_000_600 });
  });

  it('reads only the Lightning fee of a BOLT11 send (preferSpark is false)', () => {
    expect(preparedFromResponse('lnbc1', bolt11PrepareResponse(BigInt(4), BigInt(1000)))).toEqual({
      kind: 'request',
      method: 'bolt11',
      paymentRequest: 'lnbc1',
      amountSats: 1000,
      feeSats: 4,
      response: expect.any(Object),
    });
  });

  it('reads the fee of a Spark address and of a Spark invoice', () => {
    expect(preparedFromResponse('spark1a', sparkPrepareResponse(2))).toMatchObject({
      kind: 'request',
      method: 'spark',
      amountSats: 500,
      feeSats: 2,
    });
    const invoice = { paymentMethod: { type: 'sparkInvoice', sparkInvoiceDetails: {}, fee: 1 }, amount: 9 };
    expect(preparedFromResponse('spark1i', invoice as never)).toMatchObject({ method: 'spark', feeSats: 1 });
  });

  it('reads the on-chain quotes', () => {
    expect(preparedFromResponse('bc1q', onchainPrepareResponse())).toMatchObject({
      kind: 'onchain',
      paymentRequest: 'bc1q',
      amountSats: 20_000,
      quotes: { fast: 500, medium: 350, slow: 200 },
    });
  });

  it('refuses token sends', () => {
    const byResponse = { ...sparkPrepareResponse(), tokenIdentifier: 'btkn1' };
    expectCode(
      thrown(() => preparedFromResponse('spark1a', byResponse)),
      'spark-token-unsupported',
    );
    const byMethod = {
      paymentMethod: { type: 'sparkAddress', address: 'a', fee: 0, tokenIdentifier: 'btkn1' },
      amount: 1,
    };
    expectCode(
      thrown(() => preparedFromResponse('spark1a', byMethod as never)),
      'spark-token-unsupported',
    );
  });

  it('refuses a payment method it does not know', () => {
    const response = { paymentMethod: { type: 'bolt12Offer' }, amount: 1 };
    expectCode(
      thrown(() => preparedFromResponse('lno1', response as never)),
      'spark-target-unsupported',
    );
  });

  it('reports the fee of a prepared send', () => {
    const onchain = preparedFromResponse('bc1q', onchainPrepareResponse());
    expect(feeOf(onchain)).toBe(350);
    expect(feeOf(onchain, 'fast')).toBe(500);
    expect(feeOf(onchain, 'slow')).toBe(200);
    expect(feeOf(preparedFromResponse('lnbc1', bolt11PrepareResponse(6)))).toBe(6);
    expect(feeOf({ kind: 'lnurl', amountSats: 10, feeSats: 2, response: {} as never })).toBe(2);
  });

  it('makes random version-4 UUIDs as idempotency keys', () => {
    const a = newIdempotencyKey();
    const b = newIdempotencyKey();
    expect(a).toMatch(UUID_V4);
    expect(b).toMatch(UUID_V4);
    expect(a).not.toBe(b);
  });

  it('maps deposits', () => {
    expect(toSparkDeposit({ txid: 't', vout: 1, amountSats: BigInt(5000) })).toEqual({
      txid: 't',
      vout: 1,
      amountSats: 5000,
      claimable: true,
    });
    expect(toSparkDeposit({ txid: 't', vout: 0, amountSats: 1, claimError: null })).toMatchObject({ claimable: true });
    expect(
      toSparkDeposit({ txid: 't', vout: 0, amountSats: 1, claimError: { type: 'maxDepositClaimFeeExceeded' } }),
    ).toMatchObject({ claimable: false });
  });
});

describe('SparkSdk.connect', () => {
  it('connects on mainnet with the caller’s API key, the mnemonic and a per-identity database', async () => {
    const instance = fakeInstance();
    const module = fakeModule(instance);
    const loader = fakeLoader(module);

    const sdk = await SparkSdk.connect({
      enabled: true,
      loader,
      apiKey: 'breez-key',
      keys: katKeys(),
      lnurlDomain: 'app.dfx.swiss',
    });

    expect(module.defaultConfig).toHaveBeenCalledWith('mainnet');
    expect(module.connect).toHaveBeenCalledWith({
      config: { network: 'mainnet', apiKey: 'breez-key', lnurlDomain: 'app.dfx.swiss' },
      seed: { type: 'mnemonic', mnemonic: KAT_MNEMONIC },
      storageDir: `${SPARK_STORAGE_PREFIX}-mainnet-${KAT_IDENTITY}`,
    });
    expect(instance.getInfo).toHaveBeenCalledWith({ ensureSynced: false });
    expect(sdk.identityPublicKey).toBe(KAT_IDENTITY);
    expect(JSON.stringify(sdk)).not.toContain(KAT_MNEMONIC);
  });

  it('sets no LNURL domain unless given and honours a storage prefix', async () => {
    const module = fakeModule(fakeInstance());
    await SparkSdk.connect({
      enabled: true,
      loader: fakeLoader(module),
      apiKey: 'k',
      keys: katKeys(),
      storagePrefix: 'test-db',
    });
    const request = module.connect.mock.calls[0][0];
    expect(request.config).not.toHaveProperty('lnurlDomain');
    expect(request.storageDir).toBe(`test-db-mainnet-${KAT_IDENTITY}`);
  });

  it('accepts an upper-case identity from the SDK', async () => {
    await expect(connected(fakeInstance(KAT_IDENTITY.toUpperCase()))).resolves.toBeInstanceOf(SparkSdk);
  });

  it.each(['', '   ', undefined])('refuses a missing API key (%p) before loading the SDK', async (apiKey) => {
    const loader = fakeLoader(fakeModule(fakeInstance()));
    const error = await rejection(
      SparkSdk.connect({ enabled: true, loader, apiKey: apiKey as string, keys: katKeys() }),
    );
    expectCode(error, 'spark-api-key-missing');
    expect(loader.load).not.toHaveBeenCalled();
  });

  it('refuses and closes an SDK whose identity is not the wallet’s account-1 identity', async () => {
    const instance = fakeInstance(OTHER_IDENTITY);
    const error = await rejection(connected(instance));
    expectCode(error, 'spark-identity-mismatch');
    expect(instance.disconnect).toHaveBeenCalledTimes(1);
  });

  it('refuses an identity that is not a string', async () => {
    const instance = fakeInstance();
    instance.getInfo.mockResolvedValue({ identityPubkey: undefined, balanceSats: 0 });
    expectCode(await rejection(connected(instance)), 'spark-identity-mismatch');
  });

  it('closes the SDK when the first read fails, even if closing fails too', async () => {
    const instance = fakeInstance();
    const failure = new Error('sync failed');
    instance.getInfo.mockRejectedValue(failure);
    instance.disconnect.mockRejectedValue(new Error('already closed'));
    expect(await rejection(connected(instance))).toBe(failure);
    expect(instance.disconnect).toHaveBeenCalledTimes(1);
  });

  it('passes on a loader failure', async () => {
    const failure = new WalletError('spark-sdk-unavailable');
    const loader = { load: jest.fn().mockRejectedValue(failure) };
    expect(await rejection(SparkSdk.connect({ enabled: true, loader, apiKey: 'k', keys: katKeys() }))).toBe(failure);
  });
});

describe('SparkSdk', () => {
  let instance: FakeSdkInstance;
  let sdk: SparkSdk;

  beforeEach(async () => {
    instance = fakeInstance(KAT_IDENTITY, BigInt(4321));
    sdk = await connected(instance);
  });

  it('reads the balance, synced on request', async () => {
    await expect(sdk.info()).resolves.toEqual({ balanceSats: 4321, identityPublicKey: KAT_IDENTITY });
    await sdk.info(true);
    expect(instance.getInfo).toHaveBeenLastCalledWith({ ensureSynced: true });
  });

  it('adds and removes an event listener', async () => {
    const events: unknown[] = [];
    const remove = await sdk.addListener((event) => events.push(event));
    instance.emit({ type: 'synced' });
    expect(events).toEqual([{ type: 'synced' }]);
    await remove();
    expect(instance.removeEventListener).toHaveBeenCalledWith('listener-1');
    instance.emit({ type: 'synced' });
    expect(events).toHaveLength(1);
  });

  it('lists Bitcoin payments newest first and drops tokens', async () => {
    instance.listPayments.mockResolvedValue({
      payments: [sdkPayment({ id: 'a' }), sdkPayment({ id: 'b', method: 'token', details: undefined })],
    });
    const payments = await sdk.listPayments();
    expect(payments.map((payment) => payment.id)).toEqual(['a']);
    expect(instance.listPayments).toHaveBeenCalledWith({
      offset: 0,
      limit: SPARK_HISTORY_LIMIT,
      sortAscending: false,
      assetFilter: { type: 'bitcoin' },
    });
    await sdk.listPayments({ offset: 20, limit: 10 });
    expect(instance.listPayments).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 20, limit: 10 }));
  });

  it('reads one payment', async () => {
    instance.getPayment.mockResolvedValueOnce({ payment: sdkPayment({ id: 'p' }) });
    await expect(sdk.getPayment('p')).resolves.toMatchObject({ id: 'p' });
    expect(instance.getPayment).toHaveBeenCalledWith({ paymentId: 'p' });
    instance.getPayment.mockResolvedValueOnce({ payment: sdkPayment({ method: 'token', details: undefined }) });
    await expect(sdk.getPayment('t')).resolves.toBeUndefined();
  });

  it('parses trimmed text', async () => {
    instance.parse.mockResolvedValue(bolt11Input());
    await expect(sdk.parse('  lnbc10u1pinvoice \n', NOW)).resolves.toMatchObject({ kind: 'request' });
    expect(instance.parse).toHaveBeenCalledWith('lnbc10u1pinvoice');
    instance.parse.mockResolvedValue({ type: 'bitcoinAddress', address: 'bc1q', network: 'bitcoin' });
    await expect(sdk.parse('bc1q')).resolves.toMatchObject({ kind: 'onchain' });
  });

  it('does not ask the SDK to parse empty input', async () => {
    await expect(sdk.parse('   ')).resolves.toEqual({ kind: 'unsupported', reason: 'kind' });
    await expect(sdk.parse(undefined as unknown as string)).resolves.toEqual({ kind: 'unsupported', reason: 'kind' });
    expect(instance.parse).not.toHaveBeenCalled();
  });

  describe('prepare', () => {
    const lnurl = targetFromParsed({ type: 'lnurlPay', ...PAY_REQUEST }, NOW);

    it('prepares an LNURL payment with a trimmed comment', async () => {
      instance.prepareLnurlPay.mockResolvedValue({ amountSats: 2000, feeSats: BigInt(3), payRequest: PAY_REQUEST });
      const prepared = await sdk.prepare(lnurl, { amountSats: 2000, comment: '  thanks  ' });
      expect(instance.prepareLnurlPay).toHaveBeenCalledWith({
        amount: BigInt(2000),
        payRequest: PAY_REQUEST,
        comment: 'thanks',
        validateSuccessActionUrl: true,
      });
      expect(prepared).toMatchObject({ kind: 'lnurl', amountSats: 2000, feeSats: 3 });
    });

    it('sends no empty comment', async () => {
      instance.prepareLnurlPay.mockResolvedValue({ amountSats: 10, feeSats: 0, payRequest: PAY_REQUEST });
      await sdk.prepare(lnurl, { amountSats: 10, comment: '   ' });
      await sdk.prepare(lnurl, { amountSats: 10 });
      for (const [request] of instance.prepareLnurlPay.mock.calls) expect(request).not.toHaveProperty('comment');
    });

    it.each([0, 100_001])('refuses an LNURL amount outside the receiver’s limits (%d)', async (amountSats) => {
      const error = await rejection(sdk.prepare(lnurl, { amountSats }));
      expectCode(error, amountSats === 0 ? 'spark-amount-invalid' : 'spark-amount-out-of-range');
    });

    it('refuses an LNURL amount below the minimum', async () => {
      const target = targetFromParsed({ type: 'lnurlPay', ...PAY_REQUEST, minSendable: 50_000 }, NOW);
      expectCode(await rejection(sdk.prepare(target, { amountSats: 49 })), 'spark-amount-out-of-range');
    });

    it('refuses a comment longer than the receiver accepts', async () => {
      const error = await rejection(sdk.prepare(lnurl, { amountSats: 10, comment: 'x'.repeat(141) }));
      expectCode(error, 'spark-comment-too-long');
      expect(instance.prepareLnurlPay).not.toHaveBeenCalled();
    });

    it('prepares a request with a fixed amount without sending an amount', async () => {
      instance.prepareSendPayment.mockResolvedValue(bolt11PrepareResponse(3, 1000));
      const target = targetFromParsed(bolt11Input(), NOW);
      const prepared = await sdk.prepare(target, { amountSats: 5 });
      expect(instance.prepareSendPayment).toHaveBeenCalledWith({
        paymentRequest: { type: 'input', input: 'lnbc10u1pinvoice' },
      });
      expect(prepared).toMatchObject({ kind: 'request', method: 'bolt11', feeSats: 3 });
    });

    it('prepares an amountless request with the chosen amount', async () => {
      instance.prepareSendPayment.mockResolvedValue(sparkPrepareResponse(0, BigInt(800)));
      const target: SendTarget = { kind: 'request', method: 'spark', paymentRequest: 'spark1abc' };
      await expect(sdk.prepare(target, { amountSats: 800 })).resolves.toMatchObject({ amountSats: 800 });
      expect(instance.prepareSendPayment).toHaveBeenCalledWith({
        paymentRequest: { type: 'input', input: 'spark1abc' },
        amount: BigInt(800),
      });
    });

    it('prepares an on-chain send', async () => {
      instance.prepareSendPayment.mockResolvedValue(onchainPrepareResponse());
      const target: SendTarget = { kind: 'onchain', paymentRequest: 'bc1q' };
      await expect(sdk.prepare(target, { amountSats: 20_000 })).resolves.toMatchObject({
        kind: 'onchain',
        paymentRequest: 'bc1q',
      });
      expect(instance.prepareSendPayment).toHaveBeenCalledWith({
        paymentRequest: { type: 'input', input: 'bc1q' },
        amount: BigInt(20_000),
      });
    });

    it('sends the BIP-21 amount of an on-chain address with the payment', async () => {
      instance.prepareSendPayment.mockResolvedValue(onchainPrepareResponse(4200));
      const onchain = { type: 'bitcoinAddress', address: 'bc1qexample', network: 'bitcoin' } as SdkInputType;
      const uri = 'bitcoin:bc1qexample?amount=0.000042';
      const target = targetFromParsed({ type: 'bip21', uri, amountSat: 4200, paymentMethods: [onchain] }, NOW);
      await expect(sdk.prepare(target)).resolves.toMatchObject({ kind: 'onchain', amountSats: 4200 });
      expect(instance.prepareSendPayment).toHaveBeenCalledWith({
        paymentRequest: { type: 'input', input: 'bc1qexample' },
        amount: BigInt(4200),
      });
    });

    it('sends the BIP-21 amount of a Spark address or amountless invoice, or the chosen one', async () => {
      instance.prepareSendPayment.mockResolvedValue(sparkPrepareResponse(0, BigInt(300)));
      const spark = { type: 'sparkAddress', address: 'spark1abc', network: 'bitcoin' } as SdkInputType;
      const sparkTarget = targetFromParsed(
        { type: 'bip21', uri: 'bitcoin:?spark=spark1abc', amountSat: 300, paymentMethods: [spark] } as SdkInputType,
        NOW,
      );
      await sdk.prepare(sparkTarget);
      await sdk.prepare(sparkTarget, { amountSats: 350 });

      const invoiceTarget = targetFromParsed(
        {
          type: 'bip21',
          uri: 'bitcoin:?lightning=lnbc1',
          amountSat: 400,
          paymentMethods: [bolt11Input({ amountMsat: undefined })],
        } as SdkInputType,
        NOW,
      );
      await sdk.prepare(invoiceTarget);

      expect(instance.prepareSendPayment.mock.calls).toEqual([
        [{ paymentRequest: { type: 'input', input: 'spark1abc' }, amount: BigInt(300) }],
        [{ paymentRequest: { type: 'input', input: 'spark1abc' }, amount: BigInt(350) }],
        [{ paymentRequest: { type: 'input', input: 'lnbc10u1pinvoice' }, amount: BigInt(400) }],
      ]);
    });

    it.each([undefined, -1, 1.5, '10'])('refuses an amountless request without a valid amount (%p)', async (amount) => {
      const target: SendTarget = { kind: 'request', method: 'spark', paymentRequest: 'spark1abc' };
      const error = await rejection(sdk.prepare(target, { amountSats: amount as number }));
      expectCode(error, 'spark-amount-invalid');
    });

    it('refuses an unsupported target', async () => {
      const error = await rejection(sdk.prepare({ kind: 'unsupported', reason: 'token' }));
      expectCode(error, 'spark-target-unsupported');
    });

    it('refuses a prepared token send', async () => {
      instance.prepareSendPayment.mockResolvedValue({ ...sparkPrepareResponse(), tokenIdentifier: 'btkn1' });
      const target: SendTarget = { kind: 'request', method: 'spark', paymentRequest: 'spark1abc', amountSats: 5 };
      expectCode(await rejection(sdk.prepare(target)), 'spark-token-unsupported');
    });
  });

  describe('send', () => {
    const sent = sdkPayment({ id: 'sent', paymentType: 'send', status: 'completed' });

    it('pays an LNURL receiver', async () => {
      instance.lnurlPay.mockResolvedValue({ payment: sent });
      const response = { amountSats: 1, feeSats: 0, payRequest: PAY_REQUEST };
      await expect(sdk.send({ kind: 'lnurl', amountSats: 1, feeSats: 0, response })).resolves.toMatchObject({
        id: 'sent',
      });
      expect(instance.lnurlPay).toHaveBeenCalledWith({ prepareResponse: response });
    });

    it('pays BOLT11 over Lightning and lets the SDK wait for completion', async () => {
      instance.sendPayment.mockResolvedValue({ payment: sent });
      const prepared = preparedFromResponse('lnbc1', bolt11PrepareResponse());
      await sdk.send(prepared, { idempotencyKey: 'ignored' });
      expect(instance.sendPayment).toHaveBeenCalledWith({
        prepareResponse: prepared.response,
        options: {
          type: 'bolt11Invoice',
          preferSpark: false,
          completionTimeoutSecs: SPARK_BOLT11_COMPLETION_TIMEOUT_SECS,
        },
      });
    });

    it('pays on-chain with the chosen speed, medium by default', async () => {
      instance.sendPayment.mockResolvedValue({ payment: sent });
      const prepared = preparedFromResponse('bc1q', onchainPrepareResponse());
      await sdk.send(prepared);
      expect(instance.sendPayment).toHaveBeenLastCalledWith({
        prepareResponse: prepared.response,
        options: { type: 'bitcoinAddress', confirmationSpeed: 'medium' },
      });
      await sdk.send(prepared, { speed: 'fast' });
      expect(instance.sendPayment).toHaveBeenLastCalledWith(
        expect.objectContaining({ options: { type: 'bitcoinAddress', confirmationSpeed: 'fast' } }),
      );
    });

    it('pays a Spark transfer with the given idempotency key', async () => {
      instance.sendPayment.mockResolvedValue({ payment: sent });
      const prepared = preparedFromResponse('spark1a', sparkPrepareResponse());
      await sdk.send(prepared, { idempotencyKey: 'key-1' });
      expect(instance.sendPayment).toHaveBeenCalledWith({
        prepareResponse: prepared.response,
        idempotencyKey: 'key-1',
      });
    });

    it('pays a Spark transfer with a fresh idempotency key by default', async () => {
      instance.sendPayment.mockResolvedValue({ payment: sent });
      await sdk.send(preparedFromResponse('spark1a', sparkPrepareResponse()));
      expect(instance.sendPayment.mock.calls[0][0].idempotencyKey).toMatch(UUID_V4);
    });

    it('refuses a token payment result', async () => {
      instance.sendPayment.mockResolvedValue({ payment: sdkPayment({ method: 'token', details: undefined }) });
      const prepared: PreparedSend = preparedFromResponse('spark1a', sparkPrepareResponse());
      expectCode(await rejection(sdk.send(prepared)), 'spark-token-unsupported');
    });
  });

  describe('receive', () => {
    it('returns the Spark address and the Bitcoin deposit address', async () => {
      instance.receivePayment.mockResolvedValueOnce({ paymentRequest: 'spark1me' });
      instance.receivePayment.mockResolvedValueOnce({ paymentRequest: 'bc1qdeposit' });
      await expect(sdk.sparkAddress()).resolves.toBe('spark1me');
      await expect(sdk.bitcoinDepositAddress()).resolves.toBe('bc1qdeposit');
      expect(instance.receivePayment.mock.calls.map(([request]) => request.paymentMethod)).toEqual([
        { type: 'sparkAddress' },
        { type: 'bitcoinAddress' },
      ]);
    });

    it('creates a BOLT11 invoice for an amount', async () => {
      instance.receivePayment.mockResolvedValue({ paymentRequest: 'lnbc1me', fee: 0 });
      await expect(sdk.bolt11Invoice(1000, 'tip')).resolves.toBe('lnbc1me');
      expect(instance.receivePayment).toHaveBeenLastCalledWith({
        paymentMethod: { type: 'bolt11Invoice', description: 'tip', amountSats: 1000 },
      });
      await sdk.bolt11Invoice(5);
      expect(instance.receivePayment).toHaveBeenLastCalledWith({
        paymentMethod: { type: 'bolt11Invoice', description: '', amountSats: 5 },
      });
    });

    it('refuses an invoice without a positive amount', async () => {
      expectCode(await rejection(sdk.bolt11Invoice(0)), 'spark-amount-invalid');
      expect(instance.receivePayment).not.toHaveBeenCalled();
    });

    it('registers and reads the Lightning address', async () => {
      const info: SdkLightningAddressInfo = {
        lightningAddress: 'alice@app.dfx.swiss',
        lnurl: { url: 'https://app.dfx.swiss/.well-known/lnurlp/alice', bech32: 'lnurl1alice' },
        username: 'alice',
        description: 'd',
      };
      instance.registerLightningAddress.mockResolvedValue(info);
      const expected = { address: 'alice@app.dfx.swiss', lnurl: 'lnurl1alice', username: 'alice' };
      await expect(sdk.registerLightningAddress('alice', 'Alice')).resolves.toEqual(expected);
      expect(instance.registerLightningAddress).toHaveBeenLastCalledWith({ username: 'alice', description: 'Alice' });
      await sdk.registerLightningAddress('alice.b-2');
      expect(instance.registerLightningAddress).toHaveBeenLastCalledWith({ username: 'alice.b-2' });

      instance.getLightningAddress.mockResolvedValueOnce(info).mockResolvedValueOnce(null);
      await expect(sdk.lightningAddress()).resolves.toEqual(expected);
      await expect(sdk.lightningAddress()).resolves.toBeUndefined();
    });

    it.each(['Alice', '', '.alice', 'a'.repeat(65), 'al ice', 42])('refuses username %p', async (username) => {
      expectCode(await rejection(sdk.registerLightningAddress(username as string)), 'spark-username-invalid');
      expect(instance.registerLightningAddress).not.toHaveBeenCalled();
    });
  });

  describe('deposits', () => {
    it('lists unclaimed deposits', async () => {
      instance.listUnclaimedDeposits.mockResolvedValue({
        deposits: [{ txid: 'a', vout: 0, amountSats: 10_000, claimError: { type: 'maxDepositClaimFeeExceeded' } }],
      });
      await expect(sdk.unclaimedDeposits()).resolves.toEqual([
        { txid: 'a', vout: 0, amountSats: 10_000, claimable: false },
      ]);
      expect(instance.listUnclaimedDeposits).toHaveBeenCalledWith({});
    });

    it('claims a deposit with a fixed on-chain fee ceiling and maps a settled claim', async () => {
      const payment = sdkPayment({ method: 'deposit', details: { type: 'deposit', txId: 'a' } });
      const response: SdkClaimDepositResponse = { outcome: { type: 'settled', payment } };
      instance.claimDeposit.mockResolvedValue(response);
      await expect(sdk.claimDeposit('a', 1, 500)).resolves.toEqual({
        outcome: 'settled',
        payment: expect.objectContaining({ method: 'deposit', txId: 'a' }),
      });
      expect(instance.claimDeposit).toHaveBeenCalledWith({
        txid: 'a',
        vout: 1,
        maxFee: { onchain: { type: 'fixed', amount: 500 } },
      });
    });

    it('refuses a settled claim whose payment is a token payment', async () => {
      const payment = sdkPayment({ method: 'token', details: undefined });
      const response: SdkClaimDepositResponse = { outcome: { type: 'settled', payment } };
      instance.claimDeposit.mockResolvedValue(response);
      expectCode(await rejection(sdk.claimDeposit('a', 1, 500)), 'spark-token-unsupported');
    });

    it('reports a submitted claim without a payment', async () => {
      const response: SdkClaimDepositResponse = { outcome: { type: 'submitted' } };
      instance.claimDeposit.mockResolvedValue(response);
      await expect(sdk.claimDeposit('a', 1, 500)).resolves.toEqual({ outcome: 'submitted' });
    });

    it.each([
      [
        { type: 'maxFeeExceeded', requiredFeeSats: 900, maxFeeSats: 500 },
        { outcome: 'deferred', reason: 'max-fee-exceeded', requiredFeeSats: 900 },
      ],
      [{ type: 'noEarlyClaimAvailable' }, { outcome: 'deferred', reason: 'no-early-claim' }],
      [
        { type: 'providerDeclined', message: 'busy' },
        { outcome: 'deferred', reason: 'provider-declined' },
      ],
      [{ type: 'somethingNew' }, { outcome: 'deferred', reason: 'unknown' }],
    ])('reports a deferred claim (%p)', async (reason, expected) => {
      instance.claimDeposit.mockResolvedValue({ outcome: { type: 'deferred', reason } });
      await expect(sdk.claimDeposit('a', 1, 500)).resolves.toEqual(expected);
    });

    it('refuses an unknown claim outcome', async () => {
      instance.claimDeposit.mockResolvedValue({ outcome: { type: 'somethingNew' } });
      expectCode(await rejection(sdk.claimDeposit('a', 1, 500)), 'spark-claim-unknown');
    });

    it('refuses a claim without a fee ceiling', async () => {
      expectCode(await rejection(sdk.claimDeposit('a', 1, 0)), 'spark-amount-invalid');
      expect(instance.claimDeposit).not.toHaveBeenCalled();
    });
  });

  describe('signMessage', () => {
    it('signs ordinary text compactly with the Spark identity', async () => {
      instance.signMessage.mockResolvedValue({ pubkey: KAT_IDENTITY, signature: 'sig' });
      await expect(sdk.signMessage('hello')).resolves.toEqual({ publicKey: KAT_IDENTITY, signature: 'sig' });
      expect(instance.signMessage).toHaveBeenCalledWith({ message: 'hello', compact: true });
    });

    it.each([LOGIN_TEXT, `[dev]_${LOGIN_TEXT}`, `[stg]_${LOGIN_TEXT}`])('refuses a DFX login text', async (text) => {
      expectCode(await rejection(sdk.signMessage(text)), 'login-text-refused');
      expect(instance.signMessage).not.toHaveBeenCalled();
    });

    it('refuses a message that is not text', async () => {
      expectCode(await rejection(sdk.signMessage(42 as unknown as string)), 'login-text-refused');
    });
  });

  it('only ever turns private mode on', async () => {
    await sdk.enablePrivateMode();
    expect(instance.updateUserSettings).toHaveBeenCalledWith({ sparkPrivateModeEnabled: true });
  });

  it('disconnects', async () => {
    await sdk.disconnect();
    expect(instance.disconnect).toHaveBeenCalledTimes(1);
  });
});
