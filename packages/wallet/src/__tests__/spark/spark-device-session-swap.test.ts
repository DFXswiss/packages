/**
 * A SEND THAT NEEDS A LEAF SWAP (README of this package, "Sending" and "FROST rule"):
 *
 *   wallet-api answers such a send as `prepared` without a package, with the amount, the fee and `swap.sats`. The
 *   user confirms amount, fee and the swap; the device then binds the send, tells wallet-api (`POST
 *   send/:id/confirm`), answers one leaf swap of exactly the value shown, and signs the one package that follows
 *   without a second question when it has exactly the confirmed amount and fee.
 *
 * The tests run the real `SparkDeviceSession` with its policy and rules; wallet-api and the SDK's signer are fakes.
 * What a dishonest sync service tries with this flow is in `spark-dishonest-server-swap.test.ts`.
 */
import type { WalletPaymentApproval, WalletSparkSend, WalletTransactionConfirmation } from '@dfx.swiss/core';
import {
  checkSparkSwapSend,
  SPARK_SEND_CREATE_ATTEMPTS,
  SPARK_SEND_PREPARE_TIMEOUT_MS,
  SPARK_SWAP_MAX_SATS,
  SPARK_SWAP_TOO_LARGE_MESSAGE,
  SparkSendMismatchError,
  SparkSwapChangedError,
  SparkSwapTooLargeError,
} from '../../index';
import type { SparkPreparedSend, SparkSendDecision, SparkSendResult } from '../../index';
import type {
  ConfirmableSparkSend,
  PreparedSparkConfirmation,
  SparkTransactionConfirmer,
} from '../../spark/device/spark-send-confirmation';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { BOLT11_DONATION } from './bolt11-vectors';
import { apiError, katKeys, transferLeaf } from './fake-signers';
import {
  flush,
  NOW,
  otherKeys,
  preparedSend,
  RECEIVER,
  refundJob,
  REFUSED,
  SEND_1,
  sendJob,
  startSession,
  SWAP_CONFIRMED_AT,
  swapSend,
  useFakeClock,
} from './session-harness';
import type { HarnessOptions, SendShape } from './session-harness';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;
type Decide = (
  prepared: SparkPreparedSend,
  approval: WalletPaymentApproval,
  call: number,
) => SparkSendDecision | Promise<SparkSendDecision>;

const JOB = sendJob('s-1');
/** The pinned service provider of mainnet, the receiver of a Lightning payment. */
const SSP_KEY = Array.from(Buffer.from(SPARK_SSP_IDENTITY_PUBLIC_KEY, 'hex'));
const YES: Decide = () => true;
const NEVER: Decide = () => new Promise(() => undefined);
/** What wallet-api answers for the swap of a send once the device confirmed it. */
const SWAPPED = { swap: { sats: 1000, confirmedAt: SWAP_CONFIRMED_AT } };

/** The send as wallet-api answers it while its confirmed swap runs. */
function runningSwap(swapSats = 1000, change: Partial<WalletSparkSend> = {}): WalletSparkSend {
  return swapSend(SEND_1, swapSats, change, SWAP_CONFIRMED_AT);
}

/** The package wallet-api stores after the swap: the leaf `leaf-p`, worth the amount and fee of the package. */
function packageRow(shape: Partial<SendShape> = {}, change: Partial<WalletSparkSend> = {}): WalletSparkSend {
  return preparedSend({ ...SEND_1, ...shape }, [transferLeaf('leaf-p')], { ...SWAPPED, ...change });
}

/** One poll interval of a waiting `send`. */
async function tick(steps = 1): Promise<void> {
  for (let i = 0; i < steps; i++) {
    await flush();
    await jest.advanceTimersByTimeAsync(1_000);
  }
  await flush();
}

/**
 * Starts a send whose `POST send` answers `first` and collects what the user was shown, the stages and the end. The
 * confirm route and the reads of the send are scripted by the test.
 */
async function run(
  harness: Harness,
  first: WalletSparkSend,
  decide: Decide = YES,
  request: Record<string, unknown> = {},
  options: { timeoutMs?: number } = {},
) {
  harness.api.sparkCreateSend.mockResolvedValueOnce(first);
  const shown: SparkPreparedSend[] = [];
  const stages: string[] = [];
  const confirm = jest.fn((prepared: SparkPreparedSend, approval: WalletPaymentApproval) => {
    shown.push(prepared);
    return decide(prepared, approval, shown.length);
  });
  const ended: { result?: SparkSendResult; error?: unknown } = {};
  void harness.session
    .send(
      {
        destination: first.destination,
        amountSats: first.amountSats as number,
        clientRequestId: first.clientRequestId as string,
        ...request,
      },
      confirm,
      { onProgress: (step) => stages.push(step.stage), ...options },
    )
    .then(
      (result) => (ended.result = result),
      (error: unknown) => (ended.error = error),
    );
  await flush();
  return { shown, stages, confirm, ended };
}

/** A session whose wallet-api answers the confirm route and the reads of the send with the running swap. */
async function start(options: HarnessOptions = {}, swapSats = 1000): Promise<Harness> {
  const harness = await startSession(options);
  harness.api.sparkConfirmSend.mockResolvedValue(runningSwap(swapSats));
  harness.api.sparkSend.mockResolvedValue(runningSwap(swapSats));
  return harness;
}

function assertion(challengeId: string): WalletTransactionConfirmation {
  return {
    challengeId,
    response: { id: 'Y3JlZA', rawId: 'Y3JlZA', type: 'public-key', response: {}, clientExtensionResults: {} },
  };
}

/** A fake gate while wallet-api asks for the passkey: every challenge gets a prompt of its own (`challenge-<n>`). */
function fakePasskey() {
  const prompts: jest.Mock[] = [];
  const gate = jest.fn(async (_send: ConfirmableSparkSend): Promise<PreparedSparkConfirmation> => {
    const number = prompts.length + 1;
    const prompt = jest.fn(async () => assertion(`challenge-${number}`));
    prompts.push(prompt);
    return { expiresAt: Date.now() + 300_000, confirm: prompt };
  });
  return { passkey: gate as SparkTransactionConfirmer & typeof gate, prompts };
}

/** The confirming click as an app writes it: `approve()` in the handler, then yes. */
const CLICK: Decide = (_prepared, approval) => {
  approval.approve();
  return true;
};

describe('a send that needs a leaf swap: the confirmation', () => {
  it('shows amount, fee, total and the value of the swap, swaps after the yes and signs the package without a second question', async () => {
    const harness = await start();
    const { api, signers } = harness;
    api.sparkSignSend.mockResolvedValue(packageRow({}, { status: 'published' }));
    const { shown, stages, confirm, ended } = await run(harness, swapSend(SEND_1, 1000));

    expect(shown).toEqual([
      {
        id: 's-1',
        clientRequestId: SEND_1.clientRequestId,
        destination: { kind: 'spark', address: RECEIVER.address, identityPublicKey: RECEIVER.identityPublicKey },
        amountSat: 1005,
        feeSat: 0,
        totalSat: 1005,
        swapSats: 1000,
        amountFiat: null,
        rate: null,
        invoiceExpiresAt: null,
        expiresAt: new Date(NOW + 600_000).toISOString(),
        renewals: 0,
        lnurl: null,
      },
    ]);
    // The yes went to wallet-api, once, without a confirmation (wallet-api asks for none here).
    expect(api.sparkConfirmSend.mock.calls).toEqual([['s-1', {}, 'tok']]);
    expect(signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();

    // The sync service swaps: the device signs the swap of the value it showed, and claims what comes back.
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    expect(await harness.claim(JOB, ['leaf-c'])).toBe('signed');
    expect(ended).toEqual({});

    // Then it stores the package: the confirmed amount and fee, for the confirmed receiver.
    api.sparkSend.mockResolvedValueOnce(packageRow());
    await tick();
    expect(ended.result).toMatchObject({ outcome: 'published', final: true });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(2);
    expect(api.sparkSignSend.mock.calls).toEqual([
      ['s-1', { signature: { type: 'transfer', signed: { bytes: [1, 2, 3] } } }, 'tok'],
    ]);
    expect(api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
    expect(stages).toEqual(['creating', 'preparing', 'confirming', 'swapping', 'signing', 'following']);
    // The refunds of the package are the device's own hashes: it gives its shares for them.
    expect(await harness.frost(JOB, refundJob('send', 'leaf-p', { value: 1005 }))).toBe('signed');
    await harness.session.disconnect();
  });

  it('waits through the preparation and shows the swap when the send is prepared', async () => {
    const harness = await start();
    harness.api.sparkSend.mockReset();
    let prepared: (row: WalletSparkSend) => void = () => undefined;
    harness.api.sparkSend.mockReturnValueOnce(new Promise<WalletSparkSend>((resolve) => (prepared = resolve)));
    const { confirm, stages } = await run(harness, swapSend(SEND_1, 1000, { status: 'requested' }), NEVER);
    expect(confirm).not.toHaveBeenCalled();
    prepared(swapSend(SEND_1, 1000));
    await tick();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(stages).toEqual(['creating', 'preparing', 'confirming']);
    await harness.session.disconnect();
  });

  it.each([
    ['declines', false, 'spark-send-declined', 'user-declined'],
    ['answers nothing that is a yes', 'yes' as unknown as boolean, 'spark-send-declined', 'user-declined'],
  ])('signs nothing and confirms nothing at wallet-api when the user %s', async (_label, answer, code, refusal) => {
    const harness = await start();
    const { ended } = await run(harness, swapSend(SEND_1, 1000), () => answer);
    expect(ended.error).toMatchObject({ code });
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: refusal }, 'tok']]);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('asks for a current send on the wish of the user, and shows what is prepared then', async () => {
    const harness = await start();
    // The renewed send needs a swap of another value.
    harness.api.sparkRenewSend.mockResolvedValueOnce(swapSend(SEND_1, 2000));
    const { shown, confirm } = await run(harness, swapSend(SEND_1, 1000), (_prepared, _approval, call) =>
      call === 1 ? 'renew' : NEVER(_prepared, _approval, call),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(shown.map((prepared) => [prepared.swapSats, prepared.renewals])).toEqual([
      [1000, 0],
      [2000, 1],
    ]);
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('binds the yes to the wallet it was given for: not when the session was started for another one meanwhile', async () => {
    const harness = await start();
    let answer!: (decision: boolean) => void;
    const { ended } = await run(harness, swapSend(SEND_1, 1000), () => new Promise((resolve) => (answer = resolve)));
    await harness.reconnect(otherKeys());
    answer(true);
    await flush();
    expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    await harness.reconnect(katKeys());
    await harness.session.disconnect();
  });
});

describe('a send that needs a leaf swap: what is checked before the user is asked', () => {
  /** The send ends with `error` before the user is asked; it is closed with `policy` and nothing is confirmed. */
  async function refusedUnasked(
    row: WalletSparkSend,
    error: Record<string, unknown>,
    request: Record<string, unknown> = {},
  ): Promise<unknown> {
    const harness = await start();
    const { confirm, ended } = await run(harness, row, YES, request);
    expect(ended.error).toMatchObject(error);
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: 'policy' }, 'tok']]);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
    return ended.error;
  }

  it('refuses a swap above the cap with its own error, and asks for one at the cap', async () => {
    expect(SPARK_SWAP_MAX_SATS).toBe(BigInt(1_000_000));
    for (const swapSats of [1_000_001, 2_000_000, 100_000_000]) {
      const error = await refusedUnasked(swapSend(SEND_1, swapSats), { code: 'spark-swap-too-large' });
      expect(error).toBeInstanceOf(SparkSwapTooLargeError);
      expect(error).toMatchObject({
        sendId: 's-1',
        swapSats,
        maxSwapSats: 1_000_000,
        message: SPARK_SWAP_TOO_LARGE_MESSAGE,
      });
    }
    expect(SPARK_SWAP_TOO_LARGE_MESSAGE).toContain('1,000,000 sats');

    const harness = await start({}, 1_000_000);
    const { confirm, ended } = await run(harness, swapSend(SEND_1, 1_000_000));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ended).toEqual({});
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('applies the amount checks of a package to the amount and the fee of the send', async () => {
    // Another amount than the user entered.
    await refusedUnasked(swapSend({ ...SEND_1, amountSat: 1006 }, 1000, { amountSats: 1005 }), { mismatch: 'amount' });
    await refusedUnasked(swapSend({ ...SEND_1, amountSat: 1004 }, 1000, { amountSats: 1005 }), { mismatch: 'amount' });
    // Amount and fee above the maximum the caller gave: a Lightning payment, whose fee the service provider takes.
    const invoice = { destination: BOLT11_DONATION, kind: 'bolt11', amountSats: 1000 } as const;
    const lightning = swapSend({ ...SEND_1, amountSat: 1000, feeSat: 5 }, 1000, invoice);
    await refusedUnasked(lightning, { mismatch: 'total' }, { maxTotalSats: 1004 });
    // A fee to a Spark address, also within the maximum: every leaf goes to the receiver, the fee as well.
    await refusedUnasked(swapSend({ ...SEND_1, feeSat: 1 }, 1000), { mismatch: 'fee' }, { maxTotalSats: 1006 });
    await refusedUnasked(swapSend({ ...SEND_1, feeSat: 50_000 }, 1000), { mismatch: 'fee' });
    // No amounts in whole sats.
    await refusedUnasked(swapSend(SEND_1, 1000, { amountSat: null }), { mismatch: 'amount-invalid' });
    await refusedUnasked(swapSend(SEND_1, 1000, { feeSat: null }), { mismatch: 'amount-invalid' });
    await refusedUnasked(swapSend(SEND_1, 1000, { feeSat: -1 }), { mismatch: 'amount-invalid' });
  });

  it('asks for a send within the maximum the caller gave', async () => {
    const harness = await start();
    const { shown } = await run(harness, swapSend(SEND_1, 1000), NEVER, { maxTotalSats: 1005 });
    expect(shown).toHaveLength(1);
    await harness.session.disconnect();
  });

  it.each([
    ['zero', 0],
    ['a fraction', 1000.5],
    ['a negative number', -1000],
    ['text', '1000'],
    ['nothing', undefined],
  ])('refuses a swap whose value is %s', async (_label, sats) => {
    await refusedUnasked(swapSend(SEND_1, 1000, { swap: { sats, confirmedAt: null } as never }), {
      code: 'spark-send-mismatch',
      mismatch: 'swap',
    });
  });

  it('takes a prepared send without a package as a swap to confirm only when it names a swap, with or without the package field', async () => {
    for (const pkg of [null, undefined]) {
      const harness = await start();
      const { shown } = await run(harness, swapSend(SEND_1, 1000, { package: pkg }), NEVER);
      expect(shown.map((prepared) => prepared.swapSats)).toEqual([1000]);
      await harness.session.disconnect();
    }
    // No swap to confirm and no package to read: there is nothing the device could show or sign.
    const ends: [unknown, Record<string, unknown>, string][] = [
      [null, { code: 'spark-send-mismatch', mismatch: 'package-invalid' }, 'policy'],
      [undefined, { code: 'spark-codec-invalid' }, 'invalid-request'],
    ];
    for (const swap of ['swap', null, undefined]) {
      for (const [pkg, error, refusal] of ends) {
        const harness = await start();
        const { confirm, ended } = await run(harness, swapSend(SEND_1, 1000, { swap: swap as never, package: pkg }));
        expect(ended.error).toMatchObject(error);
        expect(confirm).not.toHaveBeenCalled();
        expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
        expect(harness.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: refusal }, 'tok']]);
        expect(harness.signerCalls()).toEqual([]);
        await harness.session.disconnect();
      }
    }
  });

  it('checks the quote of an amount entered in fiat before the swap is shown', async () => {
    const fiat = { amount: '10.50', currency: 'chf' as const };
    const rate = { currency: 'chf', price: 72514.31, time: '2026-12-01T11:59:50.000Z' };
    const quoted = { amountSats: 14_480, amountFiat: fiat, rate, amountSat: 14_480, feeSat: 0 };
    const request = { amountSats: undefined, amountFiat: fiat };

    const harness = await start();
    const { shown } = await run(harness, swapSend(SEND_1, 16_384, quoted), NEVER, request);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ amountSat: 14_480, feeSat: 0, totalSat: 14_480, swapSats: 16_384 });
    expect(shown[0]).toMatchObject({ amountFiat: fiat, rate });
    await harness.session.disconnect();

    // Sats that are not that fiat amount at that price.
    await refusedUnasked(
      swapSend(SEND_1, 16_384, { ...quoted, amountSats: 20_000, amountSat: 20_000 }),
      { mismatch: 'rate' },
      request,
    );
  });

  it('prepares a send again whose time ran out before the user was asked', async () => {
    const harness = await start();
    harness.api.sparkRenewSend.mockResolvedValueOnce(swapSend(SEND_1, 1000));
    const expired = swapSend(SEND_1, 1000, { expiresAt: new Date(NOW - 1).toISOString() });
    const { shown } = await run(harness, expired, NEVER);
    expect(harness.api.sparkRenewSend).toHaveBeenCalledTimes(1);
    expect(shown.map((prepared) => prepared.renewals)).toEqual([1]);
    await harness.session.disconnect();
  });
});

describe('a send that needs a leaf swap: the passkey confirmation', () => {
  it('asks the passkey once, in the click of the one confirmation, and wallet-api takes it with the swap, before anything is signed', async () => {
    const { passkey, prompts } = fakePasskey();
    const harness = await start({ session: { confirmTransaction: passkey } });
    harness.api.sparkSignSend.mockResolvedValue(packageRow({}, { status: 'published' }));
    const { stages, confirm, ended } = await run(harness, swapSend(SEND_1, 1000), CLICK);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkConfirmSend.mock.calls).toEqual([
      ['s-1', { confirmation: assertion('challenge-1') }, 'tok'],
    ]);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');

    harness.api.sparkSend.mockResolvedValueOnce(packageRow());
    await tick();
    expect(ended.result).toMatchObject({ outcome: 'published' });
    // One confirmation, one passkey prompt, bound to the amount, fee and swap shown: the package that follows the
    // swap with exactly them is signed without a second question, and wallet-api is not asked again.
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(passkey).toHaveBeenCalledTimes(1);
    expect(passkey.mock.calls[0][0]).toMatchObject({ id: 's-1', swapSats: expect.any(Number) });
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend.mock.calls).toEqual([
      ['s-1', { signature: { type: 'transfer', signed: { bytes: [1, 2, 3] } } }, 'tok'],
    ]);
    expect(stages).toEqual(['creating', 'preparing', 'confirming', 'verifying', 'swapping', 'signing', 'following']);
    await harness.session.disconnect();
  });

  it('confirms nothing at wallet-api and binds nothing when the click did not start the passkey prompt', async () => {
    const { passkey, prompts } = fakePasskey();
    const harness = await start({ session: { confirmTransaction: passkey } });
    const { ended } = await run(harness, swapSend(SEND_1, 1000), YES);
    expect(ended.error).toMatchObject({ code: 'passkey-not-started' });
    expect(prompts[0]).not.toHaveBeenCalled();
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('asks a fresh challenge for each confirm step of a swap that has to be confirmed twice', async () => {
    const { passkey, prompts } = fakePasskey();
    const harness = await start({ session: { confirmTransaction: passkey } });
    harness.api.sparkRenewSend.mockResolvedValueOnce(swapSend(SEND_1, 1000));
    const { confirm } = await run(harness, swapSend(SEND_1, 1000), (prepared, approval, call) =>
      call === 1 ? 'renew' : NEVER(prepared, approval, call),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(passkey).toHaveBeenCalledTimes(2);
    // Each confirm step has its own challenge.
    expect(prompts).toHaveLength(2);
    await harness.session.disconnect();
  });
});

describe('a send that needs a leaf swap: the confirm route', () => {
  it('prepares the send again when it ran out before the confirmation arrived, and asks the user again', async () => {
    const harness = await start();
    harness.api.sparkConfirmSend.mockReset();
    harness.api.sparkConfirmSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    // After the renewal the leaves add up: a package with the same amount and fee.
    harness.api.sparkRenewSend.mockResolvedValueOnce(preparedSend(SEND_1, [transferLeaf('leaf-p')]));
    const { shown, confirm } = await run(harness, swapSend(SEND_1, 1000), (prepared, approval, call) =>
      call === 1 ? true : NEVER(prepared, approval, call),
    );
    expect(harness.api.sparkRenewSend).toHaveBeenCalledTimes(1);
    // The yes ended with the renewal: the package is shown, and nothing of the job is answered meanwhile.
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(shown.map((prepared) => prepared.swapSats)).toEqual([1000, null]);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('asks again when the answer of the route is lost: repeating the confirmation changes nothing', async () => {
    const harness = await start();
    harness.api.sparkConfirmSend.mockReset();
    harness.api.sparkConfirmSend
      .mockRejectedValueOnce(apiError('Network error', 0))
      .mockRejectedValueOnce(apiError('Network error', 0))
      .mockResolvedValue(runningSwap());
    const { ended, stages } = await run(harness, swapSend(SEND_1, 1000));
    await tick(2);
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(3);
    expect(ended).toEqual({});
    expect(stages[stages.length - 1]).toBe('swapping');
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    await harness.session.disconnect();
  });

  it('gives up after as many lost answers as a send is posted, and closes the send', async () => {
    const harness = await start();
    harness.api.sparkConfirmSend.mockReset();
    harness.api.sparkConfirmSend.mockRejectedValue(apiError('Network error', 0));
    const { ended } = await run(harness, swapSend(SEND_1, 1000));
    await tick(SPARK_SEND_CREATE_ATTEMPTS);
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(SPARK_SEND_CREATE_ATTEMPTS);
    expect(ended.error).toMatchObject({ statusCode: 0 });
    expect(harness.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: 'invalid-request' }, 'tok']]);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it.each([
    ['SparkRequestClosed', 409],
    ['SparkRequestNotFound', 404],
  ])('ends with the refusal of wallet-api for %s, and answers no request of the job after it', async (code, status) => {
    const harness = await start();
    harness.api.sparkConfirmSend.mockReset();
    harness.api.sparkConfirmSend.mockRejectedValue(apiError(code, status));
    const { ended } = await run(harness, swapSend(SEND_1, 1000));
    expect(ended.error).toMatchObject({ code });
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    await harness.session.disconnect();
  });
});

describe('a send that needs a leaf swap: while the swap runs', () => {
  it('reads the send again when a read is lost, and ends with any other failure of a read', async () => {
    const harness = await start();
    harness.api.sparkSend.mockReset();
    harness.api.sparkSend
      .mockRejectedValueOnce(apiError('Network error', 0))
      .mockResolvedValueOnce(runningSwap())
      .mockRejectedValueOnce(apiError('SessionInvalid', 401));
    const { ended } = await run(harness, swapSend(SEND_1, 1000));
    // The first read is made at once and lost; the next one comes after a pause of a second.
    expect(harness.api.sparkSend).toHaveBeenCalledTimes(1);
    await tick();
    expect(harness.api.sparkSend).toHaveBeenCalledTimes(2);
    expect(ended).toEqual({});
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    await tick();
    expect(ended.error).toMatchObject({ code: 'SessionInvalid' });
    await harness.session.disconnect();

    // Only while a swap runs: a read that is lost while the send is still being prepared ends the call, as before.
    const preparing = await start();
    preparing.api.sparkSend.mockReset();
    preparing.api.sparkSend.mockRejectedValueOnce(apiError('Network error', 0));
    const requested = await run(preparing, swapSend(SEND_1, 1000, { status: 'requested' }));
    await tick();
    expect(requested.ended.error).toMatchObject({ statusCode: 0 });
    await preparing.session.disconnect();
  });

  it('gives up when no package is stored in time, and answers nothing of the job after that', async () => {
    const harness = await start();
    const { ended } = await run(harness, swapSend(SEND_1, 1000), YES, {}, { timeoutMs: 3_000 });
    await tick(2);
    expect(ended).toEqual({});
    await tick(2);
    expect(ended.error).toMatchObject({ code: 'spark-timeout' });
    expect(harness.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: 'invalid-request' }, 'tok']]);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('waits as long as a send is prepared when the caller names no time', async () => {
    const harness = await start();
    const { ended } = await run(harness, swapSend(SEND_1, 1000));
    await jest.advanceTimersByTimeAsync(SPARK_SEND_PREPARE_TIMEOUT_MS - 2_000);
    expect(ended).toEqual({});
    await tick(3);
    expect(ended.error).toMatchObject({ code: 'spark-timeout' });
    await harness.session.disconnect();
  });

  it.each(['swap-changed', 'swap-incomplete', 'swap-interrupted', 'sign-context', 'signer-refused'])(
    'answers a send that failed with %s as failed: a new payment may be made',
    async (errorCode) => {
      const harness = await start();
      const { ended } = await run(harness, swapSend(SEND_1, 1000));
      harness.api.sparkSend.mockResolvedValueOnce(runningSwap(1000, { status: 'failed', errorCode }));
      await tick();
      expect(ended.result).toMatchObject({ outcome: 'failed', final: true, mayPayAgain: true });
      expect(ended.result?.send.errorCode).toBe(errorCode);
      expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
      // Nothing of the job is answered any more.
      expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
      await harness.session.disconnect();
    },
  );

  it('asks the user again for what is prepared after the send ran out during the swap', async () => {
    const harness = await start();
    harness.api.sparkRenewSend.mockResolvedValueOnce(preparedSend(SEND_1, [transferLeaf('leaf-p')]));
    const { shown, confirm } = await run(harness, swapSend(SEND_1, 1000), (prepared, approval, call) =>
      call === 1 ? true : NEVER(prepared, approval, call),
    );
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    harness.api.sparkSend.mockResolvedValueOnce(runningSwap(1000, { status: 'expired' }));
    await tick();
    expect(harness.api.sparkRenewSend).toHaveBeenCalledTimes(1);
    // The same amount and fee, and still a new question: the yes was for the send as it was prepared then.
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(shown[1]).toMatchObject({ amountSat: 1005, feeSat: 0, swapSats: null, renewals: 1 });
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('waits for a swap another session confirmed, answers none of its requests, and asks before it signs the package', async () => {
    const harness = await start();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    // The row is confirmed at wallet-api; this session never asked the user.
    const { confirm, stages } = await run(harness, runningSwap(), (prepared, approval, call) =>
      call === 1 ? NEVER(prepared, approval, call) : true,
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(stages).toEqual(['creating', 'swapping']);
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);

    harness.api.sparkSend.mockResolvedValueOnce(packageRow());
    await tick();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toMatchObject({ amountSat: 1005, feeSat: 0, swapSats: null });
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });
});

describe('a send that needs a leaf swap: the package after the swap', () => {
  it.each([
    // A send to a Spark address has no fee: a package with one fails the check of every package.
    ['a fee', { feeSat: 1 }, {}, 'fee'],
    // Another amount than the user entered fails the check of every package.
    ['a higher amount', { amountSat: 1006 }, { amountSats: 1006 }, 'amount'],
  ])('refuses a package with %s: not signed, and no second question', async (_label, shape, change, mismatch) => {
    const harness = await start();
    const { confirm, ended } = await run(harness, swapSend(SEND_1, 1000), YES);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    harness.api.sparkSend.mockResolvedValueOnce(packageRow(shape, change));
    await tick();
    expect(ended.error).toMatchObject({ code: 'spark-send-mismatch', mismatch });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: 'policy' }, 'tok']]);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it.each([
    ['a higher fee', 6],
    ['a lower fee', 4],
  ])('refuses a package of a Lightning payment with %s: not signed, and no second question', async (_label, fee) => {
    // An amount-less invoice of 1000 sats with a fee of 5, which the service provider takes.
    const invoice = { destination: BOLT11_DONATION, kind: 'bolt11', amountSats: 1000 } as const;
    const lightning = (row: WalletSparkSend): WalletSparkSend => {
      const target = { type: 'lightning', bolt11: BOLT11_DONATION };
      return row.package ? { ...row, ...invoice, target, package: { ...(row.package as object), target } } : row;
    };
    const shape = { ...SEND_1, amountSat: 1000, receiverPublicKey: SSP_KEY };
    const harness = await start();
    const swapping = swapSend({ ...shape, feeSat: 5 }, 1000, invoice, SWAP_CONFIRMED_AT);
    harness.api.sparkConfirmSend.mockResolvedValue(swapping);
    harness.api.sparkSend.mockResolvedValue(swapping);
    const { confirm, ended } = await run(harness, swapSend({ ...shape, feeSat: 5 }, 1000, invoice), YES);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    harness.api.sparkSend.mockResolvedValueOnce(
      lightning(preparedSend({ ...shape, feeSat: fee }, [transferLeaf('leaf-p')], SWAPPED)),
    );
    await tick();
    expect(ended.error).toBeInstanceOf(SparkSwapChangedError);
    expect(ended.error).toMatchObject({
      code: 'spark-swap-changed',
      sendId: 's-1',
      confirmedAmountSat: 1000,
      confirmedFeeSat: 5,
      amountSat: 1000,
      feeSat: fee,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: 'policy' }, 'tok']]);
    // The send is unbound: nothing more of its job is answered.
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('refuses a package with another amount of a fiat send, whose sats the device knows only from the confirmation', async () => {
    const fiat = { amount: '10.50', currency: 'chf' as const };
    const rate = { currency: 'chf', price: 72514.31, time: '2026-12-01T11:59:50.000Z' };
    const quoted = { amountSats: 14_480, amountFiat: fiat, rate, amountSat: 14_480, feeSat: 0 };
    const harness = await start();
    harness.api.sparkConfirmSend.mockResolvedValue(swapSend(SEND_1, 16_384, quoted, SWAP_CONFIRMED_AT));
    harness.api.sparkSend.mockResolvedValue(swapSend(SEND_1, 16_384, quoted, SWAP_CONFIRMED_AT));
    const { confirm, ended } = await run(harness, swapSend(SEND_1, 16_384, quoted), YES, {
      amountSats: undefined,
      amountFiat: fiat,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    // The package has another amount by one sat, with a quote that still fits (the rounding step of the check).
    const other = { ...quoted, amountSats: 14_479, amountSat: 14_479 };
    harness.api.sparkSend.mockResolvedValueOnce(
      preparedSend({ ...SEND_1, amountSat: 14_479 }, [transferLeaf('leaf-p')], {
        ...other,
        swap: { sats: 16_384, confirmedAt: SWAP_CONFIRMED_AT },
      }),
    );
    await tick();
    expect(ended.error).toMatchObject({
      code: 'spark-swap-changed',
      confirmedAmountSat: 14_480,
      amountSat: 14_479,
      confirmedFeeSat: 0,
      feeSat: 0,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('prepares the send again when the package ran out before it was signed, and asks the user again', async () => {
    const harness = await start();
    harness.api.sparkRenewSend.mockResolvedValueOnce(preparedSend(SEND_1, [transferLeaf('leaf-q')]));
    const { confirm } = await run(harness, swapSend(SEND_1, 1000), (prepared, approval, call) =>
      call === 1 ? true : NEVER(prepared, approval, call),
    );
    harness.api.sparkSend.mockResolvedValueOnce(packageRow({}, { expiresAt: new Date(NOW + 500).toISOString() }));
    await tick();
    expect(harness.api.sparkRenewSend).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('signs one package per confirmation: a package whose signature is answered with 410 is followed, not renewed', async () => {
    const harness = await start();
    harness.api.sparkSignSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    const { confirm } = await run(harness, swapSend(SEND_1, 1000), (prepared, approval, call) =>
      call === 1 ? true : NEVER(prepared, approval, call),
    );
    harness.api.sparkSend.mockResolvedValueOnce(packageRow());
    await tick();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('asks again for a package whose send the app declined while the swap ran', async () => {
    const harness = await start();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const { confirm } = await run(harness, swapSend(SEND_1, 1000), (prepared, approval, call) =>
      call === 1 ? true : NEVER(prepared, approval, call),
    );
    await harness.session.declineSend('s-1');
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    // wallet-api shows the package all the same: the yes does not stand any more, so the package is shown.
    harness.api.sparkSend.mockResolvedValueOnce(packageRow());
    await tick();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });
});

describe('checkSparkSwapSend', () => {
  const destination = {
    kind: 'spark' as const,
    address: RECEIVER.address,
    identityPublicKey: RECEIVER.identityPublicKey,
  };
  const confirmation = { destination, amountSats: 1005, maxTotalSats: 1005 };
  const row = (change: Partial<WalletSparkSend> = {}) => swapSend(SEND_1, 1000, change);
  /** An amount-less invoice of 1000 sats: a Lightning payment, whose fee the service provider takes. */
  const lightning = {
    destination: { kind: 'bolt11' as const, invoice: BOLT11_DONATION },
    amountSats: 1000,
    maxTotalSats: 1005,
  };
  const mismatch = (check: () => unknown): string | undefined => {
    try {
      check();
      return undefined;
    } catch (error) {
      expect(error).toBeInstanceOf(SparkSendMismatchError);
      return (error as SparkSendMismatchError).mismatch;
    }
  };

  it('answers what to show: the amount, the fee and the value of the swap', () => {
    expect(checkSparkSwapSend(row(), confirmation, { now: NOW })).toEqual({
      amountSat: 1005,
      feeSat: 0,
      swapSats: 1000,
    });
    // Without a time of its own it reads the clock.
    expect(checkSparkSwapSend(row(), confirmation)).toEqual({ amountSat: 1005, feeSat: 0, swapSats: 1000 });
    // A Lightning payment has a fee.
    expect(checkSparkSwapSend(row({ amountSat: 1000, feeSat: 5 }), lightning, { now: NOW })).toEqual({
      amountSat: 1000,
      feeSat: 5,
      swapSats: 1000,
    });
  });

  it('names what is wrong, in the order of the checks', () => {
    const now = { now: NOW };
    expect(mismatch(() => checkSparkSwapSend(row({ status: 'requested' }), confirmation, now))).toBe('not-prepared');
    expect(mismatch(() => checkSparkSwapSend(row({ expiresAt: null }), confirmation, now))).toBe('expired');
    expect(mismatch(() => checkSparkSwapSend(row({ expiresAt: 'soon' }), confirmation, now))).toBe('expired');
    expect(mismatch(() => checkSparkSwapSend(row({ expiresAt: new Date(NOW).toISOString() }), confirmation, now))).toBe(
      'expired',
    );
    expect(mismatch(() => checkSparkSwapSend(row(), confirmation, { now: NOW + 600_000 }))).toBe('expired');
    expect(mismatch(() => checkSparkSwapSend(row(), confirmation, { now: NOW + 599_999 }))).toBeUndefined();
    expect(mismatch(() => checkSparkSwapSend(row({ amountSat: 0 }), confirmation, now))).toBe('amount-invalid');
    expect(mismatch(() => checkSparkSwapSend(row({ amountSat: 1.5 }), confirmation, now))).toBe('amount-invalid');
    expect(mismatch(() => checkSparkSwapSend(row({ feeSat: 0.5 }), confirmation, now))).toBe('amount-invalid');
    expect(mismatch(() => checkSparkSwapSend(row({ swap: null }), confirmation, now))).toBe('swap');
    expect(mismatch(() => checkSparkSwapSend(row({ swap: [1000] as never }), confirmation, now))).toBe('swap');
    // A fee to a Spark address, named before the amount and the maximum.
    const fee = { ...confirmation, maxTotalSats: 51_005 };
    expect(mismatch(() => checkSparkSwapSend(row({ feeSat: 1 }), fee, now))).toBe('fee');
    expect(mismatch(() => checkSparkSwapSend(row({ feeSat: 50_000 }), fee, now))).toBe('fee');
    expect(mismatch(() => checkSparkSwapSend(row({ feeSat: 50_000, amountSat: 999 }), confirmation, now))).toBe('fee');
    expect(mismatch(() => checkSparkSwapSend(row({ amountSat: 999 }), confirmation, now))).toBe('amount');
    expect(mismatch(() => checkSparkSwapSend(row(), { ...confirmation, amountSats: undefined }, now))).toBe('amount');
    expect(mismatch(() => checkSparkSwapSend(row(), { ...confirmation, maxTotalSats: 1004 }, now))).toBe('total');
    expect(mismatch(() => checkSparkSwapSend(row(), { ...confirmation, maxTotalSats: NaN }, now))).toBe('total');
    // An amount the confirmation itself contradicts: the invoice fixes another one.
    const invoice = { kind: 'bolt11' as const, invoice: 'lnbc1', amountSats: 2000 };
    expect(mismatch(() => checkSparkSwapSend(row(), { ...confirmation, destination: invoice }, now))).toBe('amount');
  });
});
