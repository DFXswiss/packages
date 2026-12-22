/**
 * The passkey confirmation of a Spark send in `SparkDeviceSession.send` (wallet-api feature
 * `transactionPasskeyConfirmation`, option `confirmTransaction`):
 *
 * - everything asynchronous of the passkey (the challenge of wallet-api for this send, bound to what is shown) runs
 *   before the confirm step is offered, and the confirming click opens the prompt itself: the prompt has been asked for
 *   when `approval.approve()` returns, with no `await` and no microtask in between;
 * - wallet-api takes the confirmation of the send (`POST spark/send/:id/confirm`) with the assertion before the device
 *   signs anything; a refusal there (missing, another passkey, used before, bound to another send, a fee that changed)
 *   ends the send unsigned;
 * - every confirmation has its own assertion, so a renewed package is confirmed again with a fresh challenge;
 * - a signature wallet-api refuses with 403 `TransactionConfirmationRequired` is discarded and the send refused: the
 *   app starts the payment again, with the confirmation first.
 */
import type { WalletPaymentApproval, WalletSparkSend, WalletTransactionConfirmation } from '@dfx.swiss/core';
import type { WalletSparkSignRequest } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  PasskeyDeclinedError,
  SPARK_CONFIRMATION_REFRESH_MS,
  SparkConfirmationRestartError,
} from '../../spark/device/spark-send-confirmation';
import type {
  ConfirmableSparkSend,
  PreparedSparkConfirmation,
  SparkTransactionConfirmer,
} from '../../spark/device/spark-send-confirmation';
import {
  SPARK_REQUEST_POLL_MS,
  SparkDeviceSession,
  SparkDeviceSessionOptions,
  SparkPreparedSend,
  SparkSendDecision,
  SparkSendProgress,
  SparkSendResult,
} from '../../spark/device/spark-device-session';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { hexToBytes } from '../../util/bytes';
import {
  apiError,
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  OPERATOR_RECIPIENTS,
  withSignContext,
} from './fake-signers';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;
const RECEIVER_KEY = Array.from(hexToBytes(RECEIVER.identityPublicKey));
const SSP = Array.from(hexToBytes(SPARK_SSP_IDENTITY_PUBLIC_KEY));
const REQUEST = {
  destination: RECEIVER.address,
  amountSats: 1000,
  maxTotalSats: 1005,
  clientRequestId: '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01',
};

function assertion(challengeId: string): WalletTransactionConfirmation {
  return {
    challengeId,
    response: { id: 'Y3JlZA', rawId: 'Y3JlZA', type: 'public-key', response: {}, clientExtensionResults: {} },
  };
}

/** wallet-api's refusal of a request that came without the confirmation it asks for. */
function confirmationRequired(): ApiException {
  return new ApiException(403, 'TransactionConfirmationRequired', 'TransactionConfirmationRequired');
}

/** wallet-api's refusal of a confirmation that is not a fresh one of this account for exactly this send. */
function confirmationInvalid(): ApiException {
  return new ApiException(400, 'TransactionConfirmationInvalid', 'TransactionConfirmationInvalid');
}

function sendRow(status: string, change: Partial<WalletSparkSend> = {}, transferId = 't', feeSat = 0): WalletSparkSend {
  const ready = status === 'prepared';
  const pkg = {
    type: 'transfer',
    prepareTransfer: {
      transferId,
      receiverPublicKey: RECEIVER_KEY,
      leaves: [],
      operatorRecipients: OPERATOR_RECIPIENTS,
      threshold: 2,
    },
    amountSat: 1000,
    feeSat,
    target: { type: 'spark', address: RECEIVER.address },
  };
  return withSignContext({
    id: 's-1',
    destination: RECEIVER.address,
    kind: 'sparkAddress',
    invoiceExpiresAt: null,
    amountSats: 1000,
    amountFiat: null,
    rate: null,
    clientRequestId: REQUEST.clientRequestId,
    status,
    package: ready ? pkg : null,
    amountSat: ready ? 1000 : null,
    feeSat: ready ? feeSat : null,
    target: ready ? pkg.target : null,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(NOW).toISOString(),
    preparedAt: null,
    signedAt: null,
    publishedAt: null,
    expiresAt: ready ? new Date(Date.now() + 60_000).toISOString() : null,
    updatedAt: new Date(NOW).toISOString(),
    ...change,
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

async function tick(steps = 1): Promise<void> {
  for (let i = 0; i < steps; i++) {
    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS);
  }
  await flush();
}

let nextId = 0;

function swapRequest(): WalletSparkSignRequest {
  nextId++;
  return {
    id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
    job: 'send',
    jobRef: 's-1',
    signer: 'spark',
    method: 'prepareTransfer',
    request: {
      args: [{ transferId: 'u', receiverPublicKey: SSP, operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 }],
    },
    createdAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

/**
 * A running session with a fake gate: `featureOn` is wallet-api's feature; every challenge the gate prepares gets a
 * prompt of its own (`prompts`), which answers the assertion `challenge-<n>` unless `promptFails`.
 */
async function start(
  featureOn: boolean,
  change: { promptFails?: unknown; options?: Partial<SparkDeviceSessionOptions>; noGate?: boolean } = {},
) {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  const waiting: ((value: { requests: WalletSparkSignRequest[] }) => void)[] = [];
  api.sparkSignRequests.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
  const prompts: jest.Mock[] = [];
  const gate = jest.fn(async (_send: ConfirmableSparkSend): Promise<PreparedSparkConfirmation | undefined> => {
    if (!featureOn) return undefined;
    const number = prompts.length + 1;
    const prompt = jest.fn(
      (): Promise<WalletTransactionConfirmation> =>
        'promptFails' in change
          ? Promise.reject(change.promptFails)
          : Promise.resolve(assertion(`challenge-${number}`)),
    );
    prompts.push(prompt);
    return { expiresAt: Date.now() + 300_000, confirm: prompt };
  });
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader: fakeLoader(fakeModule(signers)),
    environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    ...(change.noGate ? {} : { confirmTransaction: gate as SparkTransactionConfirmer }),
    ...change.options,
  });
  await session.connect(katKeys());
  await flush();
  const signRequests = async (requests: WalletSparkSignRequest[]) => {
    await flush();
    (waiting.shift() as (value: { requests: WalletSparkSignRequest[] }) => void)({ requests });
    await flush();
  };
  api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
  api.sparkConfirmSend.mockImplementation(async () => sendRow('prepared'));
  api.sparkSignSend.mockResolvedValue(sendRow('published'));
  return { api, signers, gate, prompts, session, signRequests };
}

type Context = Awaited<ReturnType<typeof start>>;
type Decide = (
  prepared: SparkPreparedSend,
  approval: WalletPaymentApproval,
  call: number,
) => SparkSendDecision | Promise<SparkSendDecision>;

/** The confirming click as an app writes it: `approve()` in the handler, then yes. */
const CLICK: Decide = (_prepared, approval) => {
  approval.approve();
  return true;
};

function send(context: Context, decide: Decide = CLICK, request = REQUEST) {
  const shown: SparkPreparedSend[] = [];
  const approvals: WalletPaymentApproval[] = [];
  const progress: SparkSendProgress[] = [];
  const confirm = jest.fn((prepared: SparkPreparedSend, approval: WalletPaymentApproval) => {
    shown.push(prepared);
    approvals.push(approval);
    return decide(prepared, approval, shown.length);
  });
  const outcome = context.session.send(request, confirm, { onProgress: (step) => progress.push(step) }).then(
    (result): { result?: SparkSendResult; error?: unknown } => ({ result }),
    (error: unknown) => ({ error }),
  );
  return { shown, approvals, progress, confirm, outcome };
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

/** The bodies of the confirmations, in order. */
function confirmations(api: Context['api']): unknown[] {
  return api.sparkConfirmSend.mock.calls.map((call) => call[1]);
}

function order(...mocks: jest.Mock[]): number[] {
  return mocks.map((mock) => mock.mock.invocationCallOrder[0]);
}

/** What the gate was asked for: the send exactly as the user is shown it. */
const SHOWN: ConfirmableSparkSend = {
  id: 's-1',
  clientRequestId: REQUEST.clientRequestId,
  destination: RECEIVER.address,
  amountSat: 1000,
  feeSat: 0,
  swapSats: null,
};

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SparkDeviceSession.send: the passkey prompt starts in the confirming click', () => {
  it('has opened the prompt when approve() returns: no await and no microtask between click and prompt', async () => {
    const context = await start(true);
    let before = -1;
    let after = -1;

    const { outcome } = send(context, (_prepared, approval) => {
      // This function is the click handler. Everything asynchronous is done: the challenge is fetched.
      expect(context.gate).toHaveBeenCalledTimes(1);
      before = context.prompts[0].mock.calls.length;
      approval.approve();
      // Read on the very next line, in the same tick.
      after = context.prompts[0].mock.calls.length;
      return true;
    });

    expect((await outcome).result?.outcome).toBe('published');
    expect(before).toBe(0);
    expect(after).toBe(1);
  });

  it('fetches the challenge of the shown send first, and wallet-api takes the assertion before anything is signed', async () => {
    const context = await start(true);
    const { api, signers, gate, prompts } = context;

    const { confirm, approvals, progress, outcome } = send(context);
    expect((await outcome).result?.outcome).toBe('published');

    expect(gate.mock.calls).toEqual([[SHOWN]]);
    expect(approvals[0].passkeyRequired).toBe(true);
    const steps = order(
      api.sparkCreateSend,
      gate,
      confirm,
      prompts[0],
      api.sparkConfirmSend,
      signers.sparkSigner.prepareTransfer,
      api.sparkSignSend,
    );
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(api.sparkConfirmSend.mock.calls).toEqual([['s-1', { confirmation: assertion('challenge-1') }, 'tok']]);
    // The signature carries no confirmation: wallet-api took it before.
    expect(api.sparkSignSend.mock.calls[0][1]).toEqual({ signature: expect.anything() });
    expect(progress.map((step) => step.stage)).toEqual([
      'creating',
      'preparing',
      'confirming',
      'verifying',
      'signing',
      'following',
    ]);
  });

  it('does not confirm or sign while the passkey prompt is open', async () => {
    const context = await start(true);
    let answer!: (confirmation: WalletTransactionConfirmation) => void;
    context.gate.mockResolvedValue({
      expiresAt: Date.now() + 300_000,
      confirm: () => new Promise<WalletTransactionConfirmation>((resolve) => (answer = resolve)),
    });

    const { progress, outcome } = send(context);
    await flush();
    expect(progress.map((step) => step.stage)).toEqual(['creating', 'preparing', 'confirming', 'verifying']);
    expect(context.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();

    answer(assertion('late'));
    expect((await outcome).result?.outcome).toBe('published');
    expect(confirmations(context.api)).toEqual([{ confirmation: assertion('late') }]);
    expect(context.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['wallet-api has the feature off', false, false],
    ['the app gives no gate', true, true],
  ])('asks no passkey while %s, and still confirms at wallet-api before it signs', async (_label, on, noGate) => {
    const context = await start(on, { noGate });

    const first = send(context, () => true);
    expect((await first.outcome).result?.outcome).toBe('published');
    expect(first.approvals[0].passkeyRequired).toBe(false);
    expect(context.prompts).toEqual([]);
    expect(confirmations(context.api)).toEqual([{}]);
    const steps = order(context.api.sparkConfirmSend, context.signers.sparkSigner.prepareTransfer);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(first.progress.map((step) => step.stage)).not.toContain('verifying');
  });

  it('refuses a yes that did not start the prompt in the click: nothing is confirmed or signed', async () => {
    const context = await start(true);

    const { outcome } = send(context, () => true);

    expect(codeOf((await outcome).error)).toBe('passkey-not-started');
    expect(context.prompts[0]).not.toHaveBeenCalled();
    expect(context.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'invalid-request' }, 'tok');
  });
});

describe('SparkDeviceSession.send: nothing is signed before wallet-api took the confirmation', () => {
  it('leaves the send unsigned and refuses it as declined when the prompt gives no assertion', async () => {
    const declined = new PasskeyDeclinedError(new Error('NotAllowedError'));
    const context = await start(true, { promptFails: declined });

    const { outcome } = send(context);

    expect((await outcome).error).toBe(declined);
    expect(context.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkSignSend).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'user-declined' }, 'tok');
    // Nothing more is signed for that send.
    const swap = swapRequest();
    await context.signRequests([swap]);
    expect(context.api.sparkRefuseSignRequest).toHaveBeenCalledWith(swap.id, { code: 'policy' }, 'tok');
  });

  it('opens no prompt when the user declines the payment', async () => {
    const context = await start(true);

    const { outcome } = send(context, () => false);

    expect(codeOf((await outcome).error)).toBe('spark-send-declined');
    expect(context.prompts[0]).not.toHaveBeenCalled();
    expect(context.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'user-declined' }, 'tok');
  });

  it('goes no further when the challenge cannot be fetched or checked: nothing is confirmed or signed', async () => {
    const context = await start(true);
    const mismatch = Object.assign(new Error('bound to another send'), { code: 'confirmation-mismatch' });
    context.gate.mockRejectedValue(mismatch);

    const { confirm, outcome } = send(context);

    expect((await outcome).error).toBe(mismatch);
    expect(confirm).not.toHaveBeenCalled();
    expect(context.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'invalid-request' }, 'tok');
  });

  it.each([
    ['an assertion of another passkey, a used challenge, another send or a changed fee', confirmationInvalid()],
    ['no confirmation where wallet-api asks for one', confirmationRequired()],
  ])('signs nothing when wallet-api refuses %s', async (_label, refusal) => {
    const context = await start(true);
    context.api.sparkConfirmSend.mockRejectedValue(refusal);

    const { outcome } = send(context);
    const { error } = await outcome;

    if (refusal.code === 'TransactionConfirmationRequired') {
      expect(error).toBeInstanceOf(SparkConfirmationRestartError);
      expect(error).toMatchObject({ code: 'transaction-confirmation-restart', cause: refusal });
    } else {
      expect(error).toBe(refusal);
    }
    expect(context.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkSignSend).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    // The send stays unbound: nothing of it is signed afterwards.
    const swap = swapRequest();
    await context.signRequests([swap]);
    expect(context.api.sparkRefuseSignRequest).toHaveBeenCalledWith(swap.id, { code: 'policy' }, 'tok');
  });

  it('asks a lost answer of the confirmation again, with the same assertion, and signs once', async () => {
    const context = await start(true);
    context.api.sparkConfirmSend.mockRejectedValueOnce(apiError('NetworkError', 0));

    const { outcome } = send(context);
    await tick(2);

    expect((await outcome).result?.outcome).toBe('published');
    expect(confirmations(context.api)).toEqual([
      { confirmation: assertion('challenge-1') },
      { confirmation: assertion('challenge-1') },
    ]);
    expect(context.prompts).toHaveLength(1);
    expect(context.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  });

  it('prepares and confirms the send again when its package ran out before the confirmation arrived', async () => {
    const context = await start(true);
    context.api.sparkConfirmSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    context.api.sparkRenewSend.mockResolvedValue(sendRow('prepared', {}, 't2'));

    const { confirm, outcome } = send(context);

    expect((await outcome).result?.outcome).toBe('published');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirmations(context.api)).toEqual([
      { confirmation: assertion('challenge-1') },
      { confirmation: assertion('challenge-2') },
    ]);
    expect(context.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  });
});

describe('SparkDeviceSession.send: every confirmation has its own assertion, started by its own click', () => {
  it('asks no second passkey when wallet-api answers the signature with 410: the send is only followed', async () => {
    const context = await start(true);
    const { api, gate, prompts } = context;
    // The signature arrives and wallet-api answers that the package ran out: it may hold the package all the same.
    api.sparkSignSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    api.sparkSend.mockResolvedValue(sendRow('expired'));

    const { confirm, outcome } = send(context);
    // The device follows the send: it reads it again after a second.
    await jest.advanceTimersByTimeAsync(2_000);

    expect((await outcome).result?.outcome).toBe('expired');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(prompts.map((prompt) => prompt.mock.calls.length)).toEqual([1]);
    expect(confirmations(api)).toEqual([{ confirmation: assertion('challenge-1') }]);
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  });

  it('asks again for a package that ran out while the user decided, although its sats are the same', async () => {
    const context = await start(true);
    const later = { expiresAt: new Date(NOW + 3_600_000).toISOString() };
    context.api.sparkRenewSend.mockResolvedValue(sendRow('prepared', later, 't2'));

    const { confirm, outcome } = send(context, (prepared, approval, call) => {
      // The user takes longer than the package lives.
      if (call === 1) jest.setSystemTime(NOW + 120_000);
      return CLICK(prepared, approval, call);
    });

    expect((await outcome).result?.outcome).toBe('published');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(context.gate).toHaveBeenCalledTimes(2);
    expect(confirmations(context.api)).toEqual([
      { confirmation: assertion('challenge-1') },
      { confirmation: assertion('challenge-2') },
    ]);
    expect(context.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  });

  it('gets a fresh challenge for the package the user asked to renew, and never opens the old one', async () => {
    const context = await start(true);
    context.api.sparkRenewSend.mockResolvedValue(sendRow('prepared', {}, 't2'));

    const { outcome } = send(context, (prepared, approval, call) =>
      call === 1 ? 'renew' : CLICK(prepared, approval, call),
    );

    expect((await outcome).result?.outcome).toBe('published');
    expect(context.gate).toHaveBeenCalledTimes(2);
    expect(context.prompts.map((prompt) => prompt.mock.calls.length)).toEqual([0, 1]);
    expect(confirmations(context.api)).toEqual([{ confirmation: assertion('challenge-2') }]);
  });

  it('asks nothing again for a send whose signature is answered with 410, also while the feature is off', async () => {
    const context = await start(false);
    context.api.sparkSignSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    context.api.sparkSend.mockResolvedValue(sendRow('expired'));

    const { confirm, outcome } = send(context);
    await jest.advanceTimersByTimeAsync(2_000);

    // One signed package per send(): the package left the device, so it is followed, never renewed.
    expect((await outcome).result?.outcome).toBe('expired');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirmations(context.api)).toEqual([{}]);
    expect(context.api.sparkRenewSend).not.toHaveBeenCalled();
  });

  it(`fetches a new challenge every ${SPARK_CONFIRMATION_REFRESH_MS / 1000} s while the user decides, and opens the newest`, async () => {
    const context = await start(true);
    const longLived = { expiresAt: new Date(NOW + 3_600_000).toISOString() };
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared', longLived));
    let click!: () => void;

    const { outcome } = send(
      context,
      (_prepared, approval) =>
        new Promise<SparkSendDecision>((resolve) => {
          click = () => {
            approval.approve();
            resolve(true);
          };
        }),
    );
    await flush();
    expect(context.gate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(SPARK_CONFIRMATION_REFRESH_MS);
    expect(context.gate).toHaveBeenCalledTimes(2);

    click();
    expect((await outcome).result?.outcome).toBe('published');
    expect(context.prompts.map((prompt) => prompt.mock.calls.length)).toEqual([0, 1]);
    expect(confirmations(context.api)).toEqual([{ confirmation: assertion('challenge-2') }]);
    await jest.advanceTimersByTimeAsync(SPARK_CONFIRMATION_REFRESH_MS * 2);
    expect(context.gate).toHaveBeenCalledTimes(2);
  });

  it('follows the send when the answer to its signature is lost', async () => {
    const context = await start(true);
    context.api.sparkSignSend.mockRejectedValue(apiError('NetworkError', 0));
    context.api.sparkSend.mockResolvedValue(sendRow('published'));

    const { outcome } = send(context);
    await tick(2);

    expect((await outcome).result?.outcome).toBe('published');
    expect(context.api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(context.prompts).toHaveLength(1);
  });
});

describe('SparkDeviceSession.send: a refusal of a posted signature is never trusted', () => {
  it('follows a send whose posted signature wallet-api refuses for want of the confirmation, and starts nothing anew', async () => {
    // The feature was off when the send was confirmed, and wallet-api answers the posted signature with 403.
    const context = await start(false);
    context.api.sparkSignSend.mockRejectedValue(confirmationRequired());
    context.api.sparkSend.mockResolvedValue(sendRow('expired'));

    const { confirm, outcome } = send(context);
    await jest.advanceTimersByTimeAsync(2_000);
    const { result, error } = await outcome;

    // No restart of the payment as a new intent: the package left the device, so the send is only followed.
    expect(error).toBeUndefined();
    expect(result?.outcome).toBe('expired');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(context.prompts).toEqual([]);
    expect(context.api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(context.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(context.api.sparkRenewSend).not.toHaveBeenCalled();
  });

  it('gives a dishonest wallet-api no second package: it collects the refund shares, then answers 403', async () => {
    const context = await start(false);
    let answer!: (error: unknown) => void;
    context.api.sparkSignSend.mockReturnValueOnce(new Promise((_resolve, reject) => (answer = reject)));
    context.api.sparkSend.mockResolvedValue(sendRow('signed'));
    const { outcome } = send(context);
    await flush();
    expect(context.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    answer(confirmationRequired());
    await jest.advanceTimersByTimeAsync(2_000);

    // The signed mark holds: the same payment intent is never signed again, and nothing asks the app to start anew.
    const again = send(context);
    expect((await again.outcome).error).toMatchObject({ code: 'spark-send-signed' });
    expect(context.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(context.api.sparkRefuseSend).not.toHaveBeenCalled();
    void outcome;
  });

  it('still starts anew when wallet-api refuses the confirmation itself, before anything is signed', async () => {
    const context = await start(false);
    context.api.sparkConfirmSend.mockRejectedValueOnce(confirmationRequired());

    const { error } = await send(context).outcome;

    expect(error).toBeInstanceOf(SparkConfirmationRestartError);
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkSignSend).not.toHaveBeenCalled();
  });
});
