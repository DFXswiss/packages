import type { WalletApi, WalletEmailTransactionConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { KeyRing } from '../derivation/keyring';
import {
  BitcoinSend,
  BitcoinSubmitError,
  WalletError,
  bitcoinPsbtTxid,
  type BeforeSignCheck,
  type TransactionConfirmer,
} from '../index';
import type {
  PreparedBitcoinCancel,
  PreparedBitcoinSend,
  PreparedBitcoinSpeedUp,
  SubmittableBitcoinPayment,
} from '../session/bitcoin-send';
import type { SignedBitcoinTransaction } from '../signing/bitcoin-psbt';

// The check between the passkey confirmation and the signature (`beforeSign`): when the transaction ended or changed
// while the customer looked for the passkey, BitcoinSend signs nothing, releases the prepared transaction and throws a
// code of its own. It runs in confirmSignSubmit, so a payment, a cancellation and a speed-up in both directions get it.

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PREPARE_ID = '77777777-7777-4777-8777-777777777777';
const START = Date.parse('2026-11-28T00:00:00.000Z');
const EXPIRES_AT = '2026-11-28T00:10:00.000Z';

function psbtOf(marker: number): string {
  const tx = new Transaction();
  tx.addInput({
    txid: new Uint8Array(32).fill(marker),
    index: 0,
    witnessUtxo: { script: new Uint8Array([0x00, 0x14, ...new Uint8Array(20).fill(1)]), amount: 10_000n },
  });
  tx.addOutput({ script: new Uint8Array([0x00, 0x14, ...new Uint8Array(20).fill(2)]), amount: 9_000n });
  return base64.encode(tx.toPSBT(0));
}
const PSBT = psbtOf(3);
const TXID = bitcoinPsbtTxid(PSBT);
const OTHER_PSBT = psbtOf(4);
const OTHER_TXID = bitcoinPsbtTxid(OTHER_PSBT);
const SIGNED: SignedBitcoinTransaction = { hex: '00', txid: TXID } as SignedBitcoinTransaction;
const PASSKEY: WalletTransactionConfirmation = {
  challengeId: 'challenge-id',
  response: { id: 'c', rawId: 'c', type: 'public-key' } as unknown as WalletTransactionConfirmation['response'],
};
// The confirmation of an e-mail session (`emailPasswordConfirmer`): the password takes the passkey's role.
const PASSWORD: WalletEmailTransactionConfirmation = { challengeId: 'challenge-id', signature: 'c2ln' };

const FLOWS = ['send', 'cancel', 'outgoing', 'incoming'] as const;
type Flow = (typeof FLOWS)[number];
const PARAMS = { addresses: ['a'], changeAddress: 'c', destination: 'd', amount: 1000 };

function prepared(): PreparedBitcoinSend {
  return {
    blockchain: 'BitcoinRegtest',
    prepare: { prepareId: PREPARE_ID, expiresAt: EXPIRES_AT, psbt: PSBT, txid: TXID },
  } as unknown as PreparedBitcoinSend;
}

/**
 * A BitcoinSend whose prepare steps and signature are stand-ins: only the order of the flow is under test. `gate` runs
 * as the passkey confirmation; `during` runs inside it, while the customer looks for the passkey.
 */
function setup(options: {
  check?: BeforeSignCheck;
  gate?: 'passkey' | 'password' | 'none';
  during?: (payment: SubmittableBitcoinPayment, clock: { now: number }) => void;
  signer?: boolean;
  /** No `now` option: the instance reads `Date.now`. */
  defaultClock?: boolean;
  /** Runs inside `confirm`, while the customer reviews the transaction. */
  review?: (payment: SubmittableBitcoinPayment, clock: { now: number }) => void;
  /** The app calls `cancel(prepareId)` inside `confirm` or inside the check (the customer leaves the page). */
  cancelIn?: 'confirm' | 'check';
}) {
  const api = {
    bitcoinSubmit: jest.fn(async () => ({ txid: TXID, prepareId: PREPARE_ID, alreadySubmitted: false })),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
  };
  const order: string[] = [];
  const clock = { now: START };
  let current: SubmittableBitcoinPayment | undefined;
  const answer = options.gate === 'password' ? PASSWORD : PASSKEY;
  const gate: TransactionConfirmer<WalletTransactionConfirmation | WalletEmailTransactionConfirmation> = async () => {
    order.push('gate');
    if (options.during && current) options.during(current, clock);
    return answer;
  };
  const keys = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' });
  const check = options.check
    ? jest.fn(async (payment: Parameters<BeforeSignCheck>[0]) => {
        order.push('check');
        if (options.gate === 'none' && options.during && current) options.during(current, clock);
        if (options.cancelIn === 'check') await send.cancel(PREPARE_ID);
        return (options.check as BeforeSignCheck)(payment);
      })
    : undefined;
  // The check and `confirm` reach this instance when they run, after it was built.
  const send = new BitcoinSend({
    api: api as unknown as WalletApi,
    ...(options.signer ? { account: keys, signer: { signPsbt: jest.fn() } } : { keys }),
    token: 'session',
    ...(options.defaultClock ? {} : { now: () => clock.now }),
    submitBackoffMs: () => 0,
    ...(options.gate === 'none' ? {} : { confirmTransaction: gate }),
    ...(check ? { beforeSign: check } : {}),
  } as ConstructorParameters<typeof BitcoinSend>[0]);
  const make = <P>(extra: object = {}) => {
    const payment = { ...prepared(), ...extra };
    current = payment;
    return payment as unknown as P;
  };
  jest.spyOn(send, 'prepare').mockImplementation(async () => make<PreparedBitcoinSend>());
  jest.spyOn(send, 'prepareCancel').mockImplementation(async () => make<PreparedBitcoinCancel>());
  jest
    .spyOn(send, 'prepareSpeedUp')
    .mockImplementation(async (target) => make<PreparedBitcoinSpeedUp>({ direction: target.direction }));
  const signed = () => {
    order.push('sign');
    return SIGNED;
  };
  const sign = jest.spyOn(send, 'sign').mockImplementation(signed);
  const signAsync = jest.spyOn(send, 'signAsync').mockImplementation(async () => signed());
  const confirm = jest.fn(async () => {
    order.push('review');
    if (options.review && current) options.review(current, clock);
    if (options.cancelIn === 'confirm') await send.cancel(PREPARE_ID);
    return true;
  });
  const run = (flow: Flow) => {
    if (flow === 'send') return send.send(PARAMS, confirm);
    if (flow === 'cancel') return send.cancelPayment('f'.repeat(64), confirm);
    return send.speedUp({ direction: flow, txid: 'f'.repeat(64) }, confirm, { feeRateSatPerVb: 10 });
  };
  return { api, send, sign, signAsync, confirm, order, check, run, clock };
}

/** Nothing was signed or submitted, and the prepared transaction the customer confirmed was released. */
function expectNothingSigned(context: ReturnType<typeof setup>) {
  expect(context.sign).not.toHaveBeenCalled();
  expect(context.signAsync).not.toHaveBeenCalled();
  expect(context.api.bitcoinSubmit).not.toHaveBeenCalled();
  expect(context.api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
  expect(context.api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'session');
}

describe('BitcoinSend checks the transaction again between the passkey confirmation and the signature', () => {
  // `passkey`: the ceremony of a PRF session and of a password session alike; `password`: an e-mail session.
  describe.each(['passkey', 'password'] as const)('with the %s confirmation', (gate) => {
    it.each(FLOWS)('%s: signs after the check said yes, in the order review, gate, check, sign', async (flow) => {
      const context = setup({ check: async () => true, gate });
      await context.run(flow);
      expect(context.order).toEqual(['review', 'gate', 'check', 'sign']);
      // The check gets the prepared transaction the customer confirmed, the one that is signed.
      expect(context.check).toHaveBeenCalledWith(expect.objectContaining({ prepare: prepared().prepare }));
      expect(context.api.bitcoinSubmit).toHaveBeenCalledTimes(1);
      expect(context.api.bitcoinCancelPrepare).not.toHaveBeenCalled();
    });

    it.each(FLOWS)('%s: signs nothing when the check reports that the transaction ended', async (flow) => {
      const context = setup({ check: async () => false, gate });
      const error = await context.run(flow).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(WalletError);
      expect(error).toMatchObject({ code: 'sign-check-refused' });
      expect(context.order).toEqual(['review', 'gate', 'check']);
      expectNothingSigned(context);
    });

    it.each(FLOWS)('%s: fails closed when the check throws or answers anything but true', async (flow) => {
      const offline = new Error('offline');
      const cases: [BeforeSignCheck, unknown][] = [
        [async () => Promise.reject(offline), offline],
        [
          () => {
            throw offline;
          },
          offline,
        ],
        [async () => undefined as unknown as boolean, undefined],
        [async () => 'yes' as unknown as boolean, undefined],
      ];
      for (const [check, cause] of cases) {
        const context = setup({ check, gate });
        const error = await context.run(flow).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(WalletError);
        expect(error).toMatchObject({ code: 'sign-check-refused' });
        expect((error as WalletError).cause).toBe(cause);
        expectNothingSigned(context);
      }
    });

    it.each(FLOWS)('%s: signs nothing when the prepare expired during the ceremony', async (flow) => {
      for (const late of [0, 1, 60_000]) {
        const context = setup({
          check: async () => true,
          gate,
          during: (_payment, clock) => {
            clock.now = Date.parse(EXPIRES_AT) + late;
          },
        });
        await expect(context.run(flow)).rejects.toMatchObject({ code: 'prepare-expired' });
        expectNothingSigned(context);
      }
    });

    const changes: [string, Partial<SubmittableBitcoinPayment['prepare']>][] = [
      ['another PSBT and txid', { psbt: OTHER_PSBT, txid: OTHER_TXID }],
      ['another txid', { txid: OTHER_TXID }],
      ['another prepareId (superseded)', { prepareId: '88888888-8888-4888-8888-888888888888' }],
      ['another expiry', { expiresAt: '2026-11-28T00:20:00.000Z' }],
      ['a PSBT as bytes', { psbt: base64.decode(PSBT) as unknown as string }],
    ];
    it.each(FLOWS)('%s: signs nothing when the prepared transaction changed during the ceremony', async (flow) => {
      for (const [_name, change] of changes) {
        const context = setup({
          check: async () => true,
          gate,
          during: (payment) => {
            payment.prepare = { ...payment.prepare, ...change };
          },
        });
        await expect(context.run(flow)).rejects.toMatchObject({ code: 'prepare-changed' });
        // The prepare that was confirmed is released, not one that took its place.
        expectNothingSigned(context);
      }
    });
  });

  it('runs the check on an instance without a passkey gate as well (no confirmTransaction)', async () => {
    const yes = setup({ check: async () => true, gate: 'none' });
    await yes.run('send');
    expect(yes.order).toEqual(['review', 'check', 'sign']);
    const no = setup({ check: async () => false, gate: 'none' });
    await expect(no.run('send')).rejects.toMatchObject({ code: 'sign-check-refused' });
    expectNothingSigned(no);
    const changed = setup({
      check: async () => true,
      gate: 'none',
      during: (payment) => {
        payment.prepare = { ...payment.prepare, psbt: OTHER_PSBT, txid: OTHER_TXID };
      },
    });
    await expect(changed.run('cancel')).rejects.toMatchObject({ code: 'prepare-changed' });
    expectNothingSigned(changed);
  });

  it('asks no hardware signer when the check refuses (signAsync)', async () => {
    const context = setup({ check: async () => false, gate: 'passkey', signer: true });
    await expect(context.run('send')).rejects.toMatchObject({ code: 'sign-check-refused' });
    expectNothingSigned(context);
    const yes = setup({ check: async () => true, gate: 'passkey', signer: true });
    await yes.run('send');
    expect(yes.signAsync).toHaveBeenCalledTimes(1);
  });

  it('refuses a prepare whose expiry cannot be read', async () => {
    const unreadable = setup({ check: async () => true, gate: 'passkey' });
    jest.spyOn(unreadable.send, 'prepare').mockImplementation(async () => {
      const payment = prepared();
      payment.prepare = { ...payment.prepare, expiresAt: 'never' };
      return payment;
    });
    await expect(unreadable.run('send')).rejects.toMatchObject({ code: 'prepare-expired' });
    expect(unreadable.sign).not.toHaveBeenCalled();
  });

  it('reads the expiry against Date.now without a clock of its own', async () => {
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(START);
      const fresh = setup({ check: async () => true, gate: 'passkey', defaultClock: true });
      await fresh.run('send');
      expect(fresh.sign).toHaveBeenCalledTimes(1);
      now.mockReturnValue(Date.parse(EXPIRES_AT));
      const late = setup({ check: async () => true, gate: 'passkey', defaultClock: true });
      await expect(late.run('send')).rejects.toMatchObject({ code: 'prepare-expired' });
      expectNothingSigned(late);
    } finally {
      now.mockRestore();
    }
  });

  it('does not ask the check for a declined review or a failed ceremony', async () => {
    const declined = setup({ check: async () => true, gate: 'passkey' });
    await expect(declined.send.send(PARAMS, async () => false)).rejects.toMatchObject({ code: 'send-cancelled' });
    expect(declined.check).not.toHaveBeenCalled();
    const failed = setup({ check: async () => true, gate: 'passkey' });
    const cancelled = Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
    jest.spyOn(failed.send, 'transactionConfirmation').mockRejectedValueOnce(cancelled);
    await expect(failed.run('send')).rejects.toBe(cancelled);
    expect(failed.check).not.toHaveBeenCalled();
  });

  it('runs no check for the submit of a kept signed transaction (no second check, no second ceremony)', async () => {
    const check = jest.fn(async () => false);
    const first = setup({ check: async () => true, gate: 'passkey' });
    first.api.bitcoinSubmit.mockRejectedValue(new ApiException(0, 'network', 'network'));
    const error = (await first.run('outgoing').catch((caught: unknown) => caught)) as BitcoinSubmitError;
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error.code).toBe('submit-unknown');
    // Resumed after a reload with a check that would refuse: submit() sends the kept transaction unchanged.
    const again = setup({ check, gate: 'passkey' });
    await again.send.submit(error.prepared, error.signed, { outcomeUnknown: true, confirmation: error.confirmation });
    expect(check).not.toHaveBeenCalled();
    expect(again.api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: PREPARE_ID, transactionHex: '00', confirmation: PASSKEY },
      'session',
    );
  });

  describe('without the option beforeSign, the device re-checks the prepare all the same', () => {
    it.each(FLOWS)('%s: an expired prepare is prepare-expired, with and without a gate', async (flow) => {
      for (const gate of ['passkey', 'password', 'none'] as const) {
        // Expired during the review (with and without a gate) and during the ceremony (with one).
        const review = setup({
          gate,
          review: (_payment, clock) => {
            clock.now = Date.parse(EXPIRES_AT);
          },
        });
        await expect(review.run(flow)).rejects.toMatchObject({ code: 'prepare-expired' });
        expect(review.order).toEqual(['review']);
        expectNothingSigned(review);
        if (gate === 'none') continue;
        const ceremony = setup({
          gate,
          during: (_payment, clock) => {
            clock.now = Date.parse(EXPIRES_AT) + 60_000;
          },
        });
        await expect(ceremony.run(flow)).rejects.toMatchObject({ code: 'prepare-expired' });
        expectNothingSigned(ceremony);
      }
    });

    it.each(FLOWS)('%s: a changed prepare is prepare-changed, with and without a gate', async (flow) => {
      const superseded = (payment: SubmittableBitcoinPayment) => {
        payment.prepare = { ...payment.prepare, prepareId: '88888888-8888-4888-8888-888888888888' };
      };
      for (const gate of ['passkey', 'password', 'none'] as const) {
        const review = setup({ gate, review: superseded });
        await expect(review.run(flow)).rejects.toMatchObject({ code: 'prepare-changed' });
        expectNothingSigned(review);
        if (gate === 'none') continue;
        const ceremony = setup({
          gate,
          during: (payment) => {
            payment.prepare = { ...payment.prepare, psbt: OTHER_PSBT, txid: OTHER_TXID };
          },
        });
        await expect(ceremony.run(flow)).rejects.toMatchObject({ code: 'prepare-changed' });
        expectNothingSigned(ceremony);
      }
    });

    it('signs an unchanged, unexpired prepare as before (the order of the flow is unchanged)', async () => {
      for (const gate of ['passkey', 'none'] as const) {
        const context = setup({ gate });
        await context.run('send');
        expect(context.order).toEqual(gate === 'none' ? ['review', 'sign'] : ['review', 'gate', 'sign']);
        expect(context.api.bitcoinCancelPrepare).not.toHaveBeenCalled();
      }
    });
  });

  describe('a payment released before its signature is never signed', () => {
    /** Released once, by the app's cancel; nothing signed, submitted or handed to a signer. */
    const expectReleasedOnce = (context: ReturnType<typeof setup>) => expectNothingSigned(context);

    it.each(FLOWS)('%s: cancel() while the check runs, with and without a gate', async (flow) => {
      for (const gate of ['passkey', 'none'] as const) {
        for (const answer of [true, false]) {
          const context = setup({ check: async () => answer, gate, cancelIn: 'check' });
          const error = await context.run(flow).catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(WalletError);
          expect(error).toMatchObject({ code: 'send-cancelled' });
          expectReleasedOnce(context);
        }
      }
    });

    it('asks no hardware signer for a payment released while the check runs', async () => {
      const context = setup({ check: async () => true, gate: 'passkey', signer: true, cancelIn: 'check' });
      await expect(context.run('send')).rejects.toMatchObject({ code: 'send-cancelled' });
      expectReleasedOnce(context);
    });

    it.each(FLOWS)('%s: cancel() during the review runs no ceremony and signs nothing', async (flow) => {
      for (const gate of ['passkey', 'none'] as const) {
        const context = setup({ check: async () => true, gate, cancelIn: 'confirm' });
        await expect(context.run(flow)).rejects.toMatchObject({ code: 'send-cancelled' });
        expect(context.order).toEqual(['review']);
        expectReleasedOnce(context);
      }
    });
  });

  it('signs and submits the frozen copy that was checked, whatever happens to the caller object', async () => {
    const context = setup({ check: async () => true, gate: 'passkey' });
    const caller = prepared();
    jest.spyOn(context.send, 'prepare').mockResolvedValue(caller);
    const handed: SubmittableBitcoinPayment[] = [];
    context.sign.mockImplementation((payment) => {
      handed.push(payment);
      // The caller's object changes while the signature is made.
      caller.prepare = { ...caller.prepare, prepareId: '88888888-8888-4888-8888-888888888888', txid: OTHER_TXID };
      return SIGNED;
    });
    const result = await context.run('send');
    expect(handed).toHaveLength(1);
    expect(handed[0]).not.toBe(caller);
    expect(Object.isFrozen(handed[0].prepare)).toBe(true);
    expect(handed[0].prepare).toEqual(prepared().prepare);
    // Equal, but not the same object: what the method was handed is never read again.
    expect(result.prepared).toEqual(handed[0]);
    expect(context.api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: PREPARE_ID, transactionHex: '00', confirmation: PASSKEY },
      'session',
    );
  });

  it('refuses a check that tries to change the payment it is handed (it is frozen)', async () => {
    const context = setup({
      check: async (payment) => {
        (payment.prepare as { psbt: string }).psbt = OTHER_PSBT;
        return true;
      },
      gate: 'passkey',
    });
    await expect(context.run('send')).rejects.toMatchObject({
      code: 'sign-check-refused',
      cause: expect.any(TypeError),
    });
    expectNothingSigned(context);
  });

  it('leaves no gate success behind when confirm changed the prepareId before the gate', async () => {
    const OTHER_ID = '88888888-8888-4888-8888-888888888888';
    const context = setup({
      gate: 'passkey',
      review: (payment) => {
        payment.prepare = { ...payment.prepare, prepareId: OTHER_ID };
      },
    });
    await expect(context.run('send')).rejects.toMatchObject({ code: 'prepare-changed' });
    // No ceremony ran for it, only the prepare shown for review was released.
    expect(context.order).toEqual(['review']);
    expectNothingSigned(context);
    context.sign.mockRestore();
    for (const prepareId of [PREPARE_ID, OTHER_ID]) {
      const payment = prepared();
      payment.prepare = { ...payment.prepare, prepareId };
      expect(() => context.send.sign(payment)).toThrow(expect.objectContaining({ code: 'confirmation-required' }));
    }
  });
});
