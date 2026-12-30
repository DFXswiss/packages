import type { WalletApi, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { BitcoinSend, KeyRingPsbtSigner } from '../index';
import {
  ACCOUNT,
  DEVICE_WALLET,
  NOW,
  RING,
  SEND_PARAMS,
  fakeWalletApi,
  prepareAnswer,
  walletRow,
} from './hardware/fixtures';

// What `BitcoinSend` reads of the objects a caller hands it: every option and every parameter counts, whatever kind of
// object it comes with. A copy that keeps only own enumerable properties loses the limit or the check of a class.

type Values = Record<string, unknown>;

/** Objects that answer `value` as `name`, next to the plain properties of `base`. */
const FORMS: [form: string, make: (base: Values, name: string, value: unknown) => Values][] = [
  [
    'a getter of its class',
    (base, name, value) => Object.assign(Object.create(Object.defineProperty({}, name, { get: () => value })), base),
  ],
  ['an inherited property', (base, name, value) => Object.assign(Object.create({ [name]: value }), base)],
  [
    'a property that is not enumerable',
    (base, name, value) => Object.defineProperty({ ...base }, name, { value, enumerable: false }),
  ],
];

/** An instance that has every property of `values` as a getter of its class, and how often each was read. */
function instance(values: Values) {
  const reads: Record<string, number> = {};
  const type = {};
  for (const [name, value] of Object.entries(values)) {
    reads[name] = 0;
    Object.defineProperty(type, name, {
      get: () => {
        reads[name]++;
        return value;
      },
    });
  }
  return { object: Object.create(type), reads };
}

const without = (values: Values, ...names: string[]): Values =>
  Object.fromEntries(Object.entries(values).filter(([name]) => !names.includes(name)));

const { wallet: _wallet, ...PAYMENT } = SEND_PARAMS;
const OWN = [0, 1].map((index) => RING.bitcoinAddress(0, index).address);
const CHANGE = RING.bitcoinAddress(1, 0).address;
const PASSKEY: WalletTransactionConfirmation = {
  challengeId: 'challenge',
  response: { id: 'c', rawId: 'c', type: 'public-key' } as unknown as WalletTransactionConfirmation['response'],
};
const DECLINED = new Error('declined');

/** Both ways to sign: what the options name for it, and what a payment names. */
const SIGNING: Record<string, { by: Values; params: Values }> = {
  keys: { by: { keys: RING }, params: { ...PAYMENT, addresses: OWN, changeAddress: CHANGE } },
  signer: { by: { account: ACCOUNT, signer: new KeyRingPsbtSigner(RING) }, params: { ...SEND_PARAMS } },
};

function walletApi() {
  const prepare = prepareAnswer();
  const fake = fakeWalletApi(prepare);
  const bitcoinFees = jest.fn(async () => ({ rates: { fast: 3, normal: 2, slow: 1 } }));
  const api = { ...fake.api, bitcoinFees } as unknown as WalletApi;
  const expectNothingSent = () => {
    expect(fake.bitcoinSubmit).not.toHaveBeenCalled();
    expect(fake.bitcoinCancelPrepare.mock.calls.map((call) => (call as unknown[])[1])).toEqual([prepare.prepareId]);
  };
  return { ...fake, api, prepare, expectNothingSent };
}

const sendWith = (options: unknown): BitcoinSend => new BitcoinSend(options as never);
const pay = (send: BitcoinSend, params: unknown) => send.send(params as typeof SEND_PARAMS, () => true);
const caught = (run: Promise<unknown>) => run.then(() => undefined).catch((error: unknown) => error);

describe.each(Object.keys(SIGNING))('a payment signed by the %s', (signing) => {
  const { by, params } = SIGNING[signing];

  describe('with an instance of a class as its options', () => {
    class Options {
      readonly asked: string[] = [];
      readonly now = NOW;
      constructor(
        readonly api: WalletApi,
        readonly refuses: 'gate' | 'check' | 'nothing',
      ) {
        Object.assign(this, by);
      }
    }
    class Gate extends Options {
      async confirmTransaction() {
        this.asked.push('gate');
        if (this.refuses === 'gate') throw DECLINED;
        return PASSKEY;
      }
    }
    class Check extends Options {
      async beforeSign() {
        this.asked.push('check');
        return this.refuses !== 'check';
      }
    }
    class Both extends Gate {
      async beforeSign() {
        this.asked.push('check');
        return this.refuses !== 'check';
      }
    }

    it.each([
      ['both methods', 'gate', Both, ['gate']],
      ['both methods', 'check', Both, ['gate', 'check']],
      ['confirmTransaction alone', 'gate', Gate, ['gate']],
      ['beforeSign alone', 'check', Check, ['check']],
    ] as const)('stops before the signature: %s, the %s refuses', async (_name, refuses, Class, asked) => {
      const wallet = walletApi();
      const options = new Class(wallet.api, refuses);
      const error = await caught(pay(sendWith(options), params));
      expect(options.asked).toEqual(asked);
      if (refuses === 'gate') expect(error).toBe(DECLINED);
      else expect(error).toMatchObject({ code: 'sign-check-refused' });
      wallet.expectNothingSent();

      const again = walletApi();
      const allowed = new Class(again.api, 'nothing');
      await expect(pay(sendWith(allowed), params)).resolves.toMatchObject({ txid: again.prepare.txid });
      expect(again.bitcoinSubmit).toHaveBeenCalledTimes(1);
    });

    it('calls every function of the options on the instance', async () => {
      const wallet = walletApi();
      const network = new ApiException(0, 'network', 'network');
      wallet.bitcoinSubmit.mockRejectedValueOnce(network);
      class Own extends Both {
        readonly calls: string[] = [];
        readonly clock = NOW();
        submitBackoffMs(attempt: number) {
          this.calls.push(`backoff ${attempt}`);
          return 0;
        }
      }
      const options = new Own(wallet.api, 'nothing');
      // A field of the base class, so it cannot be a method of this one.
      Object.defineProperty(options, 'now', {
        value(this: Own) {
          this.calls.push('now');
          return this.clock;
        },
      });
      await pay(sendWith(options), params);
      expect(options.asked).toEqual(['gate', 'check']);
      expect(options.calls).toEqual(expect.arrayContaining(['now', 'backoff 0']));
    });
  });

  describe.each(FORMS)('with %s', (_form, make) => {
    const OPTIONS = { ...by, now: NOW, submitBackoffMs: () => 0 };
    const setup = (name: string, value: unknown, base: Values = OPTIONS) => {
      const wallet = walletApi();
      return { ...wallet, send: sendWith(make({ api: wallet.api, ...without(base, name) }, name, value)) };
    };

    const LIMITS: [name: string, value: unknown][] = [
      ['maxFee', 1],
      ['feeRateSatPerVb', 3],
      ['feeRate', 'slow'],
      ['amount', 49_999],
      ['destination', RING.bitcoinAddress(0, 9).address],
      ...(signing === 'keys'
        ? ([
            ['addresses', OWN.slice(0, 1)],
            ['changeAddress', RING.bitcoinAddress(1, 5).address],
          ] as [string, unknown][])
        : ([['wallet', { ...DEVICE_WALLET, addresses: [walletRow(1, 0, true)] }]] as [string, unknown][])),
    ];
    it.each(LIMITS)('refuses a payment that does not keep to %s', async (name, value) => {
      const wallet = walletApi();
      const send = sendWith({ api: wallet.api, ...OPTIONS });
      // `feeRate` counts only without an explicit rate.
      const base = name === 'feeRate' ? without(params, 'feeRateSatPerVb') : without(params, name);
      const error = await caught(pay(send, make(base, name, value)));
      expect(error).toMatchObject({ code: 'prepare-mismatch' });
      wallet.expectNothingSent();
    });

    it.each([
      ['rbf', false],
      ['includeUnconfirmed', true],
      ['allowOwnDestination', true],
      ['sale', { currency: 'CHF', amount: '30.50' }],
      ['swap', { orderUid: 'Q1', targetAssetId: 'Spark:BTC', targetAmount: '0.01' }],
    ])('asks wallet-api for %s', async (name, value) => {
      const wallet = walletApi();
      await sendWith({ api: wallet.api, ...OPTIONS }).prepare(make(params, name, value) as typeof SEND_PARAMS);
      expect(wallet.bitcoinPrepare.mock.calls[0][1]).toMatchObject({ [name]: value });
    });

    it('names all of the sale and all of the wallet', async () => {
      const wallet = walletApi();
      const sale = make({ currency: 'CHF', amount: '30.50' }, 'payoutAccount', 'CH…2957');
      const entry = make(without(DEVICE_WALLET as unknown as Values, 'id'), 'id', DEVICE_WALLET.id);
      const payment = { ...params, sale, ...(signing === 'signer' ? { wallet: entry } : {}) };
      await sendWith({ api: wallet.api, ...OPTIONS }).prepare(payment as unknown as typeof SEND_PARAMS);
      const [, request] = wallet.bitcoinPrepare.mock.calls[0];
      expect(request.sale).toStrictEqual({ currency: 'CHF', amount: '30.50', payoutAccount: 'CH…2957' });
      expect(request.importId).toBe(signing === 'signer' ? DEVICE_WALLET.id : undefined);
    });

    it('names all of the swap and nothing else of it', async () => {
      const wallet = walletApi();
      const swap = make({ orderUid: 'Q1', targetAssetId: 'Spark:BTC', note: 'x' }, 'targetAmount', '0.01');
      const payment = { ...params, swap };
      await sendWith({ api: wallet.api, ...OPTIONS }).prepare(payment as unknown as typeof SEND_PARAMS);
      expect(wallet.bitcoinPrepare.mock.calls[0][1].swap).toStrictEqual({
        orderUid: 'Q1',
        targetAssetId: 'Spark:BTC',
        targetAmount: '0.01',
      });
    });

    it('asks its confirmation and its check', async () => {
      const gate = setup('confirmTransaction', async () => Promise.reject(DECLINED));
      expect(await caught(pay(gate.send, params))).toBe(DECLINED);
      gate.expectNothingSent();
      const check = setup('beforeSign', async () => false);
      expect(await caught(pay(check.send, params))).toMatchObject({ code: 'sign-check-refused' });
      check.expectNothingSent();
    });

    it('uses its clock, its token and its rules for another attempt', async () => {
      const expired = setup('now', () => Date.parse(prepareAnswer().expiresAt));
      expect(await caught(pay(expired.send, params))).toMatchObject({ code: 'prepare-expired' });
      expired.expectNothingSent();
      const token = setup('token', 'session');
      await pay(token.send, params);
      expect(token.bitcoinSubmit.mock.calls[0]).toHaveProperty('2', 'session');
      const network = new ApiException(0, 'network', 'network');
      const attempts = setup('submitAttempts', 2);
      attempts.bitcoinSubmit.mockRejectedValue(network);
      expect(await caught(pay(attempts.send, params))).toMatchObject({ code: 'submit-unknown' });
      expect(attempts.bitcoinSubmit).toHaveBeenCalledTimes(2);
      const wait = jest.fn(() => 0);
      const backoff = setup('submitBackoffMs', wait);
      backoff.bitcoinSubmit.mockRejectedValueOnce(network);
      await pay(backoff.send, params);
      expect(wait).toHaveBeenCalledWith(0);
    });

    it.each(Object.keys(by))('signs with its %s', async (name) => {
      const context = setup(name, by[name]);
      await expect(pay(context.send, params)).resolves.toMatchObject({ txid: context.prepare.txid });
    });

    if (signing === 'keys') {
      it('searches no further than its scan', async () => {
        const context = setup('scan', 1);
        expect(await caught(pay(context.send, params))).toHaveProperty('code');
        context.expectNothingSent();
      });
    }
  });

  it('is read once from the options and the parameters', async () => {
    const wallet = walletApi();
    const options = instance({
      api: wallet.api,
      token: 'session',
      scan: 100,
      submitAttempts: 1,
      submitBackoffMs: () => 0,
      now: NOW,
      confirmTransaction: async () => PASSKEY,
      beforeSign: async () => true,
      ...by,
    });
    const payment = instance({ ...params, maxFee: wallet.prepare.fee, rbf: true });
    await expect(pay(sendWith(options.object), payment.object)).resolves.toMatchObject({ txid: wallet.prepare.txid });
    for (const { reads } of [options, payment]) expect(new Set(Object.values(reads))).toEqual(new Set([1]));
  });

  it('is confirmed again and submitted from any kind of object', async () => {
    const wallet = walletApi();
    const confirmation = instance({ ...PASSKEY, expiresAt: '2026-11-28T00:05:00.000Z' });
    const send = sendWith({ api: wallet.api, ...by, now: NOW, confirmTransaction: async () => confirmation.object });
    const { prepared, signed } = await pay(send, params);
    wallet.bitcoinSubmit.mockClear();
    const prepare = instance({ ...prepared.prepare }).object;
    const again = await send.confirmAndSubmit(
      instance({ ...prepared, prepare }).object as typeof prepared,
      instance({ ...signed }).object as typeof signed,
    );
    expect(again.prepared).toEqual(prepared);
    expect(again.signed).toEqual(signed);
    expect(wallet.bitcoinSubmit.mock.calls[0][1]).toStrictEqual({
      prepareId: wallet.prepare.prepareId,
      transactionHex: signed.hex,
      confirmation: PASSKEY,
    });
  });
});

it.each([undefined, null])('pays from the addresses of the keys when `wallet` is %p', async (none) => {
  const { by, params } = SIGNING.keys;
  const wallet = walletApi();
  const send = sendWith({ api: wallet.api, ...by, now: NOW });
  await expect(pay(send, { ...params, wallet: none })).resolves.toMatchObject({ txid: wallet.prepare.txid });
  expect(wallet.bitcoinPrepare.mock.calls[0][1]).toMatchObject({ addresses: OWN, changeAddress: CHANGE });
  // For a signer that is a payment without its wallet.
  const signer = sendWith({ api: wallet.api, ...SIGNING.signer.by, now: NOW });
  expect(await caught(pay(signer, { ...SEND_PARAMS, wallet: none }))).toMatchObject({ code: 'invalid-options' });
});

it('leaves a sale and addresses it cannot read to wallet-api', async () => {
  const refused = new ApiException(400, 'refused', 'AddressesInvalid');
  const { by, params } = SIGNING.keys;
  const wallet = walletApi();
  wallet.bitcoinPrepare.mockRejectedValueOnce(refused);
  const payment = { ...without(params, 'addresses'), sale: null };
  const send = sendWith({ api: wallet.api, ...by });
  expect(await caught(send.prepare(payment as unknown as typeof SEND_PARAMS))).toBe(refused);
  expect(wallet.bitcoinPrepare.mock.calls[0][1]).toMatchObject({ addresses: undefined, sale: null });
});

it('takes the account of a signer once: a later answer of it changes no check', async () => {
  const wallet = walletApi();
  const networks = ['regtest', 'mainnet'];
  const bitcoinAccount = jest
    .fn(() => ({ ...ACCOUNT.bitcoinAccount(), fingerprint: 'deadbeef' }))
    .mockReturnValueOnce(ACCOUNT.bitcoinAccount());
  const account = {
    get bitcoinNetwork() {
      return networks.length > 1 ? networks.shift() : networks[0];
    },
    bitcoinAccount,
    bitcoinAddress: (chain: 0 | 1, index: number) => RING.bitcoinAddress(chain, index + 1),
  };
  const send = sendWith({ api: wallet.api, account, signer: new KeyRingPsbtSigner(RING), now: NOW });
  await expect(pay(send, SEND_PARAMS)).resolves.toMatchObject({ txid: wallet.prepare.txid });
  expect(send.blockchain).toBe('BitcoinRegtest');
  expect(bitcoinAccount).toHaveBeenCalledTimes(1);
});
