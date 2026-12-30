import './helpers/remember-curve';
import type { WalletSubmitConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { Transaction } from '@scure/btc-signer';
import { BitcoinSend, KeyRingPsbtSigner } from '../index';
import type { PreparedBitcoinAccountSend, SubmittableBitcoinPayment } from '../session/bitcoin-send';
import { signBitcoinPsbt } from '../signing/bitcoin-psbt';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { ACCOUNT, NOW, RING, SEND_PARAMS, fakeWalletApi, prepareAnswer } from './hardware/fixtures';
import { reachable } from './helpers/reachable';
import { spoil } from './helpers/spoil';
import { watched } from './helpers/watched';

// Three rules of `BitcoinSend`, for every public method:
// A. A call can be ended and given up from its first act on, also by a getter of its own arguments.
// B. What an object says after the caller's code had it counts for nothing.
// C. A payment has one owner: whoever lost it neither releases nor submits it, nor takes it from the next one.
// Whatever happens, a result says of the payment what wallet-api saw of it, and no signed payment stays in the instance.

// Each sweep signs and checks many payments with the code of the package; the curve computes each input once.
jest.setTimeout(60_000);

const PREPARE = prepareAnswer();
const { prepareId: ID, txid } = PREPARE;
const SIGNED = signBitcoinPsbt(RING, PREPARE.psbt);
/** Another payment this instance knows, and one nobody knows. */
const KNOWN = '88888888-8888-4888-8888-888888888888';
const UNUSED = '99999999-0000-4000-8000-000000000000';
const SIGNATURES = Array.from({ length: SIGNED.inputs.length }, (_, i) => {
  const [signature] = Transaction.fromRaw(hexToBytes(SIGNED.hex)).getInput(i).finalScriptWitness as Uint8Array[];
  return bytesToHex(signature);
});
const SECRETS = [SIGNED.hex, SIGNED.psbt, ...SIGNATURES];

const { wallet: _wallet, ...PAYMENT } = SEND_PARAMS;
const OWN = [0, 1].map((index) => RING.bitcoinAddress(0, index).address);
const KEYS_PARAMS = { ...PAYMENT, addresses: OWN, changeAddress: RING.bitcoinAddress(1, 0).address };
const PASSKEY: WalletTransactionConfirmation = {
  challengeId: 'challenge',
  response: { id: 'c', rawId: 'c', type: 'public-key' } as unknown as WalletTransactionConfirmation['response'],
};
const DECLINED = new Error('declined');
const LOST = () => new ApiException(0, 'network', 'network');
const REFUSED = () =>
  new ApiException(400, 'x', 'TransactionConfirmationInvalid', undefined, false, undefined, 'Refused.');

type Signing = 'keys' | 'signer';
type Gate = (payment: never) => Promise<WalletSubmitConfirmation | undefined>;
interface Outcome {
  value?: unknown;
  error?: { code?: string; message: string; signed?: unknown; prepared?: unknown; cause?: unknown };
}

const outcome = (call: () => unknown): Promise<Outcome> =>
  (async () => call())().then(
    (value) => ({ value }),
    (error: Outcome['error']) => ({ error }),
  );
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onValue, onError) => {
    resolve = onValue;
    reject = onError;
  });
  return { promise, resolve, reject };
}
const payment = (prepareId = ID) =>
  ({ blockchain: 'BitcoinRegtest', prepare: { ...PREPARE, prepareId } }) as PreparedBitcoinAccountSend;

function setup(signing: Signing, options: { gate?: Gate; beforeSign?: (asked: never) => unknown } = {}) {
  const wallet = fakeWalletApi(PREPARE);
  /** Called when the submit method of the adapter is looked up. */
  const lookup: { submit?: () => void } = {};
  const api = {
    ...wallet.api,
    bitcoinPrepareCancel: jest.fn(async (..._args: unknown[]) => PREPARE),
    bitcoinPrepareSpeedUp: jest.fn(async (..._args: unknown[]) => PREPARE),
    bitcoinPrepareChildPaysForParent: jest.fn(async (..._args: unknown[]) => PREPARE),
  };
  Object.defineProperty(api, 'bitcoinSubmit', {
    get: () => {
      lookup.submit?.();
      return wallet.bitcoinSubmit;
    },
  });
  const device = new KeyRingPsbtSigner(RING);
  const signPsbt = jest.fn((...args: Parameters<KeyRingPsbtSigner['signPsbt']>) => device.signPsbt(...args));
  const send = new BitcoinSend<WalletSubmitConfirmation>({
    api,
    now: NOW,
    submitBackoffMs: () => 0,
    submitAttempts: 2,
    ...(signing === 'keys' ? { keys: RING } : { account: ACCOUNT, signer: { signPsbt } }),
    ...(options.gate ? { confirmTransaction: options.gate } : {}),
    ...(options.beforeSign ? { beforeSign: options.beforeSign } : {}),
  } as never);
  const params = (signing === 'keys' ? KEYS_PARAMS : SEND_PARAMS) as typeof SEND_PARAMS;
  const ids = (mock: jest.Mock) => mock.mock.calls.map((call) => call[1]);
  /** The submits of the payment, not those of the other one. */
  const submits = () => ids(wallet.bitcoinSubmit).filter((request) => request.prepareId !== KNOWN);
  const released = () => ids(wallet.bitcoinCancelPrepare);
  const nothingKept = () => expect(reachable(send, SECRETS)).toEqual([]);
  return { ...wallet, api, lookup, send, params, signPsbt, submits, released, nothingKept };
}

/** What wallet-api saw of the payment before the call under test. */
type Before = 'nothing' | 'lost' | 'refused' | 'accepted';
const BEFORE: Before[] = ['nothing', 'lost', 'refused', 'accepted'];

async function submitBefore({ send, bitcoinSubmit }: ReturnType<typeof setup>, before: Before) {
  if (before === 'nothing') return;
  if (before === 'lost') bitcoinSubmit.mockRejectedValueOnce(LOST()).mockRejectedValueOnce(LOST());
  // Without a confirmation of its own nothing is released by a refusal of any other kind.
  if (before === 'refused') {
    bitcoinSubmit.mockRejectedValueOnce(new ApiException(400, 'x', 'BadRequest'));
  }
  const { error } = await outcome(() => send.submit(payment(), SIGNED));
  expect(error?.code).toBe({ lost: 'submit-unknown', refused: 'submit-refused', accepted: undefined }[before]);
}

/** What the error of a call that sent nothing itself says, by what wallet-api saw of the payment before. */
function expectTrue(where: string, error: Outcome['error'], before: Before): void {
  const said = `${where}, before: ${before}: ${error?.code} ${error?.message}`;
  const holds = (what: boolean) => expect([said, what]).toEqual([said, true]);
  if (before === 'nothing') holds(error?.code !== 'submit-unknown' && !/refused its submit/.test(error?.message ?? ''));
  else if (before === 'refused') holds(/wallet-api refused its submit/.test(error?.message ?? ''));
  else {
    holds(error?.code === 'submit-unknown');
    holds(new RegExp(before === 'lost' ? 'may have been submitted' : 'was submitted').test(error?.message ?? ''));
  }
}

describe.each(['keys', 'signer'] as const)('A. a call with the %s, stopped by a getter of its arguments', (signing) => {
  type Context = ReturnType<typeof setup>;
  type Watch = <T extends object>(values: T, name: string) => T;
  interface Method {
    /** Whether its arguments bring the payment. */
    given: boolean;
    /** Whether they say that an earlier submit may have arrived. */
    resumes?: boolean;
    gate?: Gate;
    reads: string[];
    call: (context: Context, watch: Watch) => unknown;
  }
  const prepared = (watch: Watch) =>
    watch(
      { blockchain: 'BitcoinRegtest' as const, prepare: watch(PREPARE, 'prepare') },
      'prepared',
    ) as unknown as PreparedBitcoinAccountSend;
  const target = (watch: Watch) => watch({ direction: 'outgoing' as const, txid: 'f'.repeat(64) }, 'target');
  const speed = (watch: Watch) => watch({ feeRateSatPerVb: 10, maxFee: 10_000, addresses: OWN }, 'options');
  const ofPayment = ['prepared.blockchain', 'prepared.prepare', 'prepare.prepareId', 'prepare.psbt', 'prepare.txid'];
  const none: Gate = async () => undefined;
  const submitting = [...ofPayment, 'prepare.expiresAt', 'signed.hex', 'signed.txid', 'api.bitcoinSubmit'];
  const submit = (outcomeUnknown: boolean): Method => ({
    given: true,
    resumes: outcomeUnknown,
    reads: [...submitting, 'options.confirmation', 'options.outcomeUnknown', 'confirmation.response'],
    call: ({ send }, watch) =>
      send.submit(
        prepared(watch),
        watch(SIGNED, 'signed'),
        watch({ confirmation: watch(PASSKEY, 'confirmation'), outcomeUnknown }, 'options'),
      ),
  });
  const paying = ['params.destination', 'params.amount', signing === 'keys' ? 'params.addresses' : 'params.wallet'];

  const METHODS: Record<string, Method> = {
    prepare: { given: false, reads: paying, call: ({ send, params }, watch) => send.prepare(watch(params, 'params')) },
    send: {
      given: false,
      reads: paying,
      call: ({ send, params }, watch) => send.send(watch(params, 'params'), () => true),
    },
    ...(signing === 'keys'
      ? {
          prepareCancel: {
            given: false,
            reads: ['options.maxFee'],
            call: ({ send }, watch) => send.prepareCancel(txid, watch({ maxFee: 10_000 }, 'options')),
          },
          cancelPayment: {
            given: false,
            reads: ['options.maxFee'],
            call: ({ send }, watch) => send.cancelPayment(txid, () => true, watch({ maxFee: 10_000 }, 'options')),
          },
          prepareSpeedUp: {
            given: false,
            reads: ['options.feeRateSatPerVb', 'options.addresses', 'target.txid', 'target.direction'],
            call: ({ send }, watch) => send.prepareSpeedUp(target(watch), speed(watch)),
          },
          speedUp: {
            given: false,
            reads: ['options.feeRateSatPerVb', 'options.addresses', 'target.txid', 'target.direction'],
            call: ({ send }, watch) => send.speedUp(target(watch), () => true, speed(watch)),
          },
          sign: { given: true, reads: ofPayment, call: ({ send }, watch) => send.sign(prepared(watch)) },
        }
      : {}),
    signAsync: { given: true, reads: ofPayment, call: ({ send }, watch) => send.signAsync(prepared(watch)) },
    transactionConfirmation: {
      given: true,
      gate: none,
      reads: ofPayment,
      call: ({ send }, watch) => send.transactionConfirmation(prepared(watch)),
    },
    submit: submit(false),
    'submit that resumes': submit(true),
    'confirmAndSubmit without a gate': {
      given: true,
      reads: submitting,
      call: ({ send }, watch) => send.confirmAndSubmit(prepared(watch), watch(SIGNED, 'signed')),
    },
    'confirmAndSubmit with a gate that asks nothing': {
      given: true,
      gate: none,
      reads: submitting,
      call: ({ send }, watch) => send.confirmAndSubmit(prepared(watch), watch(SIGNED, 'signed')),
    },
  };

  it.each(Object.keys(METHODS))('does nothing after it: %s', async (name) => {
    const method = METHODS[name];
    for (const before of method.given ? BEFORE : (['nothing'] as const)) {
      for (const act of ['end', 'cancel', 'cancel refused'] as const) {
        const reads: string[] = [];
        for (let at = 1; ; at++) {
          const context = setup(signing, { gate: method.gate && jest.fn(method.gate) });
          await submitBefore(context, before);
          const submitted = context.submits().length;
          let read = 0;
          let stopped: string | undefined;
          const { send } = context;
          if (act === 'cancel refused') context.bitcoinCancelPrepare.mockRejectedValue(new Error('SpendLockBusy'));
          const stop = (what: string) => {
            if (++read !== at) return;
            stopped = what;
            reads.push(what);
            expect(context.submits()).toHaveLength(submitted);
            if (act === 'end') send.end();
            else send.cancel(ID).catch(() => undefined);
          };
          const watch: Watch = (values, of) => watched(values, of, stop);
          if (method.given) context.lookup.submit = () => stop('api.bitcoinSubmit');
          const { error } = await outcome(() => method.call(context, watch));
          await turn();
          context.nothingKept();
          if (!stopped) break;
          const where = `${name}, ${act} by ${stopped}`;
          // Nothing was handed off after it.
          expect([where, context.submits().length]).toEqual([where, submitted]);
          expect([where, !!error]).toEqual([where, true]);
          const known = method.resumes && before !== 'accepted' ? 'lost' : before;
          expectTrue(where, error, known);
          if (act === 'end') {
            // Before it was asked for anything: neither a prepare nor a device, and there is nothing to release.
            if (known === 'nothing') expect([where, error?.code]).toEqual([where, 'sign-check-refused']);
            for (const asked of [
              context.bitcoinPrepare,
              context.api.bitcoinPrepareCancel,
              context.api.bitcoinPrepareSpeedUp,
              context.signPsbt,
            ]) {
              expect([where, asked.mock.calls]).toEqual([where, []]);
            }
          }
          // Released once, by the caller or by a gate that is ended, and said so only when wallet-api confirmed it.
          const freed =
            act !== 'end' || (name === 'transactionConfirmation' && (before === 'nothing' || before === 'refused'));
          expect([where, context.released()]).toEqual([where, freed ? [ID] : []]);
          if (act !== 'cancel') expect([where, error?.message]).toEqual([where, expect.not.stringMatching(/released/)]);
          if (!method.resumes || before !== 'nothing') continue;
          // A later call of an instance that never submitted it knows it as well.
          const declined = await outcome(() => send.send(context.params, () => false));
          expectTrue(`${where}, later`, declined.error, known);
        }
        expect(reads).toEqual(expect.arrayContaining(method.reads));
      }
    }
  });
});

describe.each(['keys', 'signer'] as const)('B. what the code of the caller changes, with the %s', (signing) => {
  const IDS: [name: string, id: string][] = [
    ['an unused id', UNUSED],
    ['the id of another payment', KNOWN],
  ];
  const SITES = [
    'bitcoinPrepare',
    'gate',
    'beforeSign',
    'bitcoinSubmit',
    ...(signing === 'signer' ? ['signPsbt'] : []),
  ];

  describe.each(IDS)('to %s', (_name, id) => {
    it.each(SITES)('counts for nothing in a payment: %s', async (site) => {
      for (const fails of [false, true]) {
        let spoiled = 0;
        const spoiling = (name: string, given: unknown[]) => {
          if (name !== site) return;
          spoiled++;
          for (const one of given) spoil(one, id);
          if (fails && spoiled === 1) throw name === 'bitcoinSubmit' ? LOST() : DECLINED;
        };
        const context = setup(signing, {
          gate: async (...given) => {
            spoiling('gate', given);
            return PASSKEY;
          },
          beforeSign: async (...given) => {
            spoiling('beforeSign', given);
            return true;
          },
        });
        const { send, bitcoinSubmit, bitcoinPrepare, signPsbt } = context;
        await send.submit(payment(KNOWN), SIGNED);
        const requests: unknown[] = [];
        bitcoinSubmit.mockImplementation(async (blockchain, request) => {
          requests.push(JSON.parse(JSON.stringify([blockchain, request])));
          spoiling('bitcoinSubmit', [request]);
          return { txid, status: 'queued', alreadySubmitted: false };
        });
        bitcoinPrepare.mockImplementation(async (_blockchain, request) => {
          spoiling('bitcoinPrepare', [request]);
          return PREPARE;
        });
        const device = new KeyRingPsbtSigner(RING);
        signPsbt.mockImplementation(async (psbt, ...given) => {
          const answer = await device.signPsbt(psbt, ...given);
          spoiling('signPsbt', given);
          return answer;
        });
        const { value, error } = await outcome(() => send.send(context.params, () => true));
        expect(spoiled).toBeGreaterThan(0);
        const request = ['BitcoinRegtest', { prepareId: ID, transactionHex: SIGNED.hex, confirmation: PASSKEY }];
        if (!fails || site === 'bitcoinSubmit') {
          expect(error).toBeUndefined();
          expect(value).toMatchObject({ txid, prepared: { prepare: PREPARE }, signed: { hex: SIGNED.hex } });
          expect((value as { prepared: PreparedBitcoinAccountSend }).prepared.request).toMatchObject({
            destination: PAYMENT.destination,
          });
          expect(requests).toEqual(fails ? [request, request] : [request]);
          expect(context.released()).toEqual([]);
        } else {
          expect(requests).toEqual([]);
          if (site === 'beforeSign') expect(error).toMatchObject({ code: 'sign-check-refused', cause: DECLINED });
          else expect(error).toBe(DECLINED);
          expect(context.released()).toEqual(site === 'bitcoinPrepare' ? [] : [ID]);
        }
        context.nothingKept();
      }
    });

    it('counts for nothing in the review but to refuse', async () => {
      for (const answer of [true, false]) {
        const context = setup(signing);
        await context.send.submit(payment(KNOWN), SIGNED);
        const { error } = await outcome(() =>
          context.send.send(context.params, (prepared) => {
            spoil(prepared, id);
            prepared.prepare = { ...PREPARE, prepareId: id };
            return answer;
          }),
        );
        expect(error).toMatchObject({ code: answer ? 'prepare-changed' : 'send-cancelled' });
        expect(context.submits()).toEqual([]);
        expect(context.released()).toEqual([ID]);
      }
    });

    it.each(BEFORE)('counts for nothing in the gate of a signed payment, submitted before: %s', async (before) => {
      for (const fails of [false, true]) {
        const gate = jest.fn(async (asked: never) => {
          spoil(asked, id);
          if (fails) throw DECLINED;
          return PASSKEY;
        });
        const context = setup(signing, { gate });
        await context.send.submit(payment(KNOWN), SIGNED);
        await submitBefore(context, before);
        const submitted = context.submits().length;
        const { value, error } = await outcome(() => context.send.confirmAndSubmit(payment(), SIGNED));
        expect(gate).toHaveBeenCalledTimes(1);
        if (fails) {
          expectTrue('confirmAndSubmit', error, before);
          expect(error).toMatchObject({ prepared: { prepare: PREPARE }, signed: { hex: SIGNED.hex }, cause: DECLINED });
          expect(context.submits()).toHaveLength(submitted);
        } else {
          expect(value).toMatchObject({ txid, prepared: { prepare: PREPARE }, signed: { hex: SIGNED.hex } });
          expect(context.submits()[submitted]).toMatchObject({ prepareId: ID, transactionHex: SIGNED.hex });
        }
        expect(context.released()).toEqual([]);
        context.nothingKept();
      }
    });

    it('counts for nothing in a gate the caller asks for by itself', async () => {
      const gate = jest.fn(async (asked: never) => {
        spoil(asked, id);
        return undefined;
      });
      const context = setup(signing, { gate });
      await context.send.transactionConfirmation(payment());
      const other = await outcome(() => context.send.signAsync(payment(id)));
      expect(other.error).toMatchObject({ code: 'confirmation-required' });
      await expect(context.send.signAsync(payment())).resolves.toMatchObject({ txid });
      gate.mockImplementationOnce(async (asked: never) => {
        spoil(asked, id);
        throw DECLINED;
      });
      expect((await outcome(() => context.send.transactionConfirmation(payment()))).error).toBe(DECLINED);
      expect(context.released()).toEqual([ID]);
    });

    if (signing === 'keys') {
      it('counts for nothing in the addresses a speed-up was offered', async () => {
        for (const direction of ['outgoing', 'incoming'] as const) {
          const context = setup(signing);
          const call =
            direction === 'outgoing' ? context.api.bitcoinPrepareSpeedUp : context.api.bitcoinPrepareChildPaysForParent;
          let asked: unknown;
          call.mockImplementationOnce(async (...args) => {
            asked = args[2];
            return PREPARE;
          });
          const options = { feeRateSatPerVb: 10, addresses: OWN };
          await outcome(() => context.send.prepareSpeedUp({ direction, txid: 'f'.repeat(64) }, options));
          expect(asked).toMatchObject({ addresses: OWN });
          expect((asked as typeof options).addresses).not.toBe(OWN);
          // A copy of what the answer is checked against, too: `expected.addresses` keeps what was offered.
          expect(context.released()).toEqual([ID]);
        }
      });
    }
  });
});

describe.each(['keys', 'signer'] as const)('C. a payment has one owner, with the %s', (signing) => {
  /** Two calls for one payment, each waiting for a gate the test answers. */
  async function overlap(first: Call, second: Call) {
    const gates: ReturnType<typeof pending<WalletSubmitConfirmation>>[] = [];
    const context = setup(signing, {
      gate: () => {
        const gate = pending<WalletSubmitConfirmation>();
        gates.push(gate);
        return gate.promise;
      },
    });
    const older = outcome(() => CALLS[first](context));
    await turn();
    const newer = outcome(() => CALLS[second](context));
    await turn();
    expect(gates).toHaveLength(2);
    return { ...context, older, newer, gates };
  }
  const CALLS = {
    transactionConfirmation: ({ send }: ReturnType<typeof setup>) => send.transactionConfirmation(payment()),
    confirmAndSubmit: ({ send }: ReturnType<typeof setup>) => send.confirmAndSubmit(payment(), SIGNED),
    send: ({ send, params }: ReturnType<typeof setup>) => send.send(params, () => true),
  };
  type Call = keyof typeof CALLS;
  const names = Object.keys(CALLS) as Call[];
  const PAIRS = names.flatMap((first) => names.map((second): [Call, Call] => [first, second]));

  it.each(PAIRS)('an older %s takes nothing from a newer %s', async (first, second) => {
    for (const olderFails of [true, false]) {
      for (const newerFails of [true, false]) {
        for (const olderFirst of [true, false]) {
          const context = await overlap(first, second);
          const { gates, older, newer } = context;
          const settle = async (which: 0 | 1) => {
            if (which === 0 ? olderFails : newerFails) gates[which].reject(DECLINED);
            else gates[which].resolve(PASSKEY);
            await turn();
          };
          await settle(olderFirst ? 0 : 1);
          // The older one released nothing of the newer one.
          if (olderFirst) expect(context.released()).toEqual([]);
          await settle(olderFirst ? 1 : 0);
          const [lost, kept] = [await older, await newer];
          expect(lost.value).toBeUndefined();
          if (lost.error !== (DECLINED as unknown)) {
            expect(lost.error?.message).toMatch(/^A later call has the payment/);
            expect(lost.error?.code).toMatch(/^(send-cancelled|submit-unknown)$/);
          }
          const sent = second !== 'transactionConfirmation' && !newerFails;
          expect(context.submits()).toHaveLength(sent ? 1 : 0);
          if (newerFails) {
            expect(kept.error).toMatchObject(
              second === 'confirmAndSubmit' ? { code: 'confirmation-failed', cause: DECLINED } : DECLINED,
            );
          } else expect(kept.error).toBeUndefined();
          // Only the newer one gives the payment up, and never one that is signed.
          expect(context.released()).toEqual(newerFails && second !== 'confirmAndSubmit' ? [ID] : []);
          if (second === 'transactionConfirmation' && !newerFails) {
            // Its success is still there, for one signature.
            await expect(context.send.signAsync(payment())).resolves.toMatchObject({ txid });
          }
          context.nothingKept();
        }
      }
    }
  });

  it('belongs to a submit of the caller, which the older call neither repeats nor releases', async () => {
    for (const fails of [true, false]) {
      const gate = pending<WalletSubmitConfirmation>();
      const context = setup(signing, { gate: () => gate.promise });
      const older = outcome(() => context.send.confirmAndSubmit(payment(), SIGNED));
      await turn();
      await context.send.submit(payment(), SIGNED);
      if (fails) gate.reject(DECLINED);
      else gate.resolve(PASSKEY);
      expect((await older).error).toMatchObject({
        code: 'submit-unknown',
        message: expect.stringMatching(/^A later call has the payment, but it was submitted;/),
        signed: { hex: SIGNED.hex },
      });
      expect(context.submits()).toHaveLength(1);
      expect(context.released()).toEqual([]);
    }
  });

  it('keeps that wallet-api has the payment, whatever a later submit is answered', async () => {
    const context = setup(signing);
    await context.send.submit(payment(), SIGNED);
    const final = new ApiException(410, 'x', 'PrepareExpired', undefined, false, undefined, 'Expired.');
    context.bitcoinSubmit.mockRejectedValueOnce(final);
    expect((await outcome(() => context.send.submit(payment(), SIGNED))).error).toMatchObject({
      code: 'submit-refused',
    });
    const declined = await outcome(() => context.send.send(context.params, () => false));
    expect(declined.error).toMatchObject({
      code: 'submit-unknown',
      message: expect.stringMatching(/^The payment was not confirmed, but it was submitted;/),
    });
    // The call never had the signed transaction.
    expect(declined.error).not.toHaveProperty('signed');
    expect(context.released()).toEqual([]);
  });
});

describe('giving a payment up while wallet-api does not confirm it', () => {
  const NOT_CONFIRMED = {
    code: 'send-cancelled',
    message:
      'The payment was cancelled here: nothing was sent. wallet-api has not confirmed its release: its coins come free with another cancel() or when the prepared payment expires',
  };
  const RELEASED = { code: 'send-cancelled', message: 'The payment was released: nothing was sent' };
  const busy = new ApiException(503, 'x', 'SpendLockBusy', undefined, true, undefined, 'Busy.');

  /** A payment the device holds. */
  async function held() {
    const context = setup('signer');
    const device = pending<string>();
    context.signPsbt.mockReturnValueOnce(device.promise);
    const run = outcome(() => context.send.send(context.params, () => true));
    await turn();
    expect(context.signPsbt).toHaveBeenCalledTimes(1);
    const signed = await new KeyRingPsbtSigner(RING).signPsbt(PREPARE.psbt);
    return { ...context, run, device, signed };
  }

  it.each([
    ['refuses', busy],
    ['does not answer in time', LOST()],
  ])('claims no release when wallet-api %s', async (_name, failure) => {
    const context = await held();
    context.bitcoinCancelPrepare.mockRejectedValueOnce(failure);
    await expect(context.send.cancel(ID)).rejects.toBe(failure);
    context.device.resolve(context.signed);
    expect((await context.run).error).toMatchObject(NOT_CONFIRMED);
    expect(context.submits()).toEqual([]);
    context.nothingKept();
  });

  it('claims none while the answer is open, and one as soon as a cancel succeeded', async () => {
    const open = await held();
    const answer = pending<void>();
    open.bitcoinCancelPrepare.mockReturnValueOnce(answer.promise);
    const cancelling = open.send.cancel(ID);
    open.device.resolve(open.signed);
    expect((await open.run).error).toMatchObject(NOT_CONFIRMED);
    answer.resolve();
    await cancelling;

    const again = await held();
    again.bitcoinCancelPrepare.mockRejectedValueOnce(busy);
    await expect(again.send.cancel(ID)).rejects.toBe(busy);
    await again.send.cancel(ID);
    again.device.resolve(again.signed);
    expect((await again.run).error).toMatchObject(RELEASED);
  });
});

describe('the signed payment', () => {
  it.each(['end', 'cancel', 'success', 'final refusal'])('is nowhere in the instance after a(n) %s', async (after) => {
    const second = pending<WalletSubmitConfirmation>();
    const gate = jest.fn((): Promise<WalletSubmitConfirmation> => second.promise).mockResolvedValueOnce(PASSKEY);
    const context = setup('signer', { gate });
    context.bitcoinSubmit.mockRejectedValueOnce(REFUSED());
    const run = outcome(() => context.send.send(context.params, () => true));
    await turn();
    expect(gate).toHaveBeenCalledTimes(2);
    // It waits for its second confirmation, in the run alone.
    expect(reachable(context.send, SECRETS)).not.toEqual([]);
    if (after === 'end') context.send.end();
    else if (after === 'cancel') void context.send.cancel(ID);
    else {
      if (after === 'final refusal') context.bitcoinSubmit.mockRejectedValueOnce(REFUSED());
      second.resolve(PASSKEY);
    }
    // At once, though the gate never answers.
    if (after === 'end' || after === 'cancel') context.nothingKept();
    const { value, error } = await run;
    context.nothingKept();
    const code = { end: 'sign-check-refused', cancel: 'send-cancelled', 'final refusal': 'submit-refused' }[after];
    expect(error?.code).toBe(code);
    if (after === 'success') expect(value).toMatchObject({ txid });
  });
});

describe('an end in the tick in which a step was done', () => {
  it('releases what was prepared or confirmed, or leaves the answer to the caller', async () => {
    const steps: [name: string, call: (context: ReturnType<typeof setup>) => Promise<unknown>][] = [
      ['prepare', ({ send, params }) => send.prepare(params)],
      ['transactionConfirmation', ({ send }) => send.transactionConfirmation(payment() as SubmittableBitcoinPayment)],
    ];
    for (const [name, call] of steps) {
      let done = false;
      for (let ticks = 0; !done; ticks++) {
        expect(ticks).toBeLessThan(200);
        const context = setup('keys', { gate: async () => PASSKEY });
        const run = outcome(() => call(context)).then((result) => {
          done = true;
          return result;
        });
        for (let i = 0; i < ticks; i++) await Promise.resolve();
        const before = done;
        context.send.end();
        const { error } = await run;
        await turn();
        done = before;
        const where = `${name} ended after ${ticks}`;
        if (error) {
          expect([where, error.code]).toEqual([where, 'sign-check-refused']);
          const asked = name === 'prepare' ? context.bitcoinPrepare.mock.calls.length : 1;
          expect([where, context.released()]).toEqual([where, asked ? [ID] : []]);
          const signed = await outcome(() => context.send.sign(payment()));
          expect([where, signed.error?.code]).toEqual([where, 'confirmation-required']);
        } else expect([where, context.released()]).toEqual([where, []]);
      }
    }
  });
});
