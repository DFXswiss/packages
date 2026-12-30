import './helpers/remember-curve';
import type { WalletSubmitConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { BitcoinSend, BitcoinSubmitError, KeyRingPsbtSigner } from '../index';
import type { PreparedBitcoinAccountSend } from '../session/bitcoin-send';
import { signBitcoinPsbt } from '../signing/bitcoin-psbt';
import { WalletError } from '../util/errors';
import { ACCOUNT, NOW, RING, SEND_PARAMS, fakeWalletApi, prepareAnswer } from './hardware/fixtures';
import { reachable } from './helpers/reachable';
import { spoil } from './helpers/spoil';

// An app may replace a public method on its `BitcoinSend` (DFXswiss/app does so with `submit`): every flow calls the
// replaced one, goes on with what it answers or throws, and says the truth about the payment whatever it does.

// The sweep signs and checks every payment with the code of the package; the curve computes each input once.
jest.setTimeout(60_000);

const PREPARE = prepareAnswer();
const { prepareId: ID, txid } = PREPARE;
const SIGNED = signBitcoinPsbt(RING, PREPARE.psbt);
const UNUSED = '99999999-0000-4000-8000-000000000000';
const PASSKEY: WalletTransactionConfirmation = {
  challengeId: 'challenge',
  response: { id: 'c', rawId: 'c', type: 'public-key' } as unknown as WalletTransactionConfirmation['response'],
};
const { wallet: _wallet, ...PAYMENT } = SEND_PARAMS;
const OWN = [0, 1].map((index) => RING.bitcoinAddress(0, index).address);
const KEYS_PARAMS = { ...PAYMENT, addresses: OWN, changeAddress: RING.bitcoinAddress(1, 0).address };

const refusal = (code: string) => new ApiException(403, 'x', code, undefined, false, undefined, 'Refused.');
const ERRORS = {
  required: () => refusal('TransactionConfirmationRequired'),
  invalid: () => refusal('TransactionConfirmationInvalid'),
  lost: () => new ApiException(0, 'network', 'network'),
};
type Answer = 'accepted' | keyof typeof ERRORS;
type Signing = 'keys' | 'signer';
type Send = BitcoinSend<WalletSubmitConfirmation>;
interface Outcome {
  value?: Record<string, unknown>;
  error?: { code?: string; message: string };
}

const outcome = (call: () => unknown): Promise<Outcome> =>
  (async () => call())().then(
    (value) => ({ value: value as Outcome['value'] }),
    (error: Outcome['error']) => ({ error }),
  );
// Everything that is pending goes on first; without the millisecond of a timer, for the sweep takes thousands of turns.
const turn = () => new Promise((resolve) => setImmediate(resolve));
const payment = () => ({ blockchain: 'BitcoinRegtest', prepare: PREPARE }) as PreparedBitcoinAccountSend;
const copyOf = (prepared: PreparedBitcoinAccountSend) => ({ ...prepared, prepare: { ...prepared.prepare } });

function setup(signing: Signing, answers: Answer[] = [], gate?: () => Promise<WalletSubmitConfirmation | undefined>) {
  const wallet = fakeWalletApi(PREPARE);
  const left = [...answers];
  const seen: Answer[] = [];
  wallet.bitcoinSubmit.mockImplementation(async () => {
    const answer = left.shift() ?? 'accepted';
    seen.push(answer);
    if (answer !== 'accepted') throw ERRORS[answer]();
    return { txid, status: 'queued', alreadySubmitted: false };
  });
  const bitcoinFees = jest.fn(async () => ({ rates: { fast: 3, normal: 2, slow: 1 } }));
  const send: Send = new BitcoinSend<WalletSubmitConfirmation>({
    api: { ...wallet.api, bitcoinFees },
    now: NOW,
    submitAttempts: 1,
    ...(signing === 'keys' ? { keys: RING } : { account: ACCOUNT, signer: new KeyRingPsbtSigner(RING) }),
    ...(gate ? { confirmTransaction: gate } : {}),
  } as never);
  if (signing === 'keys') {
    // Their own checks are not the subject here.
    jest.spyOn(send, 'prepareCancel').mockImplementation(async () => payment() as never);
    jest.spyOn(send, 'prepareSpeedUp').mockImplementation(async () => payment() as never);
  }
  const requests = () => wallet.bitcoinSubmit.mock.calls.map((call) => (call as unknown[])[1]);
  const released = () => wallet.bitcoinCancelPrepare.mock.calls.map((call) => (call as unknown[])[1]);
  return { ...wallet, send, seen, requests, released };
}

const params = (signing: Signing) => (signing === 'keys' ? KEYS_PARAMS : SEND_PARAMS) as typeof SEND_PARAMS;
const pay = (send: Send, signing: Signing) => send.send(params(signing), () => true);
const FLOWS: [name: string, signing: Signing, flow: (send: Send) => Promise<object>][] = [
  ['send() with keys', 'keys', (send) => pay(send, 'keys')],
  ['cancelPayment() with keys', 'keys', (send) => send.cancelPayment(txid, () => true)],
  [
    'speedUp() with keys',
    'keys',
    (send) => send.speedUp({ direction: 'outgoing', txid }, () => true, { feeRateSatPerVb: 5 }),
  ],
  ['confirmAndSubmit() with keys', 'keys', (send) => send.confirmAndSubmit(payment(), SIGNED)],
  ['send() with a signer', 'signer', (send) => pay(send, 'signer')],
  ['confirmAndSubmit() with a signer', 'signer', (send) => send.confirmAndSubmit(payment(), SIGNED)],
];

describe.each(FLOWS)('a replaced submit in %s', (name, signing, flow) => {
  it('takes effect as in the app: it forgets a stale feature state and marks the error', async () => {
    let featureOn: boolean | undefined = false;
    const gate = async () => {
      featureOn ??= true;
      return featureOn ? PASSKEY : undefined;
    };
    const { send, requests } = setup(signing, ['required'], gate);
    const marked: unknown[] = [];
    const calls: unknown[][] = [];
    const submit = send.submit.bind(send);
    send.submit = (async (...args: Parameters<Send['submit']>) => {
      calls.push(args);
      try {
        return await submit(...args);
      } catch (error) {
        const code = (error as { refusal?: { code?: unknown } } | null)?.refusal?.code;
        if (code === 'TransactionConfirmationRequired') featureOn = undefined;
        marked.push(error);
        throw error;
      }
    }) as Send['submit'];

    const { error } = await outcome(() => flow(send));
    expect(error).toMatchObject({ code: 'submit-refused', refusal: { code: 'TransactionConfirmationRequired' } });
    expect(marked).toEqual([error]);
    expect(marked[0]).toBe(error);
    expect((await outcome(() => flow(send))).value).toMatchObject({ txid, status: 'queued' });
    // The first one without a confirmation, the next one with it, each with the arguments `submit` always had.
    const request = { prepareId: ID, transactionHex: SIGNED.hex };
    expect(requests()).toEqual([request, { ...request, confirmation: PASSKEY }]);
    const given = [
      expect.objectContaining({ blockchain: 'BitcoinRegtest', prepare: PREPARE }),
      expect.objectContaining({ hex: SIGNED.hex, txid }),
    ];
    expect(calls).toEqual([given, [...given, { confirmation: PASSKEY }]]);
  });

  type Shape = 'once' | 'twice' | 'never' | 'never, and throws' | 'once, other answer' | 'once, and throws';
  const SHAPES: Shape[] = ['once', 'twice', 'never', 'never, and throws', 'once, other answer', 'once, and throws'];
  const FOREIGN = new Error('of the replaced submit');
  const MINE = { txid, status: 'mine' };

  it.each(SHAPES)('changes no truth about the payment when it calls the original: %s', async (shape) => {
    // What the original gets and answers makes no difference when it is not called.
    const never = shape.startsWith('never');
    const answers = ['accepted', 'required', 'lost'] as const;
    const passes = ['the same', 'a copy', 'the same, changed'] as const;
    const points = ['start', 'before', 'after', ...(never || shape === 'once' ? [] : ['between'])];
    for (const answer of never ? answers.slice(0, 1) : answers) {
      for (const pass of never ? passes.slice(0, 1) : passes) {
        for (const later of [false, true]) {
          for (const act of ['nothing', 'end', 'cancel'] as const) {
            for (const at of act === 'nothing' ? [''] : points) {
              const { send, seen, requests, released } = setup(signing, [answer, answer], async () => PASSKEY);
              const submit = send.submit.bind(send);
              let seenBefore: number | undefined;
              const point = (where: string) => {
                if (where !== at) return;
                seenBefore = seen.length;
                if (act === 'end') send.end();
                else void send.cancel(ID);
              };
              send.submit = (async (prepared: PreparedBitcoinAccountSend, signed: typeof SIGNED, options?: object) => {
                point('start');
                if (later) await turn();
                const original = () => {
                  if (pass === 'the same, changed') [prepared, signed].forEach((given) => spoil(given, UNUSED));
                  return submit((pass === 'a copy' ? copyOf(prepared) : prepared) as never, signed, options);
                };
                point('before');
                try {
                  if (shape === 'never') return MINE;
                  if (shape === 'never, and throws') throw FOREIGN;
                  if (shape === 'once') return await original();
                  await original().catch(() => undefined);
                  point('between');
                  if (shape === 'twice') return await original();
                  if (shape === 'once, and throws') throw FOREIGN;
                  return MINE;
                } finally {
                  point('after');
                }
              }) as never;

              const { value, error } = await outcome(() => flow(send));
              await turn();
              await turn();
              const where = [name, shape, answer, pass, later, act, at, error?.code, error?.message, seen].join();
              const holds = (what: boolean) => expect([where, what]).toEqual([where, true]);
              const reached = seen.some((one) => one === 'accepted' || one === 'lost');
              // Whatever it was handed, it is this payment.
              for (const request of requests()) {
                expect([where, request]).toEqual([
                  where,
                  { prepareId: ID, transactionHex: SIGNED.hex, confirmation: PASSKEY },
                ]);
              }
              // Nothing is handed off after an end or a cancel.
              if (seenBefore !== undefined) holds(seen.length === seenBefore);
              if (value) {
                expect(value).toMatchObject({ prepared: { prepare: PREPARE }, signed: { hex: SIGNED.hex } });
                holds(value.status === 'mine' || seen[seen.length - 1] === 'accepted');
              } else if (error !== (FOREIGN as unknown)) {
                if (/nothing was sent/.test(error?.message ?? '')) holds(seen.length === 0);
                else if (/refused its submit/.test(error?.message ?? '')) holds(seen.length > 0 && !reached);
                else holds(error?.code === (reached ? 'submit-unknown' : 'submit-refused'));
              }
              if (seenBefore === 0 && !seen.length) {
                expect([where, error?.code]).toEqual([where, act === 'end' ? 'sign-check-refused' : 'send-cancelled']);
              }
              // By the class once at most: given up before the submit, or refused by wallet-api. Whether a replaced one
              // that says it sent it answers before it is given up is a matter of ticks.
              const ended = act === 'end' && !seen.length && seenBefore === 0 && !name.startsWith('confirmAndSubmit');
              const says = shape === 'never' || shape === 'once, other answer';
              const givenUp = ended && (!says || released().length === 1);
              const cancelled = act === 'cancel' && seenBefore !== undefined;
              const freed = [givenUp || seen[0] === 'required', cancelled].filter(Boolean).map(() => ID);
              expect([where, released()]).toEqual([where, freed]);
              expect([where, reachable(send, [SIGNED.hex, SIGNED.psbt])]).toEqual([where, []]);

              // What a later call says of it: never "nothing was sent" after a result that said it was.
              const before = released().length;
              const again = await outcome(() => send.send(params(signing), () => false));
              const open = says || !!value || reached;
              expect([where, again.error?.code]).toEqual([where, open ? 'submit-unknown' : 'send-cancelled']);
              expect([where, released().length]).toEqual([where, before + (open ? 0 : 1)]);
            }
          }
        }
      }
    }
  });
});

describe('a replaced submit', () => {
  it('that says the outcome is unknown leaves it open, also after an accepted submit', async () => {
    const { send, released } = setup('keys');
    const submit = send.submit.bind(send);
    const lost = new WalletError('submit-unknown', 'sent elsewhere');
    send.submit = (async () => {
      throw lost;
    }) as never;
    expect((await outcome(() => pay(send, 'keys'))).error).toBe(lost);
    const declined = () => outcome(() => send.send(KEYS_PARAMS, () => false));
    expect((await declined()).error?.message).toMatch(/may have been submitted/);
    await submit(payment(), SIGNED);
    expect((await outcome(() => pay(send, 'keys'))).error).toBe(lost);
    expect((await declined()).error?.message).toMatch(/but it was submitted/);
    expect(released()).toEqual([]);
  });

  it('that comes back after a later call took the payment sends and releases nothing', async () => {
    for (const answer of ['accepted', 'required'] as const) {
      const { send, seen, released } = setup('keys', [answer], async () => PASSKEY);
      const submit = send.submit.bind(send);
      let go!: () => void;
      const held = new Promise<void>((resolve) => (go = resolve));
      send.submit = (async (...args: Parameters<Send['submit']>) => {
        await held;
        return submit(...args);
      }) as never;
      const first = outcome(() => pay(send, 'keys'));
      await turn();
      send.submit = submit as never;
      const second = outcome(() => send.confirmAndSubmit(payment(), SIGNED));
      go();
      expect((await first).error?.message).toMatch(/^A later call has the payment/);
      const { value, error } = await second;
      if (answer === 'accepted') expect(value).toMatchObject({ txid });
      else expect(error).toMatchObject({ code: 'submit-refused' });
      expect(seen).toEqual([answer]);
      expect(released()).toEqual(answer === 'accepted' ? [] : [ID]);
    }
  });

  it('that sent the payment after a refused confirmation opens no second gate', async () => {
    const gate = jest.fn(async () => PASSKEY);
    const { send, seen } = setup('signer', ['invalid'], gate);
    const submit = send.submit.bind(send);
    let refused: unknown;
    send.submit = (async (...args: Parameters<Send['submit']>) => {
      await submit(...args).catch((error: unknown) => (refused = error));
      await submit(...args);
      throw refused;
    }) as never;
    const { error } = await outcome(() => pay(send, 'signer'));
    expect(refused).toBeInstanceOf(BitcoinSubmitError);
    expect(error).toBe(refused);
    expect(seen).toEqual(['invalid', 'accepted']);
    expect(gate).toHaveBeenCalledTimes(1);
  });
});

describe('what a replaced submit says of the payment', () => {
  it.each(['end', 'cancel'] as const)('counts when it says "unknown" only after an %s', async (act) => {
    for (const sentByItself of [true, false]) {
      const { send, seen } = setup('keys');
      let answered!: () => void;
      const asked = new Promise<void>((resolve) => (answered = resolve));
      let fail!: (error: unknown) => void;
      send.submit = (() => {
        answered();
        return new Promise((_, reject) => (fail = reject));
      }) as never;
      const run = outcome(() => pay(send, 'keys'));
      await asked;
      if (act === 'end') send.end();
      else await send.cancel(ID);
      await turn();
      // It sent the payment by itself, had no answer, and says so long after the flow is over.
      fail(sentByItself ? new WalletError('submit-unknown', 'no answer') : new Error('nothing was sent'));
      await run;
      await turn();
      const later = await outcome(() => send.send(KEYS_PARAMS, () => false));
      expect(later.error?.code).toBe(sentByItself ? 'submit-unknown' : 'send-cancelled');
      expect(seen).toEqual([]);
    }
  });

  it('counts for later calls, whenever the flow is ended', async () => {
    const codes = new Set<string | undefined>();
    for (let ticks = 0; ticks < 40; ticks++) {
      const { send, seen } = setup('keys');
      let answered!: () => void;
      const asked = new Promise<void>((resolve) => (answered = resolve));
      send.submit = (async () => {
        answered();
        return { txid, status: 'mine' };
      }) as never;
      const run = outcome(() => pay(send, 'keys'));
      await asked;
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      send.end();
      const { value, error } = await run;
      codes.add(value ? 'sent' : error?.code);
      await turn();
      const later = await outcome(() => send.send(KEYS_PARAMS, () => false));
      expect([ticks, later.error?.code]).toEqual([ticks, 'submit-unknown']);
      expect(seen).toEqual([]);
    }
    expect([...codes]).toEqual(expect.arrayContaining(['submit-unknown', 'sent']));
  });

  it.each(['outcomeUnknown', 'confirmation'])('is known before an end or a cancel out of its option %s', async (at) => {
    for (const act of ['end', 'cancel'] as const) {
      for (const copied of [false, true]) {
        const { send, seen, released } = setup('keys');
        const submit = send.submit.bind(send);
        send.submit = ((given: PreparedBitcoinAccountSend, signed: typeof SIGNED) => {
          const read = (name: string, value: unknown) => ({
            get: () => {
              if (name === at) void (act === 'end' ? send.end() : send.cancel(ID));
              return value;
            },
          });
          const options = Object.defineProperties(
            {},
            { outcomeUnknown: read('outcomeUnknown', true), confirmation: read('confirmation', undefined) },
          );
          return submit((copied ? copyOf(given) : given) as never, copied ? { ...signed } : signed, options);
        }) as never;
        const { error } = await outcome(() => pay(send, 'keys'));
        expect(error).toMatchObject({
          code: 'submit-unknown',
          message: expect.stringMatching(/may have been submitted/),
        });
        await turn();
        expect(seen).toEqual([]);
        expect(released()).toEqual(act === 'end' ? [] : [ID]);
      }
    }
  });

  it('is not known by a copy of the payment for another call that waits for it as well', async () => {
    const { send, seen, released } = setup('keys', [], async () => PASSKEY);
    const submit = send.submit.bind(send);
    const waiting: (() => void)[] = [];
    send.submit = (async (given: PreparedBitcoinAccountSend, ...rest: [typeof SIGNED, object]) => {
      await new Promise<void>((resolve) => waiting.push(resolve));
      return submit(copyOf(given) as never, ...rest);
    }) as never;
    const first = outcome(() => pay(send, 'keys'));
    await turn();
    const second = outcome(() => send.confirmAndSubmit(payment(), SIGNED));
    await turn();
    expect(waiting).toHaveLength(2);
    waiting[0]();
    expect((await first).error).toMatchObject({
      code: 'send-cancelled',
      message: expect.stringMatching(/^A later call has the payment/),
    });
    expect(seen).toEqual([]);
    waiting[1]();
    expect((await second).value).toMatchObject({ txid });
    expect(seen).toEqual(['accepted']);
    expect(released()).toEqual([]);
  });
});

describe('a replaced method that waits until the payment expired', () => {
  it.each([
    ['sign', 'keys'],
    ['signAsync', 'signer'],
  ] as const)('gets no signature: %s with the %s', async (step, signing) => {
    for (const copied of [false, true]) {
      let now = NOW();
      const { api, bitcoinSubmit, bitcoinCancelPrepare } = fakeWalletApi(PREPARE);
      const device = new KeyRingPsbtSigner(RING);
      const signPsbt = jest.fn((...args: Parameters<KeyRingPsbtSigner['signPsbt']>) => device.signPsbt(...args));
      const send: Send = new BitcoinSend<WalletSubmitConfirmation>({
        api,
        now: () => now,
        confirmTransaction: async () => PASSKEY,
        ...(signing === 'keys' ? { keys: RING } : { account: ACCOUNT, signer: { signPsbt } }),
      } as never);
      const original = send[step].bind(send) as (given: unknown) => unknown;
      const asked = jest.fn((given: PreparedBitcoinAccountSend) => {
        now = Date.parse(PREPARE.expiresAt);
        return original(copied ? copyOf(given) : given);
      });
      send[step] = asked as never;
      expect((await outcome(() => pay(send, signing))).error).toMatchObject({ code: 'prepare-expired' });
      expect(asked).toHaveBeenCalledTimes(1);
      expect(signPsbt).not.toHaveBeenCalled();
      expect(bitcoinSubmit).not.toHaveBeenCalled();
      expect(bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
      // An app that signs by itself decides so by itself, as before.
      await send.transactionConfirmation(payment());
      expect((await outcome(() => original(payment()))).value).toMatchObject({ txid });
    }
  });
});

describe('a replaced method that catches and asks again', () => {
  const refusedFirst = (signing: Signing) => {
    const order: string[] = [];
    const wallet = fakeWalletApi(PREPARE);
    const answers = [{ ...PREPARE, psbt: 'AAAA' }, PREPARE];
    const noting =
      (name: string, answer: () => unknown) =>
      async (..._args: unknown[]) => {
        order.push(name);
        return answer();
      };
    const api = {
      ...wallet.api,
      bitcoinPrepare: noting('prepare', () => answers.shift()),
      // Not a cancellation or a speed-up of anything: refused by the device.
      bitcoinPrepareCancel: noting('prepare', () => PREPARE),
      bitcoinPrepareSpeedUp: noting('prepare', () => PREPARE),
      bitcoinSubmit: noting('submit', () => ({ txid, status: 'queued', alreadySubmitted: false })),
      bitcoinCancelPrepare: noting('cancel', () => undefined),
    };
    const gate = jest.fn(noting('gate', () => PASSKEY));
    const send: Send = new BitcoinSend<WalletSubmitConfirmation>({
      api,
      now: NOW,
      confirmTransaction: gate,
      ...(signing === 'keys' ? { keys: RING } : { account: ACCOUNT, signer: new KeyRingPsbtSigner(RING) }),
    } as never);
    return { order, send, gate };
  };

  /** Replaces `name` by one that asks once more after an error. */
  const askingAgain = (send: Send, name: keyof Send, order: string[]) => {
    const original = (send[name] as unknown as (...args: unknown[]) => Promise<unknown>).bind(send);
    (send as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      try {
        return await original(...args);
      } catch {
        order.push('error');
        return original(...args);
      }
    };
  };

  it.each(['keys', 'signer'] as const)('gets the next payment after a release: %s', async (signing) => {
    const { order, send } = refusedFirst(signing);
    askingAgain(send, 'prepare', order);
    expect((await outcome(() => pay(send, signing))).value).toMatchObject({ txid, prepared: { prepare: PREPARE } });
    expect(order).toEqual(['prepare', 'cancel', 'error', 'prepare', 'gate', 'submit']);
  });

  it('has the refused cancellation and speed-up released before the error', async () => {
    const flows: [name: keyof Send, flow: (send: Send) => Promise<unknown>][] = [
      ['prepareCancel', (send) => send.cancelPayment(txid, () => true)],
      [
        'prepareSpeedUp',
        (send) => send.speedUp({ direction: 'outgoing', txid }, () => true, { feeRateSatPerVb: 5, addresses: OWN }),
      ],
    ];
    for (const [name, flow] of flows) {
      const { order, send } = refusedFirst('keys');
      askingAgain(send, name, order);
      expect((await outcome(() => flow(send))).error).toBeInstanceOf(WalletError);
      expect(order).toEqual(['prepare', 'cancel', 'error', 'prepare', 'cancel']);
    }
  });

  it.each(['keys', 'signer'] as const)('cannot go on with a payment whose gate failed: %s', async (signing) => {
    const { order, send, gate } = refusedFirst(signing);
    // The first answer is for the first call, whose payment the device takes.
    gate.mockImplementationOnce(async () => {
      order.push('gate');
      throw new Error('declined');
    });
    askingAgain(send, 'prepare', []);
    askingAgain(send, 'transactionConfirmation', order);
    const { error } = await outcome(() => pay(send, signing));
    expect(error).toMatchObject({ code: 'send-cancelled', message: 'The payment was released: nothing was sent' });
    expect(order).toEqual(['prepare', 'cancel', 'prepare', 'gate', 'cancel', 'error']);
  });
});

describe('every public method a flow asks', () => {
  type Step = 'prepare' | 'fees' | 'transactionConfirmation' | 'sign' | 'signAsync' | 'submit' | 'cancel';
  const STEPS: [step: Step, signing: Signing][] = [
    ['prepare', 'keys'],
    ['prepare', 'signer'],
    ['fees', 'keys'],
    ['transactionConfirmation', 'keys'],
    ['transactionConfirmation', 'signer'],
    ['sign', 'keys'],
    ['signAsync', 'signer'],
    ['submit', 'keys'],
    ['submit', 'signer'],
    ['cancel', 'keys'],
  ];

  it.each(STEPS)('is the one of the instance: %s with %s', async (step, signing) => {
    // `sign` answers at once, so a replaced one cannot wait.
    for (const later of step === 'sign' ? [false] : [false, true]) {
      for (const copied of [false, true]) {
        const { send, seen, released } = setup(signing, [], async () => PASSKEY);
        const original = (send[step] as (...args: unknown[]) => unknown).bind(send);
        const pass = ([first, ...rest]: unknown[]) =>
          original(copied && (first as { prepare?: object })?.prepare ? copyOf(first as never) : first, ...rest);
        const replaced = jest.fn(
          later
            ? async (...args: unknown[]) => {
                await turn();
                return pass(args);
              }
            : (...args: unknown[]) => pass(args),
        );
        (send as unknown as Record<Step, unknown>)[step] = replaced;
        const run = await outcome(() =>
          send.send({ ...params(signing), feeRate: 'normal', feeRateSatPerVb: undefined }, () => step !== 'cancel'),
        );
        expect(replaced).toHaveBeenCalledTimes(1);
        if (step === 'cancel') {
          expect(run.error?.code).toBe('send-cancelled');
          expect(released()).toEqual([ID]);
        } else {
          expect(run.value).toMatchObject({ txid, status: 'queued' });
          expect(seen).toEqual(['accepted']);
          expect(released()).toEqual([]);
        }
      }
    }
  });

  it('is the one of the instance: sign in signAsync', async () => {
    const { send } = setup('keys');
    const sign = jest.spyOn(send, 'sign');
    const given = payment();
    await expect(send.signAsync(given)).resolves.toMatchObject({ txid });
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign.mock.calls[0][0]).toBe(given);
  });

  it('gives a payment up that a replaced prepare answers after an end', async () => {
    const { send, seen, released } = setup('keys');
    const prepare = send.prepare.bind(send) as (given: never) => Promise<never>;
    send.prepare = (async (given: never) => {
      await turn();
      return prepare(given);
    }) as never;
    const run = outcome(() => pay(send, 'keys'));
    await Promise.resolve();
    send.end();
    expect((await run).error).toMatchObject({ code: 'sign-check-refused' });
    await turn();
    await turn();
    expect(released()).toEqual([ID]);
    expect(seen).toEqual([]);
  });

  it('is a call of its own when a replaced one asks another method with the payment it got', async () => {
    const { send, seen } = setup('keys', [], async () => PASSKEY);
    const confirm = send.transactionConfirmation.bind(send);
    send.transactionConfirmation = (async (given: PreparedBitcoinAccountSend) => {
      const confirmation = await confirm(given);
      await send.submit(given as never, SIGNED, { confirmation });
      return confirmation;
    }) as never;
    const { error } = await outcome(() => pay(send, 'keys'));
    expect(error).toMatchObject({
      code: 'submit-unknown',
      message: expect.stringMatching(/^A later call has the payment, but it was submitted/),
    });
    expect(seen).toEqual(['accepted']);
  });
});

describe('an end out of the api of the caller', () => {
  type Name = 'bitcoinPrepare' | 'bitcoinPrepareCancel' | 'bitcoinPrepareSpeedUp' | 'bitcoinPrepareChildPaysForParent';
  const speedUp = { feeRateSatPerVb: 5, addresses: OWN };
  const CASES: [name: Name, call: (send: Send) => Promise<unknown>][] = [
    ['bitcoinPrepare', (send) => send.prepare(KEYS_PARAMS)],
    ['bitcoinPrepareCancel', (send) => send.prepareCancel(txid)],
    ['bitcoinPrepareSpeedUp', (send) => send.prepareSpeedUp({ direction: 'outgoing', txid }, speedUp)],
    ['bitcoinPrepareChildPaysForParent', (send) => send.prepareSpeedUp({ direction: 'incoming', txid }, speedUp)],
  ];
  const sending = (api: object): Send => new BitcoinSend({ api, keys: RING, now: NOW } as never);

  it.each(CASES)('asks wallet-api for nothing after the getter of %s', async (name, call) => {
    const { api, bitcoinCancelPrepare } = fakeWalletApi(PREPARE);
    const asked = jest.fn(async () => PREPARE);
    const ending = Object.defineProperty({ ...api }, name, {
      get: () => {
        send.end();
        return asked;
      },
    });
    const send = sending(ending);
    expect((await outcome(() => call(send))).error).toMatchObject({ code: 'sign-check-refused' });
    expect(asked).not.toHaveBeenCalled();
    expect(bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('releases what was prepared while the fees have no answer, once and by its owner', async () => {
    const { feeRateSatPerVb: _rate, ...rest } = KEYS_PARAMS;
    const chosen = { ...rest, feeRate: 'normal' as const };
    for (const late of ['answers', 'fails', 'never answers']) {
      const { api, bitcoinPrepare, bitcoinCancelPrepare } = fakeWalletApi(PREPARE);
      let settle!: { resolve: (value: unknown) => void; reject: (error: unknown) => void };
      const fees = new Promise((resolve, reject) => (settle = { resolve, reject }));
      const send = sending({ ...api, bitcoinFees: jest.fn(() => fees) } as never);
      const preparing = outcome(() => send.prepare(chosen as never));
      while (bitcoinPrepare.mock.calls.length === 0) await turn();
      await turn();
      send.end();
      expect((await preparing).error).toMatchObject({ code: 'sign-check-refused' });
      await turn();
      expect(bitcoinCancelPrepare.mock.calls.map((call) => (call as unknown[])[1])).toEqual([ID]);
      if (late === 'answers') settle.resolve({ rates: { fast: 3, normal: 2, slow: 1 } });
      if (late === 'fails') settle.reject(new Error('offline'));
      await turn();
      expect(bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    }
    // Given up by the caller meanwhile: the run releases it no second time.
    const { api, bitcoinCancelPrepare } = fakeWalletApi(PREPARE);
    const send = sending({ ...api, bitcoinFees: jest.fn(() => new Promise(() => undefined)) } as never);
    const preparing = outcome(() => send.prepare(chosen as never));
    await turn();
    await turn();
    await send.cancel(ID);
    send.end();
    await preparing;
    await turn();
    expect(bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
  });

  it('prepares nothing after the fees were asked', async () => {
    const { api, bitcoinPrepare, bitcoinCancelPrepare } = fakeWalletApi(PREPARE);
    const bitcoinFees = jest.fn(async () => {
      send.end();
      throw new Error('offline');
    });
    const send = sending({ ...api, bitcoinFees });
    const { feeRateSatPerVb: _rate, ...chosen } = { ...KEYS_PARAMS, feeRateSatPerVb: 1, feeRate: 'normal' as const };
    expect((await outcome(() => send.prepare(chosen))).error).toMatchObject({ code: 'sign-check-refused' });
    expect(bitcoinFees).toHaveBeenCalledTimes(1);
    expect(bitcoinPrepare).not.toHaveBeenCalled();
    expect(bitcoinCancelPrepare).not.toHaveBeenCalled();
  });
});
