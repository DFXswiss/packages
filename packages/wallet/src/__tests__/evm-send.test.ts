import { ApiException, type WalletEvmPayment, type WalletSubmitConfirmation } from '@dfx.swiss/core';
import { evmTransactionHash } from '../evm/evm-transaction';
import {
  EVM_NETWORKS,
  EvmPaymentRefusedError,
  EvmPaymentReview,
  EvmSend,
  EvmSendOptions,
  EvmSendParams,
  EvmSubmitError,
  KeyRing,
  SignedEvmPayment,
  signEvmTransaction,
  WalletError,
} from '../index';
import { bytesToHex, hexToBytes } from '../util/bytes';
import derivation from './fixtures/derivation-v1.json';
import fixture from './fixtures/evm-transactions.json';
import { FakeEvm } from './helpers/fake-evm';
import { FakeWalletServer } from './helpers/fake-wallet-server';

// `EvmSend` through the real client against a stand-in of wallet-api's EVM routes: the order of its steps, what it says
// after each kind of failure, and that it submits the bytes ethers and viem sign. The dishonest answers are in
// evm-send-dishonest-server.test.ts, the confirmation of each session kind in evm-confirmation.test.ts.

const KEYS = KeyRing.fromMnemonic(derivation.vectors[0].mnemonic, { bitcoinNetwork: 'mainnet' });
const OTHER_KEYS = KeyRing.fromMnemonic(derivation.vectors[1].mnemonic, { bitcoinNetwork: 'mainnet' });
const ADDRESS = KEYS.evm(0).address;
const RECIPIENT = '0x3535353535353535353535353535353535353535';
const ZCHF = '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const FIRST = '00000000-0000-4000-8000-000000000001';
const SECOND = '00000000-0000-4000-8000-000000000002';
const CONFIRMATION = { challengeId: 'evm-challenge', signature: 'c2ln' };
const TOKEN: EvmSendParams = {
  network: 'Ethereum',
  asset: { token: ZCHF },
  recipient: RECIPIENT,
  amount: 1_234_567n,
  fee: 'normal',
};
const vectorOf = (name: string) => {
  const found = [...fixture.vectors, ...fixture.simulated].find((vector) => vector.name === name);
  if (!found) throw new Error(`No vector ${name}`);
  return found;
};

function setup(options: Partial<EvmSendOptions<WalletSubmitConfirmation>> = {}) {
  const server = new FakeWalletServer();
  const { env = 'loc' } = options;
  const evm = new FakeEvm(server, ADDRESS, env === 'prd' ? 0 : undefined);
  const send = new EvmSend<WalletSubmitConfirmation>({
    api: server.api,
    keys: KEYS,
    env,
    token: 'session',
    pollMs: 0,
    submitBackoffMs: () => 0,
    ...options,
  });
  const confirm = jest.fn(async (_review: Readonly<EvmPaymentReview>) => true);
  return { server, evm, send, confirm };
}

async function refusalOf(run: Promise<unknown>): Promise<WalletError> {
  const outcome = await run.then(
    () => 'nothing was refused',
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(WalletError);
  return outcome as WalletError;
}

describe('EvmSend', () => {
  it.each([
    ['loc', 'Simulated Ethereum: EIP-1559, ZCHF'],
    ['dev', 'Simulated Ethereum: EIP-1559, ZCHF'],
    ['stg', 'Simulated Ethereum: EIP-1559, ZCHF'],
    ['prd', 'Ethereum: EIP-1559, ZCHF'],
  ] as const)('pays in %s with the bytes of the vector "%s"', async (env, name) => {
    const { server, evm, send, confirm } = setup({ env });
    const vector = vectorOf(name);
    const { payment, signed, kept, review } = await send.send(TOKEN, confirm);
    expect(signed).toEqual({
      network: 'Ethereum',
      prepareId: FIRST,
      expiresAt: evm.expiresAt,
      transaction: vector.rawTransaction,
      hash: vector.hash,
    });
    expect(payment).toMatchObject({ prepareId: FIRST, state: 'queued', hash: vector.hash });
    expect(kept).toEqual({ asset: { token: ZCHF }, recipient: RECIPIENT, amount: '1234567', nonce: '9' });
    expect(evm.log).toEqual(['account', 'prepare', 'submit']);
    expect(JSON.parse(server.requests[1].body as string)).toEqual({
      assetId: 'Ethereum:ZCHF',
      recipient: RECIPIENT,
      fee: 'normal',
      amount: '1234567',
    });
    expect(evm.submitted).toEqual([{ prepareId: FIRST, transaction: vector.rawTransaction }]);
    expect(server.requests.every(({ headers }) => headers.Authorization === 'Bearer session')).toBe(true);
    expect(confirm).toHaveBeenCalledWith(review);
    expect(Object.isFrozen(review) && Object.isFrozen(review.summary) && Object.isFrozen(kept)).toBe(true);
    expect(review).toMatchObject({
      network: 'Ethereum',
      kind: 'payment',
      feeCeiling: 65_000n * 30_000_000_000n,
      l1DataFee: 0n,
      expiresAt: evm.expiresAt,
      summary: { recipient: RECIPIENT, amount: 1_234_567n, token: { symbol: 'ZCHF' }, signingHash: vector.signingHash },
    });
    expect(review).not.toHaveProperty('fiat');
  });

  it('pays on every network of the environment, in the native coin and in the type of the network', async () => {
    for (const { blockchain } of EVM_NETWORKS) {
      const { send, confirm } = setup();
      const { review } = await send.send({ ...TOKEN, network: blockchain, asset: 'native', amount: '5' }, confirm);
      expect(review.summary).toMatchObject({
        call: 'native-transfer',
        amount: 5n,
        type: blockchain === 'BinanceSmartChain' ? 'legacy' : 'eip1559',
        network: { blockchain },
      });
      expect(review.summary.network.chainId).toBeGreaterThan(900_000_000);
    }
  });

  it('asks for everything with max, shows the amount wallet-api names, and passes the other parameters on', async () => {
    const { server, evm, send, confirm } = setup();
    const fiat = { chf: { amount: '1.00', fee: null }, eur: { amount: '1.05', fee: '0.01' }, testValue: true };
    evm.change.prepare = (answer) => ({ ...answer, fiat });
    const params: EvmSendParams = {
      ...TOKEN,
      asset: 'native',
      amount: 'max',
      allowOwnDestination: true,
      maxFee: 10n ** 18n,
    };
    const { review, kept } = await send.send(params, confirm);
    expect(JSON.parse(server.requests[1].body as string)).toEqual({
      assetId: 'Ethereum:ETH',
      recipient: RECIPIENT,
      fee: 'normal',
      max: true,
      allowOwnDestination: true,
    });
    expect(review.summary.amount).toBe(evm.balance - review.feeCeiling);
    expect(review.fiat).toEqual(fiat);
    expect(kept).toMatchObject({ asset: 'native', amount: String(review.summary.amount) });
  });

  it('lets nobody who is shown the review change the token of the kept payment', async () => {
    const { send } = setup();
    let changed: boolean | undefined;
    const { kept, review } = await send.send(TOKEN, ({ payment }) => {
      changed = Reflect.set(payment.asset as object, 'token', USDT);
      return true;
    });
    expect(changed).toBe(false);
    expect(kept.asset).toEqual({ token: ZCHF });
    expect(review.payment.asset).toEqual({ token: ZCHF });
  });

  it('counts the L1 data fee within the ceiling the user confirms', async () => {
    const { evm, send, confirm } = setup();
    evm.l1DataFee = 7n * 10n ** 12n;
    const { review } = await send.send({ ...TOKEN, network: 'Optimism', asset: 'native' }, confirm);
    expect(review.l1DataFee).toBe(evm.l1DataFee);
    expect(review.feeCeiling).toBe(review.summary.maxFee + evm.l1DataFee);
  });

  it('runs the review, then the confirmation, then the signature, and submits what the gate answered', async () => {
    const order: string[] = [];
    const gate = jest.fn(async () => {
      order.push('gate');
      return { ...CONFIRMATION, expiresAt: 'x' };
    });
    const { evm, send } = setup({ confirmTransaction: gate });
    const { signed } = await send.send(TOKEN, async () => {
      order.push('review');
      return true;
    });
    expect(order).toEqual(['review', 'gate']);
    const { signingHash } = vectorOf('Simulated Ethereum: EIP-1559, ZCHF');
    expect(gate).toHaveBeenCalledWith({ network: 'Ethereum', prepareId: FIRST, signingHash });
    // `expiresAt` is for this device alone.
    expect(evm.submitted[0].confirmation).toEqual(CONFIRMATION);
    expect(signed.confirmation).toMatchObject(CONFIRMATION);
  });

  it('submits without a confirmation when the gate answers none, as while the feature is off', async () => {
    const { evm, send, confirm } = setup({ confirmTransaction: async () => undefined });
    const { signed } = await send.send(TOKEN, confirm);
    expect(evm.submitted[0]).not.toHaveProperty('confirmation');
    expect(signed).not.toHaveProperty('confirmation');
  });

  it('waits for the estimate, also over a look that gets no answer', async () => {
    const { evm, send, confirm } = setup();
    evm.estimating = 2;
    evm.failures.payment = ['offline', { status: 502, code: 'BadGateway' }];
    await send.send(TOKEN, confirm);
    expect(evm.log.filter((entry) => entry === `payment:${FIRST}`)).toHaveLength(4);
  });

  it('keeps its own options and the object their functions belong to', async () => {
    class Options {
      readonly env = 'loc' as const;
      readonly keys = KEYS;
      readonly token = 'session';
      readonly offset = 0;
      constructor(readonly api: FakeWalletServer['api']) {}
      now(): number {
        return Date.now() + this.offset;
      }
    }
    const server = new FakeWalletServer();
    new FakeEvm(server, ADDRESS);
    const options = new Options(server.api);
    const send = new EvmSend(options);
    Object.assign(options, { env: 'prd' });
    expect((await send.send(TOKEN, () => true)).payment.state).toBe('queued');
  });

  describe('replacements', () => {
    it('speeds a payment up and stops it with the same nonce, as ethers and viem sign them', async () => {
      for (const withKept of [true, false]) {
        const { server, evm, send, confirm } = setup();
        const { kept } = await send.send(TOKEN, confirm);
        const target = { network: 'Ethereum' as const, prepareId: FIRST, ...(withKept ? { kept } : {}) };
        const faster = await send.speedUp({ ...target, fee: 'fast' }, confirm);
        expect(faster.signed.transaction).toBe(vectorOf('Simulated Ethereum: speed-up, ZCHF').rawTransaction);
        expect(faster.signed.prepareId).toBe(SECOND);
        expect(faster.review).toMatchObject({ kind: 'speedUp', summary: { nonce: 9n, amount: 1_234_567n } });
        expect(JSON.parse(server.requests[3].body as string)).toEqual({ fee: 'fast' });
        expect(faster.kept).toEqual(kept);

        const stopped = await send.cancelPayment(target, confirm);
        expect(stopped.signed.transaction).toBe(vectorOf('Simulated Ethereum: cancel').rawTransaction);
        expect(stopped.review).toMatchObject({
          kind: 'cancel',
          summary: { call: 'cancel', recipient: ADDRESS, amount: 0n, nonce: 9n },
          payment: kept,
        });
        expect(evm.released).toEqual([]);
      }
    });

    it('replaces the newest version, and a cancel by a dearer cancel', async () => {
      const { send, confirm } = setup();
      await send.send(TOKEN, confirm);
      await send.speedUp({ network: 'Ethereum', prepareId: FIRST, fee: 'fast' }, confirm);
      const third = await send.cancelPayment({ network: 'Ethereum', prepareId: SECOND }, confirm);
      const fourth = await send.cancelPayment({ network: 'Ethereum', prepareId: third.signed.prepareId }, confirm);
      expect(fourth.review.summary.maxFeePerGas).toBeGreaterThan(third.review.summary.maxFeePerGas);
      expect(fourth.review.summary.nonce).toBe(9n);
    });

    it('replaces a legacy payment on BNB Smart Chain, in the native coin and in a token', async () => {
      for (const asset of ['native', { token: USDT }] as const) {
        const { send, confirm } = setup();
        await send.send({ ...TOKEN, network: 'BinanceSmartChain', asset }, confirm);
        const target = { network: 'BinanceSmartChain' as const, prepareId: FIRST };
        const { review } = await send.speedUp({ ...target, fee: 'fast' }, confirm);
        expect(review.summary).toMatchObject({ type: 'legacy', maxFeePerGas: 4_000_000_000n, nonce: 9n });
        expect((await send.cancelPayment(target, confirm)).review.summary.call).toBe('cancel');
      }
    });
  });

  describe('before the signature', () => {
    const later = () => {
      let at = Date.now();
      return { now: () => at, pass: () => (at += 3_600_000) };
    };

    it('signs nothing and releases the payment when the review is declined', async () => {
      for (const answer of [false, undefined, 1, 'true']) {
        const gate = jest.fn();
        const { evm, send } = setup({ confirmTransaction: gate });
        expect((await refusalOf(send.send(TOKEN, () => answer as never))).code).toBe('send-cancelled');
        expect(gate).not.toHaveBeenCalled();
        expect(evm.submitted).toEqual([]);
        expect(evm.released).toEqual([FIRST]);
      }
    });

    it('signs nothing and releases the payment when the review or the confirmation throws', async () => {
      const failure = new Error('dismissed');
      const reject = async () => Promise.reject(failure);
      const throwing = () => {
        throw failure;
      };
      for (const [confirm, gate] of [
        [reject, undefined],
        [throwing, undefined],
        [() => true, reject],
      ] as const) {
        const { evm, send } = setup({ confirmTransaction: gate });
        await expect(send.send(TOKEN, confirm)).rejects.toBe(failure);
        expect(evm.submitted).toEqual([]);
        expect(evm.released).toEqual([FIRST]);
      }
    });

    it('says the failure also when the release fails', async () => {
      const { evm, send } = setup();
      evm.failures.release = ['offline'];
      expect((await refusalOf(send.send(TOKEN, () => false))).code).toBe('send-cancelled');
    });

    it('signs nothing that expired during the review or during the confirmation', async () => {
      const review = later();
      const first = setup({ now: review.now });
      const gate = jest.fn();
      expect((await refusalOf(first.send.send(TOKEN, () => !!review.pass()))).code).toBe('prepare-expired');
      expect(gate).not.toHaveBeenCalled();
      expect(first.evm.released).toEqual([FIRST]);

      const clock = later();
      const confirmTransaction = async () => {
        clock.pass();
        return CONFIRMATION;
      };
      const second = setup({ now: clock.now, confirmTransaction });
      expect((await refusalOf(second.send.send(TOKEN, () => true))).code).toBe('prepare-expired');
      expect(second.evm.submitted).toEqual([]);
      expect(second.evm.released).toEqual([FIRST]);
    });

    it('signs nothing for a payment whose time cannot be read', async () => {
      const { evm, send, confirm } = setup();
      evm.expiresAt = 'soon';
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('prepare-expired');
      expect(evm.submitted).toEqual([]);
    });

    it('says what is missing for the fee when wallet-api refuses the payment, and releases nothing', async () => {
      const { evm, send, confirm } = setup();
      evm.estimating = 1;
      evm.refusal = {
        code: 'InsufficientFundsForFee',
        assetId: 'Ethereum:ETH',
        required: '1950000000000000',
        available: '950000000000000',
        missing: '1000000000000000',
      };
      const error = await refusalOf(send.send(TOKEN, confirm));
      expect(error).toBeInstanceOf(EvmPaymentRefusedError);
      expect(error).toMatchObject({ code: 'evm-payment-refused', refusal: evm.refusal });
      expect(error.message).toContain('InsufficientFundsForFee');
      expect(confirm).not.toHaveBeenCalled();
      expect(evm.released).toEqual([]);
    });

    it('names a refusal without a reason as such', async () => {
      const { evm, send, confirm } = setup();
      evm.change.prepare = (answer) => ({ ...answer, state: 'refused', refusal: undefined });
      expect(await refusalOf(send.send(TOKEN, confirm))).toMatchObject({ code: 'evm-payment-refused', refusal: null });
    });

    it('gives an estimate up that never comes', async () => {
      const { evm, send, confirm } = setup();
      evm.estimating = 1000;
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('evm-estimate-timeout');
      expect(evm.log.filter((entry) => entry === `payment:${FIRST}`)).toHaveLength(35);
      expect(evm.released).toEqual([FIRST]);
    });

    it.each([
      ['a family that is off', 'account', { status: 403, code: 'WalletFamilyDisabled' }],
      ['a network that is off', 'prepare', { status: 403, code: 'WalletNetworkDisabled' }],
      ['a payment that is still open', 'prepare', { status: 409, code: 'PaymentUnresolved', prepareId: 'p' }],
      ['a stale chain', 'payment', { status: 503, code: 'ChainSyncStale', userMessage: 'Later.', retryable: true }],
      ['no answer to the prepare', 'prepare', 'offline'],
    ] as const)('passes the error of wallet-api on unchanged: %s', async (_title, route, failure) => {
      const { evm, send, confirm } = setup();
      evm.estimating = 1;
      evm.failures[route] = [failure];
      const error = await send.send(TOKEN, confirm).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiException);
      if (failure !== 'offline') expect(error).toMatchObject({ statusCode: failure.status, code: failure.code });
      expect(confirm).not.toHaveBeenCalled();
    });

    it.each<[title: string, code: string, change: object]>([
      ['another network', 'evm-unsupported-chain', { network: 'Gnosis' }],
      ['a token that is not pinned', 'evm-contract-not-pinned', { asset: { token: RECIPIENT } }],
      ['a token of another network', 'evm-contract-not-pinned', { asset: { token: USDT } }],
      ['an asset that is neither', 'evm-invalid-intent', { asset: 'ETH' }],
      ['a recipient that is no address', 'evm-invalid-address', { recipient: 'example.eth' }],
      ['a token as recipient', 'evm-invalid-recipient', { recipient: ZCHF }],
      ['an amount of zero', 'evm-invalid-intent', { amount: 0n }],
      ['an amount as number', 'evm-invalid-intent', { amount: 5 }],
      ['another fee choice', 'evm-invalid-intent', { fee: 'fastest' }],
      ['a maximum fee that is no number', 'evm-invalid-intent', { maxFee: 'all' }],
      ['a misspelt parameter', 'evm-unexpected-field', { maxfee: 1n }],
    ])('refuses %s with %s before anything is asked', async (_title, code, change) => {
      const { server, send, confirm } = setup();
      expect((await refusalOf(send.send({ ...TOKEN, ...change } as never, confirm))).code).toBe(code);
      expect(server.requests).toEqual([]);
    });

    it.each<[title: string, code: string, change: object]>([
      ['no payment', 'evm-invalid-intent', { prepareId: undefined }],
      ['another network', 'evm-unsupported-chain', { network: 'Bitcoin' }],
      ['another fee choice', 'evm-invalid-intent', { fee: undefined }],
      ['a kept payment that is none', 'evm-invalid-intent', { kept: 'payment' }],
      [
        'a kept payment without a nonce',
        'evm-invalid-intent',
        { kept: { asset: 'native', recipient: 'r', amount: '1' } },
      ],
      ['a kept payment without an asset', 'evm-invalid-intent', { kept: { recipient: 'r', amount: '1', nonce: '1' } }],
    ])('refuses a speed-up of %s with %s before anything is asked', async (_title, code, change) => {
      const { server, send, confirm } = setup();
      const params = { network: 'Ethereum', prepareId: FIRST, fee: 'fast', ...change } as never;
      expect((await refusalOf(send.speedUp(params, confirm))).code).toBe(code);
      expect(server.requests).toEqual([]);
    });

    it('refuses missing parameters, and a cancel with a fee choice', async () => {
      const { send, confirm } = setup();
      expect((await refusalOf(send.send(undefined as never, confirm))).code).toBe('evm-invalid-intent');
      const params = { network: 'Ethereum', prepareId: FIRST, fee: 'fast' } as never;
      expect((await refusalOf(send.cancelPayment(params, confirm))).code).toBe('evm-unexpected-field');
    });

    it('knows no network in an unknown environment', async () => {
      const { send, confirm } = setup({ env: 'test' as never });
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('evm-unsupported-chain');
    });
  });

  describe('end() and release()', () => {
    /** A promise the test settles. */
    function pending<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => (resolve = settle));
      return { promise, resolve };
    }
    /**
     * One turn of the event loop. The stand-in answers without a timer, so by then every request that was still under
     * way has arrived: for a test that nothing more came.
     */
    const drained = () => new Promise((resolve) => setImmediate(resolve));

    it('ends a payment during its review or its confirmation, signs nothing and releases it', async () => {
      for (const at of ['review', 'gate'] as const) {
        const open = pending<true>();
        const reached = pending<void>();
        const wait = () => {
          reached.resolve();
          return open.promise;
        };
        const { evm, send } = setup({
          confirmTransaction: async () => (at === 'gate' ? (await wait()) && CONFIRMATION : CONFIRMATION),
        });
        const run = refusalOf(send.send(TOKEN, () => (at === 'review' ? wait() : true)));
        await reached.promise;
        send.end();
        expect((await run).code).toBe('sign-check-refused');
        open.resolve(true);
        await evm.arrived(`release:${FIRST}`);
        await drained();
        expect(evm.submitted).toEqual([]);
        expect(evm.released).toEqual([FIRST]);
      }
    });

    it('asks and signs nothing more when the payment is ended between two steps', async () => {
      // The clock is read right before the confirmation, and again right before the signature.
      for (const endAt of [1, 2]) {
        let reads = 0;
        const gate = jest.fn(async () => CONFIRMATION);
        const { evm, send } = setup({
          now: () => {
            if (++reads === endAt) send.end();
            return Date.now();
          },
          confirmTransaction: gate,
        });
        expect((await refusalOf(send.send(TOKEN, () => true))).code).toBe('sign-check-refused');
        expect(gate).toHaveBeenCalledTimes(endAt - 1);
        await evm.arrived(`release:${FIRST}`);
        expect(evm.submitted).toEqual([]);
        expect(evm.released).toEqual([FIRST]);
      }
    });

    it('ends a call whose parameters call end() while they are read, and asks nothing', async () => {
      const gate = jest.fn(async () => CONFIRMATION);
      const { server, send, confirm } = setup({ confirmTransaction: gate });
      const ending = <T extends object>(value: T, name: keyof T): T => {
        const given = value[name];
        const get = () => {
          send.end();
          return given;
        };
        return Object.defineProperty({ ...value }, name, { get, enumerable: true });
      };
      const target = { network: 'Ethereum' as const, prepareId: FIRST };
      const kept = { asset: { token: ZCHF }, recipient: RECIPIENT, amount: '1234567', nonce: '9' };
      for (const run of [
        () => send.send(ending(TOKEN, 'network'), confirm),
        () => send.send({ ...TOKEN, asset: ending({ token: ZCHF }, 'token') }, confirm),
        () => send.speedUp(ending({ ...target, fee: 'fast' as const }, 'fee'), confirm),
        () => send.speedUp({ ...target, fee: 'fast', kept: ending(kept, 'nonce') }, confirm),
        () => send.cancelPayment(ending(target, 'prepareId'), confirm),
        () => send.cancelPayment({ ...target, kept: ending(kept, 'asset') }, confirm),
      ]) {
        expect((await refusalOf(run())).code).toBe('sign-check-refused');
      }
      expect(server.requests).toEqual([]);
      expect(confirm).not.toHaveBeenCalled();
      expect(gate).not.toHaveBeenCalled();
      // Only the calls that were being read ended.
      expect((await send.send(TOKEN, confirm)).payment.state).toBe('queued');
    });

    it('releases a payment whose prepare answers after the end', async () => {
      const { server, evm, send, confirm } = setup();
      const open = pending<void>();
      const reached = pending<void>();
      const prepare = server.api.evmPrepare.bind(server.api);
      jest.spyOn(server.api, 'evmPrepare').mockImplementation(async (...args) => {
        reached.resolve();
        await open.promise;
        return prepare(...args);
      });
      const run = refusalOf(send.send(TOKEN, confirm));
      await reached.promise;
      send.end();
      expect((await run).code).toBe('sign-check-refused');
      open.resolve();
      await evm.arrived(`release:${FIRST}`);
      expect(confirm).not.toHaveBeenCalled();
      expect(evm.released).toEqual([FIRST]);
    });

    it('starts nothing more for a payment that was ended before its next step', async () => {
      const { server, evm, send, confirm } = setup();
      jest.spyOn(server.api, 'evmAccount').mockImplementation((async () => {
        send.end();
        return { network: 'Ethereum', address: ADDRESS, chainId: 900_000_001 };
      }) as never);
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('sign-check-refused');
      await drained();
      expect(evm.log).toEqual([]);
    });

    it('leaves a submit that started to its answer', async () => {
      const { server, evm, send, confirm } = setup();
      const open = pending<void>();
      const reached = pending<void>();
      const submit = server.api.evmSubmit.bind(server.api);
      jest.spyOn(server.api, 'evmSubmit').mockImplementation(async (...args) => {
        reached.resolve();
        await open.promise;
        return submit(...args);
      });
      const run = send.send(TOKEN, confirm);
      await reached.promise;
      send.end();
      open.resolve();
      expect((await run).payment.state).toBe('queued');
      expect(evm.released).toEqual([]);
      // Nothing is left to end.
      send.end();
    });

    it('releases a prepared payment once, and ends the call that has it', async () => {
      const { evm, send } = setup();
      const open = pending<boolean>();
      const reached = pending<void>();
      const review = () => {
        reached.resolve();
        return open.promise;
      };
      const run = refusalOf(send.send(TOKEN, review));
      await reached.promise;
      await send.release('Ethereum', SECOND);
      await send.release('Base', FIRST);
      await send.release('Ethereum', FIRST);
      send.end();
      expect((await run).code).toBe('send-cancelled');
      expect(evm.released).toEqual([SECOND, FIRST, FIRST]);
      evm.failures.release = [{ status: 409, code: 'PrepareAlreadySubmitted' }];
      await expect(send.release('Ethereum', FIRST)).rejects.toMatchObject({ code: 'PrepareAlreadySubmitted' });
    });
  });

  describe('the submit', () => {
    const REFUSED = { status: 409, code: 'NonceTaken', userMessage: 'The payment is outdated.', retryable: false };
    const INVALID = {
      status: 400,
      code: 'TransactionConfirmationInvalid',
      userMessage: 'Not valid. Nothing was sent.',
      retryable: false,
    };

    it('repeats a lost answer with the same bytes and the same confirmation', async () => {
      const gate = jest.fn(async () => CONFIRMATION);
      const { evm, send, confirm } = setup({ confirmTransaction: gate });
      evm.failures.submit = ['lost', 'offline', { status: 503, code: 'ServiceUnavailable' }];
      const { payment } = await send.send(TOKEN, confirm);
      expect(payment.state).toBe('queued');
      expect(evm.submitted).toHaveLength(2);
      expect(evm.submitted[1]).toEqual(evm.submitted[0]);
      expect(gate).toHaveBeenCalledTimes(1);
    });

    it('leaves the outcome open when no answer comes, and hands the signed payment out for a later submit', async () => {
      const { evm, send, confirm } = setup({ submitAttempts: 2 });
      evm.failures.submit = ['lost', 'lost'];
      const error = (await refusalOf(send.send(TOKEN, confirm))) as EvmSubmitError;
      expect(error).toBeInstanceOf(EvmSubmitError);
      expect(error).toMatchObject({ code: 'submit-unknown', cause: expect.any(ApiException) });
      expect(evm.released).toEqual([]);

      // After a reload: from storage, with another instance.
      const kept = JSON.parse(JSON.stringify(error.signed)) as SignedEvmPayment;
      const again = new EvmSend({ api: evm.server.api, keys: KEYS, env: 'loc' });
      expect(await again.submit(kept, { outcomeUnknown: true })).toMatchObject({ state: 'queued', hash: kept.hash });
      expect(evm.submitted[2]).toEqual(evm.submitted[0]);
      expect(await again.outcome(kept)).toMatchObject({ state: 'queued' });
      expect(await again.payment(kept)).toMatchObject({ state: 'queued' });
    });

    it('hands the signed payment out when the backoff or the clock of the app fails after a lost answer', async () => {
      const throwing = () => {
        throw new Error('secret');
      };
      const vector = vectorOf('Simulated Ethereum: EIP-1559, ZCHF');
      let sent = () => 0;
      for (const options of [
        { submitBackoffMs: throwing },
        { submitBackoffMs: () => 1n as never },
        { submitBackoffMs: () => NaN },
        { now: () => (sent() > 0 ? throwing() : Date.now()) },
      ]) {
        sent = () => 0;
        const { server, evm, send, confirm } = setup(options);
        sent = () => evm.submitted.length;
        const expectOpen = async (run: Promise<unknown>) => {
          const error = (await refusalOf(run)) as EvmSubmitError;
          expect(error).toBeInstanceOf(EvmSubmitError);
          expect(error).toMatchObject({ code: 'submit-unknown', cause: expect.any(ApiException) });
          expect(error.signed).toMatchObject({
            prepareId: FIRST,
            transaction: vector.rawTransaction,
            hash: vector.hash,
          });
          return error.signed;
        };
        evm.failures.submit = ['lost', 'lost'];
        const signed = await expectOpen(send.send(TOKEN, confirm));
        // The same for a payment that is submitted again.
        await expectOpen(send.submit(signed, { outcomeUnknown: true }));
        expect(evm.submitted).toHaveLength(2);
        expect(evm.released).toEqual([]);
        const again = new EvmSend({ api: server.api, keys: KEYS, env: 'loc' });
        expect(await again.outcome(signed)).toMatchObject({ state: 'queued', hash: vector.hash });
      }
    });

    it('stops repeating when the prepared payment runs out', async () => {
      const { evm, send, confirm } = setup({ submitBackoffMs: () => 3_600_000 });
      evm.failures.submit = ['offline'];
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('submit-unknown');
      expect(evm.log.filter((entry) => entry === 'submit')).toHaveLength(1);
    });

    it('waits longer after each attempt by default', async () => {
      jest.useFakeTimers();
      try {
        const { evm, send, confirm } = setup({ submitBackoffMs: undefined });
        const submits = () => evm.log.filter((entry) => entry === 'submit').length;
        evm.failures.submit = Array(5).fill('offline');
        const run = send.send(TOKEN, confirm);
        await jest.advanceTimersByTimeAsync(0);
        for (const [before, wait] of [500, 1000, 2000, 4000, 8000].entries()) {
          await jest.advanceTimersByTimeAsync(wait - 1);
          expect(submits()).toBe(before + 1);
          await jest.advanceTimersByTimeAsync(1);
          expect(submits()).toBe(before + 2);
        }
        expect((await run).payment.state).toBe('queued');
      } finally {
        jest.useRealTimers();
      }
    });

    it('says that nothing was sent when wallet-api refuses the transaction', async () => {
      for (const failure of [REFUSED, { status: 400, code: 'BadRequest' }]) {
        const { evm, send, confirm } = setup();
        evm.failures.submit = [failure];
        const error = await refusalOf(send.send(TOKEN, confirm));
        expect(error).toMatchObject({ code: 'submit-refused', signed: { prepareId: FIRST } });
        expect(evm.released).toEqual([]);
      }
    });

    it('leaves the outcome open and repeats nothing when status and body of an answer differ', async () => {
      for (const failure of [
        { status: 502, code: 'BadRequest', statusCode: 400 },
        { status: 400, code: 'BadRequest', statusCode: 502 },
        { status: 400, code: 'BadRequest', statusCode: '400' },
        { ...REFUSED, statusCode: 502 },
        { ...REFUSED, retryable: true, statusCode: 503 },
        { ...INVALID, statusCode: 502 },
      ]) {
        const { evm, send, confirm } = setup();
        evm.failures.submit = [failure];
        const error = (await refusalOf(send.send(TOKEN, confirm))) as EvmSubmitError;
        expect(error).toMatchObject({ code: 'submit-unknown', refusal: undefined, signed: { prepareId: FIRST } });
        expect(error.cause).toMatchObject({ httpStatus: failure.status, statusConflict: true });
        expect(error.message).not.toMatch(/nothing was sent/i);
        expect(evm.log.filter((entry) => entry === 'submit')).toHaveLength(1);
        expect(evm.released).toEqual([]);
      }
    });

    it('takes a final refusal for the outcome also after a lost answer, but no other one', async () => {
      const { evm, send, confirm } = setup();
      evm.failures.submit = ['offline', REFUSED];
      expect(await refusalOf(send.send(TOKEN, confirm))).toMatchObject({
        code: 'submit-refused',
        message: REFUSED.userMessage,
        refusal: { code: 'NonceTaken' },
      });
      evm.failures.submit = ['offline', { ...REFUSED, retryable: true }];
      expect(await refusalOf(send.send(TOKEN, confirm))).toMatchObject({
        code: 'submit-unknown',
        refusal: { code: 'NonceTaken' },
      });
      evm.failures.submit = [{ ...REFUSED, retryable: true }];
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('submit-refused');
    });

    it('releases a payment whose confirmation is refused, unless an answer was lost before', async () => {
      const { evm, send, confirm } = setup();
      evm.failures.submit = [INVALID];
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('submit-refused');
      expect(evm.released).toEqual([FIRST]);

      evm.failures.submit = ['lost', INVALID];
      const error = await refusalOf(send.send(TOKEN, confirm));
      expect(error.code).toBe('submit-unknown');
      expect(error.message).not.toMatch(/nothing was sent/i);
      expect(evm.released).toEqual([FIRST]);
    });

    it('leaves the outcome open for an error that is no answer of wallet-api', async () => {
      const { server, send, confirm } = setup();
      jest.spyOn(server.api, 'evmSubmit').mockRejectedValue(new Error('broken'));
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('submit-unknown');
    });

    it('submits only bytes this wallet signed for the network, with their hash', async () => {
      const { evm, send, confirm } = setup();
      const { signed } = await send.send(TOKEN, confirm);
      const vector = vectorOf('Simulated Ethereum: EIP-1559, ZCHF');
      const foreign = { ...vector.intent, from: OTHER_KEYS.evm(0).address };
      const other = signEvmTransaction(OTHER_KEYS, {
        intent: foreign as never,
        prepared: { ...vector.prepared, from: foreign.from } as never,
        env: 'loc',
      });
      const mainnet = vectorOf('Ethereum: EIP-1559, ZCHF');
      const requests = evm.log.length;
      for (const [change, code] of [
        [{ transaction: other.rawTransaction, hash: other.hash }, 'evm-signature-invalid'],
        [{ transaction: mainnet.rawTransaction, hash: mainnet.hash }, 'evm-signature-invalid'],
        [{ hash: other.hash }, 'evm-signature-invalid'],
        [{ network: 'Base' }, 'evm-signature-invalid'],
        [{ network: 'Bitcoin' }, 'evm-unsupported-chain'],
        [{ transaction: signed.transaction.slice(0, -2) }, 'invalid-rlp'],
        [{ transaction: signed.transaction.slice(2) }, 'invalid-evm-transaction'],
        [{ transaction: `0x${'00'.repeat(2000)}` }, 'invalid-evm-transaction'],
        [{ transaction: undefined }, 'invalid-evm-transaction'],
      ] as const) {
        expect((await refusalOf(send.submit({ ...signed, ...change } as never))).code).toBe(code);
      }
      expect((await refusalOf(send.submit(null as never))).code).toBe('evm-signature-invalid');
      expect(evm.log).toHaveLength(requests);
      expect(`0x${bytesToHex(evmTransactionHash(hexToBytes(signed.transaction.slice(2))))}`).toBe(signed.hash);
    });
  });

  describe('account(), payment() and outcome()', () => {
    it('answers the account of this wallet and refuses any other one', async () => {
      const { evm, send } = setup();
      expect(send.address).toBe(ADDRESS);
      expect(await send.account('Base')).toMatchObject({ network: 'Base', address: ADDRESS, chainId: 900_008_453 });
      for (const [change, code] of [
        [{ address: RECIPIENT }, 'account-mismatch'],
        [{ address: null }, 'account-mismatch'],
        [{ network: 'Polygon' }, 'account-mismatch'],
        [{ chainId: 8453 }, 'evm-wrong-chain'],
      ] as const) {
        evm.change.account = (answer) => ({ ...answer, ...change });
        expect((await refusalOf(send.account('Base'))).code).toBe(code);
      }
      evm.change.account = () => null;
      expect((await refusalOf(send.account('Base'))).code).toBe('account-mismatch');
    });

    it('prepares nothing for a session with another address', async () => {
      const { evm, send, confirm } = setup();
      evm.change.account = (answer) => ({ ...answer, address: RECIPIENT });
      expect((await refusalOf(send.send(TOKEN, confirm))).code).toBe('account-mismatch');
      expect(evm.log).toEqual(['account']);
    });

    it('refuses a state of another payment, network or transaction', async () => {
      const { evm, send, confirm } = setup();
      const { signed } = await send.send(TOKEN, confirm);
      for (const change of [
        { prepareId: SECOND },
        { network: 'Base' },
        { hash: `0x${'ab'.repeat(32)}` },
        { hash: null },
      ]) {
        evm.change = {
          payment: (answer: WalletEvmPayment) => ({ ...answer, ...change }),
          submit: (answer: WalletEvmPayment) => ({ ...answer, ...change }),
        };
        expect((await refusalOf(send.payment(signed))).code).toBe('prepare-mismatch');
        expect((await refusalOf(send.outcome(signed))).code).toBe('prepare-mismatch');
      }
      evm.change = { payment: () => 'nothing' };
      const { network, prepareId } = signed;
      expect((await refusalOf(send.payment({ network, prepareId }))).code).toBe('prepare-mismatch');
    });

    it('asks for nothing without a payment to look at', async () => {
      const { evm, send } = setup();
      const target = { network: 'Ethereum', prepareId: FIRST };
      for (const [given, code] of [
        [undefined, 'evm-invalid-intent'],
        [{ ...target, prepareId: undefined }, 'evm-invalid-intent'],
        [{ ...target, hash: 5 }, 'evm-invalid-intent'],
        [{ ...target, network: 'Bitcoin' }, 'evm-unsupported-chain'],
      ] as const) {
        expect((await refusalOf(send.payment(given as never))).code).toBe(code);
        expect((await refusalOf(send.outcome(given as never))).code).toBe(code);
      }
      expect(evm.log).toEqual([]);
    });

    it('passes on that nothing was submitted', async () => {
      const { evm, send } = setup();
      evm.failures.submit = [{ status: 409, code: 'PaymentNotSubmitted' }];
      const target = { network: 'Ethereum' as const, prepareId: FIRST };
      await expect(send.outcome(target)).rejects.toMatchObject({ code: 'PaymentNotSubmitted' });
    });
  });

  // Getters and proxy traps are foreign code: what they throw becomes a refusal of this package, without its message.
  describe('objects that cannot be read', () => {
    const throwing = () => {
      throw new TypeError('secret');
    };
    const broken = <T extends object>(value: T, name: keyof T): T =>
      Object.defineProperty({ ...value }, name, { get: throwing, enumerable: true });
    const proxied = <T extends object>(value: T): T => new Proxy(value, { ownKeys: throwing, get: throwing });
    /** Read by nobody but the package: a promise may hand it on. */
    const thenable = <T extends object>(value: T): T =>
      new Proxy(value, { get: (_, name) => (name === 'then' ? undefined : throwing()) });

    async function expectUnreadable(run: Promise<unknown>) {
      const error = await refusalOf(run);
      expect(error).toMatchObject({ code: 'evm-unreadable-input', message: 'The given object cannot be read' });
      expect(error.cause).toBeUndefined();
    }

    it('refuses the options', async () => {
      const options = { api: new FakeWalletServer().api, keys: KEYS, env: 'loc' as const, now: Date.now };
      const unbindable = Object.defineProperty(() => 0, 'bind', { get: throwing });
      for (const given of [broken(options, 'env'), proxied(options), { ...options, now: unbindable }]) {
        await expectUnreadable((async () => new EvmSend(given))());
      }
    });

    it('refuses the parameters, before anything is asked', async () => {
      const { evm, send, confirm } = setup();
      const target = { network: 'Ethereum' as const, prepareId: FIRST };
      const kept = { asset: 'native' as const, recipient: RECIPIENT, amount: '1', nonce: '9' };
      const revoked = Proxy.revocable({ ...TOKEN }, {});
      revoked.revoke();
      for (const run of [
        () => send.send(broken(TOKEN, 'recipient'), confirm),
        () => send.send({ ...TOKEN, asset: broken({ token: ZCHF }, 'token') }, confirm),
        () => send.send(revoked.proxy, confirm),
        () => send.speedUp(broken({ ...target, fee: 'fast' as const }, 'fee'), confirm),
        () => send.cancelPayment({ ...target, kept: broken(kept, 'nonce') }, confirm),
        () => send.payment(broken(target, 'prepareId')),
        () => send.outcome(proxied(target)),
      ]) {
        await expectUnreadable(run());
      }
      expect(evm.log).toEqual([]);
    });

    it('refuses a signed payment and the options of its submit, and submits nothing', async () => {
      const { evm, send, confirm } = setup({ confirmTransaction: async () => CONFIRMATION });
      const { signed } = await send.send(TOKEN, confirm);
      class Confirmation {
        readonly challengeId = 'evm-challenge';
        get signature(): string {
          return throwing();
        }
      }
      for (const run of [
        () => send.submit(broken(signed, 'transaction')),
        () => send.submit(proxied(signed)),
        () => send.submit({ ...signed, confirmation: broken(CONFIRMATION, 'signature') }),
        () => send.submit({ ...signed, confirmation: new Confirmation() }),
        () => send.submit(signed, broken({ outcomeUnknown: true }, 'outcomeUnknown')),
      ]) {
        await expectUnreadable(run());
      }
      expect(evm.submitted).toHaveLength(1);
    });

    it('signs nothing and releases the payment when the confirmation cannot be read', async () => {
      for (const confirmation of [broken(CONFIRMATION, 'signature'), thenable(CONFIRMATION)]) {
        const { evm, send, confirm } = setup({ confirmTransaction: async () => confirmation });
        await expectUnreadable(send.send(TOKEN, confirm));
        expect(evm.submitted).toEqual([]);
        expect(evm.released).toEqual([FIRST]);
      }
    });

    it('refuses the answers of an account, a prepare, an estimate and a payment', async () => {
      const { evm, send, confirm } = setup();
      evm.change.account = (answer) => broken(answer, 'address');
      await expectUnreadable(send.send(TOKEN, confirm));
      evm.change.account = undefined;
      for (const change of [
        (answer: WalletEvmPayment) => broken(answer, 'from'),
        (answer: WalletEvmPayment) => ({ ...answer, action: broken(answer.action, 'amount') }),
        thenable,
      ]) {
        evm.change.prepare = change;
        await expectUnreadable(send.send(TOKEN, confirm));
      }
      evm.change = { payment: (answer) => broken(answer, 'state') };
      evm.estimating = 1;
      await expectUnreadable(send.send(TOKEN, confirm));
      const { prepareId } = [...evm.payments.values()][0];
      await expectUnreadable(send.payment({ network: 'Ethereum', prepareId }));
      expect(confirm).not.toHaveBeenCalled();
      expect(evm.submitted).toEqual([]);
    });

    it('leaves the outcome open when the answer to the submit cannot be read', async () => {
      const { evm, send, confirm } = setup();
      evm.change.submit = (answer) => broken(answer, 'hash');
      const error = await refusalOf(send.send(TOKEN, confirm));
      expect(error).toMatchObject({ code: 'submit-unknown', cause: { code: 'evm-unreadable-input' } });
      expect(evm.released).toEqual([]);
    });
  });
});
