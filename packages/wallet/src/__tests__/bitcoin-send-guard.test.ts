import type { WalletSubmitConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { BitcoinSend, BitcoinSubmitError, KeyRingPsbtSigner } from '../index';
import type { PreparedBitcoinAccountSend } from '../index';
import { ACCOUNT, NOW, RING, SEND_PARAMS, fakeWalletApi, prepareAnswer } from './hardware/fixtures';

// `end()` and `cancel()` out of the caller's own code: every callback and every getter `BitcoinSend` calls or reads can
// call them, in the middle of a step. Whenever that is, the payment was submitted and the result is the submit's, or
// nothing was sent and the result says so.

const PREPARE = prepareAnswer();
const { prepareId, txid } = PREPARE;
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
type Act = 'end' | 'cancel';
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

/** An object of a class: every property is a getter that tells `read` when it is read. */
function watched<T extends object>(values: T, name: string, read: (what: string) => void): T {
  const type = {};
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(type, key, {
      get: () => {
        read(`${name}.${key}`);
        return value;
      },
    });
  }
  return Object.create(type);
}

/**
 * One payment, given up with `act` by the caller's code: in its `at`-th call or reading, or (`ticks`) from outside after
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

  const give = (what: string) => {
    given = { what, sent: answers.length };
    if (act === 'end') send.end();
    else void send.cancel(prepareId);
  };
  const hit = (what: string) => {
    if (!running) return;
    hits.push(what);
    if (hits.length === options.at) give(what);
  };

  const wallet = fakeWalletApi(PREPARE);
  wallet.bitcoinSubmit.mockImplementation(async () => {
    const answer = left.shift() ?? 'accepted';
    answers.push(answer);
    hit('bitcoinSubmit()');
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
  const run = send
    .send((signing === 'keys' ? KEYS_PARAMS : SEND_PARAMS) as typeof SEND_PARAMS, confirm)
    .then(
      (value) => ({ value, error: undefined }),
      (error: { code?: string }) => ({ value: undefined, error }),
    )
    .finally(() => {
      settled = true;
    });
  let settledFirst = false;
  if (options.ticks !== undefined) {
    for (let i = 0; i < options.ticks; i++) await Promise.resolve();
    settledFirst = settled;
    // Before the payment is shown, the caller knows no `prepareId` to cancel.
    if (!settled && (act === 'end' || shown)) give(`tick ${options.ticks}`);
  }
  const { value, error } = await run;
  const sent = answers.length;
  await new Promise((resolve) => setTimeout(resolve, 0));
  const where = `${given?.what} of ${hits.join(', ')}`;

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
  const released = wallet.bitcoinCancelPrepare.mock.calls.map((call) => (call as unknown[])[1]);
  const byItself =
    error instanceof BitcoinSubmitError
      ? last === 'required' || (last === 'refused' && signing === 'keys')
      : !!error && gates < 2;
  const expected = given && act === 'cancel' ? true : byItself;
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
  describe.each(['end', 'cancel'] as const)('is sent or given up, never both, with %s()', (act) => {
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
    // The first run adopted the payment before: the second one took it over.
    answer(true);
    expect(await first).toMatchObject({ code: 'send-cancelled' });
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
    expect(await run).toMatchObject({ code: 'send-cancelled' });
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
