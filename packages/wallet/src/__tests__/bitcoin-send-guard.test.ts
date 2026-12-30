import './helpers/remember-curve';
import type { WalletSubmitConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { BitcoinSend, BitcoinSubmitError, KeyRingPsbtSigner } from '../index';
import type { PreparedBitcoinAccountSend } from '../index';
import { signBitcoinPsbt } from '../signing/bitcoin-psbt';
import { ACCOUNT, NOW, RING, SEND_PARAMS, fakeWalletApi, prepareAnswer } from './hardware/fixtures';
import { reachable } from './helpers/reachable';
import { watched } from './helpers/watched';

// `end()`, `cancel()` and a second `confirmAndSubmit()` out of the caller's own code: every callback and every getter
// `BitcoinSend` calls or reads can call them, in the middle of a step. Whenever that is, what each call says about the
// payment ("nothing was sent", refused, may have been submitted, sent) is what wallet-api saw of it.

const PREPARE = prepareAnswer();
const { prepareId, txid } = PREPARE;
const SIGNED = signBitcoinPsbt(RING, PREPARE.psbt);
const PASSKEY_EXPIRES_AT = '2026-11-28T00:01:00.000Z';
const PASSKEY: WalletTransactionConfirmation = {
  challengeId: 'challenge',
  response: { id: 'c', rawId: 'c', type: 'public-key' } as unknown as WalletTransactionConfirmation['response'],
  expiresAt: PASSKEY_EXPIRES_AT,
};

const { wallet: _wallet, ...PAYMENT } = SEND_PARAMS;
const KEYS_PARAMS = {
  ...PAYMENT,
  addresses: [0, 1].map((index) => RING.bitcoinAddress(0, index).address),
  changeAddress: RING.bitcoinAddress(1, 0).address,
};
const DEVICE = new KeyRingPsbtSigner(RING);

type Signing = 'keys' | 'signer';
/**
 * `cancel refused`: wallet-api does not release the payment; `again`: `confirmAndSubmit` of the same payment by another
 * call; `declined`: its confirmation is declined.
 */
const ACTS = ['end', 'cancel', 'cancel refused', 'again', 'declined'] as const;
type Act = (typeof ACTS)[number];
type Answer = 'accepted' | 'refused' | 'required' | 'lost';

const refusal = (status: number, code: string) =>
  new ApiException(status, 'x', code, undefined, false, undefined, 'No.');
const ERRORS: Record<Exclude<Answer, 'accepted'>, ApiException> = {
  refused: refusal(400, 'TransactionConfirmationInvalid'),
  required: refusal(403, 'TransactionConfirmationRequired'),
  lost: new ApiException(0, 'network', 'network'),
};

/** How wallet-api answers the submits of a payment; every further one is accepted. */
const SCENARIOS: [name: string, answers: Answer[], expired: boolean][] = [
  ['is accepted', [], false],
  ['is accepted after a lost answer', ['lost'], false],
  ['is lost', ['lost', 'lost'], false],
  ['is refused for its confirmation', ['refused'], false],
  ['is refused for its confirmation twice', ['refused', 'refused'], false],
  ['is refused without a confirmation', ['required'], false],
  ['comes when the confirmation expired', [], true],
  ['comes when the confirmation expired, and is refused', ['refused'], true],
];

interface Outcome {
  value?: object;
  error?: { code?: string; message: string };
  /** What wallet-api had answered (or was about to) when the call ended. */
  seen: Answer[];
}

/** What a call said about the payment is what wallet-api saw of it at that moment; `other`: another call has it too. */
function expectTrue(where: string, { value, error, seen }: Outcome, other: boolean): void {
  const last = seen[seen.length - 1];
  const reached = seen.some((answer) => answer === 'accepted' || answer === 'lost');
  const said = `${where}: ${error ? `${error.code} ${error.message}` : 'sent'} [${seen.join(', ')}]`;
  const holds = (what: boolean) => expect([said, what]).toEqual([said, true]);
  if (value) holds(last === 'accepted');
  else if (/nothing was sent/i.test(error?.message ?? '')) holds(seen.length === 0);
  else if (/refused its submit/.test(error?.message ?? '')) holds(seen.length > 0 && !reached);
  else if (error?.code === 'submit-refused') holds(last === 'refused' || last === 'required');
  // The submit of the other call may have had no answer yet.
  else if (error?.code === 'submit-unknown') holds(reached || (other && seen.length > 0));
  // Taken over: it says nothing about the payment, that is for the other call.
  else holds(other && error?.message === 'A later call has the payment');
}

/**
 * One payment, given up or taken over with `act` by the caller's code: in its `at`-th call or reading, or (`ticks`) from outside after
 * as many microtasks. Checks what must hold however it ended, and answers what was called and read.
 */
async function drive(options: {
  signing: Signing;
  answers: Answer[];
  expired: boolean;
  act: Act;
  at?: number;
  ticks?: number;
}) {
  const { signing, act, expired } = options;
  const hits: string[] = [];
  const left = [...options.answers];
  const answers: Answer[] = [];
  const clock = { now: NOW() };
  let running = false;
  let shown = false;
  let gates = 0;
  let given: { what: string; sent: number } | undefined;
  let open = 0;
  let mostOpen = 0;
  let second: Promise<Outcome> | undefined;
  let asking = false;

  const outcome = (call: Promise<object>): Promise<Outcome> =>
    call.then(
      (value) => ({ value, seen: [...answers] }),
      (error: Outcome['error']) => ({ error, seen: [...answers] }),
    );
  const give = (what: string) => {
    given = { what, sent: answers.length };
    if (act === 'end') send.end();
    else if (act === 'cancel' || act === 'cancel refused') send.cancel(prepareId).catch(() => undefined);
    else {
      // Its gate is asked before the call returns.
      asking = act === 'declined';
      second = outcome(send.confirmAndSubmit({ blockchain: 'BitcoinRegtest', prepare: PREPARE }, SIGNED));
      asking = false;
    }
  };
  const hit = (what: string) => {
    if (!running) return;
    hits.push(what);
    if (hits.length === options.at) give(what);
  };

  const wallet = fakeWalletApi(PREPARE);
  if (act === 'cancel refused') wallet.bitcoinCancelPrepare.mockRejectedValue(new Error('SpendLockBusy'));
  wallet.bitcoinSubmit.mockImplementation(async () => {
    const answer = left.shift() ?? 'accepted';
    answers.push(answer);
    mostOpen = Math.max(mostOpen, ++open);
    hit('bitcoinSubmit()');
    // Open for some steps of the other calls.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    open--;
    if (answer !== 'accepted') throw ERRORS[answer];
    return watched({ txid, status: 'queued', alreadySubmitted: false }, 'answer', hit);
  });
  const signer = {
    get signPsbt() {
      hit('signer.signPsbt');
      return (...args: Parameters<KeyRingPsbtSigner['signPsbt']>) => {
        hit('signPsbt()');
        return DEVICE.signPsbt(...args);
      };
    },
  };
  const send = new BitcoinSend<WalletSubmitConfirmation>({
    api: wallet.api,
    submitAttempts: 2,
    now: () => {
      hit('now()');
      return clock.now;
    },
    submitBackoffMs: () => {
      hit('submitBackoffMs()');
      return 0;
    },
    confirmTransaction: async () => {
      if (asking) throw new Error('declined');
      if (++gates === 1 && expired) clock.now = Date.parse(PASSKEY_EXPIRES_AT);
      hit('confirmTransaction()');
      return watched(PASSKEY, 'confirmation', hit);
    },
    beforeSign: async () => {
      hit('beforeSign()');
      return true;
    },
    ...(signing === 'keys' ? { keys: RING } : { account: ACCOUNT, signer }),
  } as never);
  const confirm = (prepared: PreparedBitcoinAccountSend) => {
    shown = true;
    prepared.prepare = watched(prepared.prepare, 'prepared.prepare', hit);
    hit('confirm()');
    return true;
  };

  running = true;
  let settled = false;
  const params = (signing === 'keys' ? KEYS_PARAMS : SEND_PARAMS) as typeof SEND_PARAMS;
  const run = outcome(send.send(params, confirm)).finally(() => {
    settled = true;
  });
  let settledFirst = false;
  if (options.ticks !== undefined) {
    for (let i = 0; i < options.ticks; i++) await Promise.resolve();
    settledFirst = settled;
    // Before the payment is shown, the caller knows no `prepareId` to cancel.
    if (!settled && (act === 'end' || shown)) give(`tick ${options.ticks}`);
  }
  const first = await run;
  const { value, error } = first;
  const other = await second;
  const sent = answers.length;
  // Everything that is pending goes on first; without the millisecond of a timer, for the sweep is long.
  await new Promise((resolve) => setImmediate(resolve));
  const where = `${given?.what} of ${hits.join(', ')}`;
  const released = wallet.bitcoinCancelPrepare.mock.calls.map((call) => (call as unknown[])[1]);

  expectTrue(where, first, !!other);
  // Released, says the result only when wallet-api confirmed it.
  if (act === 'cancel refused') expect([where, error?.message]).not.toEqual([where, expect.stringMatching(/released/)]);
  // The calls are over: nobody keeps the signed payment.
  expect([where, reachable(send, [SIGNED.hex, SIGNED.psbt])]).toEqual([where, []]);
  // No two submits of the payment at the same time, whoever asks for them.
  expect([where, mostOpen <= 1]).toEqual([where, true]);
  if (other) {
    expectTrue(`the other call, ${where}`, other, true);
    expect([where, answers.length]).toEqual([where, sent]);
    // Never released while wallet-api may have it.
    if (answers.includes('accepted') || answers.includes('lost')) expect([where, released]).toEqual([where, []]);
    if (given?.sent === 0) {
      // Taken over before a submit; released only by wallet-api's refusal of the other call's submit.
      const taken = /^(A later call has the payment|The payment was released: wallet-api refused its submit$)/;
      expect([where, error?.message]).toEqual([where, expect.stringMatching(taken)]);
    } else if (options.ticks === undefined) {
      // Once a submit was handed off, the payment stays with the call that did it.
      const refused = 'Another call submits this payment: wait for its result, do not prepare a new one';
      expect([where, other.error?.code, other.error?.message]).toEqual([where, 'submit-unknown', refused]);
    }
    return { hits, answers, given, settledFirst };
  }

  // The result says what became of the payment, and nothing is sent after it.
  expect([where, answers.length]).toEqual([where, sent]);
  const last = answers[answers.length - 1];
  const gaveUp = act === 'end' ? 'sign-check-refused' : 'send-cancelled';
  if (!error) {
    expect([where, last]).toEqual([where, 'accepted']);
    expect(value).toMatchObject({ txid, status: 'queued', alreadySubmitted: false });
  } else if (error instanceof BitcoinSubmitError) {
    expect([where, error.code]).toEqual([where, last === 'lost' ? 'submit-unknown' : 'submit-refused']);
    expect([where, ['lost', 'refused', 'required'].includes(last)]).toEqual([where, true]);
  } else {
    expect([where, error.code]).toEqual([where, gaveUp]);
    // Only wallet-api's refusal of the confirmation, with which it queued nothing, may have come before.
    expect([where, answers.filter((answer) => answer !== 'refused')]).toEqual([where, []]);
    expect(given).toBeDefined();
  }
  // Given up before its submit is given up.
  if (given?.sent === 0) expect([where, error?.code, answers]).toEqual([where, gaveUp, []]);

  // Released once at most, and never while its signed form can still be submitted.
  const byItself =
    error instanceof BitcoinSubmitError
      ? last === 'required' || (last === 'refused' && signing === 'keys')
      : !!error && gates < 2;
  const expected = given && act !== 'end' ? true : byItself;
  expect([where, released]).toEqual([where, expected ? [prepareId] : []]);
  return { hits, answers, given, settledFirst };
}

/** Everything of the caller a payment of this form calls or reads. */
function callbacks(signing: Signing, answers: Answer[]): string[] {
  const accepted = answers[answers.length - 1] === 'accepted';
  return [
    'confirm()',
    ...['psbt', 'prepareId', 'txid', 'expiresAt'].map((name) => `prepared.prepare.${name}`),
    'now()',
    'confirmTransaction()',
    'beforeSign()',
    ...(signing === 'signer' ? ['signer.signPsbt', 'signPsbt()', 'confirmation.expiresAt'] : []),
    'confirmation.challengeId',
    'confirmation.response',
    'bitcoinSubmit()',
    ...(answers.includes('lost') ? ['submitBackoffMs()'] : []),
    ...(accepted ? ['answer.txid', 'answer.status', 'answer.alreadySubmitted'] : []),
  ];
}

describe.each(['keys', 'signer'] as const)('a payment signed by the %s', (signing) => {
  describe.each(ACTS)('is what every result says, with "%s"', (act) => {
    it.each(SCENARIOS)(
      'called by any callback or getter of the caller, when the submit %s',
      async (_name, answers, expired) => {
        for (let at = 1; ; at++) {
          const run = await drive({ signing, answers, expired, act, at });
          if (run.given) continue;
          // No further call or reading to do it in: this run was left alone, and shows that none was missed.
          expect(run.hits).toHaveLength(at - 1);
          expect([...new Set(run.hits)].sort()).toEqual(callbacks(signing, run.answers).sort());
          return;
        }
      },
      60_000,
    );

    it('called between any two steps', async () => {
      let given = 0;
      for (let ticks = 0; ; ticks++) {
        expect(ticks).toBeLessThan(500);
        const run = await drive({ signing, answers: [], expired: false, act, ticks });
        if (run.given) given++;
        if (run.settledFirst) break;
      }
      expect(given).toBeGreaterThan(10);
    }, 60_000);
  });
});

describe('a prepared payment has one run', () => {
  const setup = () => {
    const wallet = fakeWalletApi(PREPARE);
    const gate = jest.fn(async (): Promise<WalletSubmitConfirmation> => PASSKEY);
    const send = new BitcoinSend<WalletSubmitConfirmation>({
      api: wallet.api,
      keys: RING,
      now: NOW,
      confirmTransaction: gate,
    });
    return { ...wallet, gate, send };
  };
  const caught = (run: Promise<unknown>) => run.then(() => undefined).catch((error: unknown) => error);
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('takes no further step once a later run has the payment, and does not release it', async () => {
    const { send, bitcoinSubmit, bitcoinCancelPrepare } = setup();
    let answer!: (confirmed: boolean) => void;
    const first = caught(send.send(KEYS_PARAMS, () => new Promise<boolean>((resolve) => (answer = resolve))));
    await turn();
    await expect(send.send(KEYS_PARAMS, () => true)).resolves.toMatchObject({ txid });
    // The first run adopted the payment before: the second one took it over, and sent it.
    answer(true);
    const error = await first;
    expect(error).toMatchObject({
      code: 'submit-unknown',
      message: expect.stringMatching(/^A later call has the payment, but it was submitted;/),
    });
    // It never signed the payment itself.
    expect(error).not.toHaveProperty('signed');
    expect(bitcoinSubmit).toHaveBeenCalledTimes(1);
    expect(bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('leaves the payment to a caller that asks for its confirmation itself', async () => {
    const { send, gate, bitcoinSubmit, bitcoinCancelPrepare } = setup();
    let answer!: (confirmation: WalletSubmitConfirmation) => void;
    gate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const run = caught(send.send(KEYS_PARAMS, () => true));
    await turn();
    expect(gate).toHaveBeenCalledTimes(1);
    await expect(send.transactionConfirmation({ blockchain: 'BitcoinRegtest', prepare: PREPARE })).resolves.toBe(
      PASSKEY,
    );
    answer(PASSKEY);
    expect(await run).toMatchObject({ code: 'send-cancelled', message: 'A later call has the payment' });
    expect(bitcoinSubmit).not.toHaveBeenCalled();
    expect(bitcoinCancelPrepare).not.toHaveBeenCalled();
    expect(send.sign({ blockchain: 'BitcoinRegtest', prepare: PREPARE }).txid).toBe(txid);
  });

  it('asks no gate for a payment that was released while it was read', async () => {
    const { send, gate, bitcoinCancelPrepare } = setup();
    const prepare = {
      ...PREPARE,
      get txid() {
        void send.cancel(prepareId);
        return txid;
      },
    };
    const error = await caught(send.transactionConfirmation({ blockchain: 'BitcoinRegtest', prepare }));
    expect(error).toMatchObject({ code: 'send-cancelled' });
    expect(gate).not.toHaveBeenCalled();
    expect(bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
  });
});
