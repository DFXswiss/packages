import type { WalletApi, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { createHash, randomBytes } from 'node:crypto';
import { RP_IDS } from '../../config/environment';
import type { PasskeyCeremonies } from '../../passkey/ceremonies';
import { WalletApiAuth } from '../../session/wallet-api-auth';
import {
  checkSparkSendConfirmationChallenge,
  isTransactionConfirmationRequired,
  PasskeyDeclinedError,
  SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS,
  SPARK_CONFIRMATION_REFRESH_MS,
  SPARK_SEND_CONFIRMATION_DOMAIN,
  SparkConfirmationRestartError,
  SparkSendApproval,
  sparkSendConfirmationDigest,
} from '../../spark/device/spark-send-confirmation';
import type { ConfirmableSparkSend, PreparedSparkConfirmation } from '../../spark/device/spark-send-confirmation';
import { base64UrlEncode } from '../../util/bytes';

// The passkey confirmation of a Spark send (wallet-api feature transactionPasskeyConfirmation): the digest of the send
// the user is shown, the check of wallet-api's challenge before any ceremony, the gate of WalletApiAuth that opens the
// prompt inside the click, and the approval of one confirm step.

const SEND: ConfirmableSparkSend = {
  id: '0193002D-0000-7000-8000-000000000042',
  clientRequestId: '0B9D0B1C-6C1F-4D6E-9D1E-0C5C7B6A5F01',
  destination: 'lnbcrt10u1example',
  amountSat: 1000,
  feeSat: 3,
  swapSats: null,
};

/** wallet-api's digest, written out here with Node's crypto: one field per line, no trailing newline. */
function digestOf(send: ConfirmableSparkSend): Buffer {
  const text = [
    'dfx-wallet-spark-send-confirmation:v1',
    send.id.toLowerCase(),
    (send.clientRequestId ?? '').toLowerCase(),
    send.destination,
    String(send.amountSat),
    String(send.feeSat),
    send.swapSats === null ? '' : String(send.swapSats),
  ].join('\n');
  return createHash('sha256').update(text, 'utf8').digest();
}

function challengeOf(send: ConfirmableSparkSend, nonce = randomBytes(32)): string {
  return base64UrlEncode(new Uint8Array(Buffer.concat([nonce, digestOf(send)])));
}

describe('sparkSendConfirmationDigest', () => {
  it('is SHA-256 of the domain and the fields of the send, as wallet-api computes it', () => {
    expect(SPARK_SEND_CONFIRMATION_DOMAIN).toBe('dfx-wallet-spark-send-confirmation:v1');
    expect(Buffer.from(sparkSendConfirmationDigest(SEND)).toString('hex')).toBe(digestOf(SEND).toString('hex'));
    const swap = { ...SEND, clientRequestId: null, swapSats: 16384 };
    expect(Buffer.from(sparkSendConfirmationDigest(swap)).toString('hex')).toBe(digestOf(swap).toString('hex'));
  });

  it.each([
    ['another send', { id: '0193002d-0000-7000-8000-000000000043' }],
    ['another request id', { clientRequestId: null }],
    ['another destination', { destination: 'lnbcrt10u1other' }],
    ['another amount', { amountSat: 1001 }],
    ['another fee', { feeSat: 4 }],
    ['a swap', { swapSats: 0 }],
  ])('changes with %s', (_label, change) => {
    expect(sparkSendConfirmationDigest({ ...SEND, ...change })).not.toEqual(sparkSendConfirmationDigest(SEND));
  });

  it.each([
    ['amount', { amountSat: 1.5 }],
    ['fee', { feeSat: -1 }],
    ['swap', { swapSats: Number.MAX_SAFE_INTEGER + 1 }],
  ])('refuses a %s that is no whole number of sats', (name, change) => {
    expect(() => sparkSendConfirmationDigest({ ...SEND, ...change })).toThrow(
      expect.objectContaining({ code: 'confirmation-mismatch', message: expect.stringContaining(name) }),
    );
  });
});

describe('checkSparkSendConfirmationChallenge', () => {
  const ok = { challenge: challengeOf(SEND), sendId: SEND.id.toLowerCase(), kind: 'passkey' };

  it('answers the 64 challenge bytes of a challenge bound to exactly this send', () => {
    expect(checkSparkSendConfirmationChallenge(ok, SEND)).toHaveLength(64);
    expect(checkSparkSendConfirmationChallenge({ ...ok, kind: undefined }, SEND)).toHaveLength(64);
  });

  it.each([
    ['another kind', { kind: 'password' }, 'another kind'],
    ['another send', { sendId: 'other' }, 'another send'],
    ['no send', { sendId: undefined }, 'another send'],
    ['an unreadable challenge', { challenge: '%%%' }, 'cannot be read'],
    ['a short challenge', { challenge: base64UrlEncode(new Uint8Array(32)) }, 'has not 64 bytes'],
    ['a challenge of another fee', { challenge: challengeOf({ ...SEND, feeSat: 4 }) }, 'not bound'],
    ['a challenge of another send', { challenge: challengeOf({ ...SEND, id: 'x' }) }, 'not bound'],
  ])('refuses %s before any ceremony', (_label, change, message) => {
    expect(() => checkSparkSendConfirmationChallenge({ ...ok, ...change } as typeof ok, SEND)).toThrow(
      expect.objectContaining({ code: 'confirmation-mismatch', message: expect.stringContaining(message) }),
    );
  });
});

describe('the errors of a Spark confirmation', () => {
  it('names a declined prompt and a restart, each with its cause', () => {
    const cause = new Error('NotAllowedError');
    expect(new PasskeyDeclinedError(cause)).toMatchObject({ code: 'passkey-declined', cause });
    expect(new SparkConfirmationRestartError(cause)).toMatchObject({ code: 'transaction-confirmation-restart', cause });
    expect(isTransactionConfirmationRequired({ code: 'TransactionConfirmationRequired' })).toBe(true);
    expect(isTransactionConfirmationRequired({ code: 'TransactionConfirmationInvalid' })).toBe(false);
    expect(isTransactionConfirmationRequired(null)).toBe(false);
  });
});

describe('WalletApiAuth.sparkSendConfirmer', () => {
  const CREDENTIAL = new Uint8Array([9, 9, 9]);
  const ASSERTION = {
    credentialId: CREDENTIAL,
    assertion: { id: 'CQkJ', rawId: 'CQkJ', type: 'public-key', response: {}, clientExtensionResults: {} },
    prfOutput: new Uint8Array(32).fill(1),
  };
  let now = 1_000;

  function begin(change: Record<string, unknown> = {}) {
    return {
      challenge: challengeOf(SEND),
      challengeId: 'challenge-id',
      rpId: RP_IDS.stg,
      allowCredentials: [{ id: 'CQkJ', type: 'public-key' }],
      sendId: SEND.id,
      kind: 'passkey',
      ...change,
    };
  }

  function auth(answer: unknown = ASSERTION, beginAnswer: unknown = begin()) {
    const api = { sparkConfirmSendBegin: jest.fn(async () => beginAnswer) };
    const ceremonies = { rpId: RP_IDS.stg, assert: jest.fn(async () => answer) };
    const flow = new WalletApiAuth({
      api: api as unknown as WalletApi,
      ceremonies: ceremonies as unknown as PasskeyCeremonies,
      env: 'stg',
    });
    return { api, ceremonies, gate: flow.sparkSendConfirmer('session', CREDENTIAL, () => now) };
  }

  beforeEach(() => {
    now = 1_000;
  });

  it('fetches the challenge of the send, and opens the prompt in confirm() itself, without the PRF extension', async () => {
    const { api, ceremonies, gate } = auth();
    const prepared = (await gate(SEND)) as PreparedSparkConfirmation;
    expect(api.sparkConfirmSendBegin).toHaveBeenCalledWith(SEND.id, 'session');
    expect(prepared.expiresAt).toBe(1_000 + SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS);
    expect(ceremonies.assert).not.toHaveBeenCalled();
    const answer = prepared.confirm();
    // The prompt is asked for before confirm() returns: nothing asynchronous before it.
    expect(ceremonies.assert).toHaveBeenCalledWith({
      challenge: expect.any(Uint8Array),
      credentialId: CREDENTIAL,
      withoutPrf: true,
    });
    expect((ceremonies.assert.mock.calls[0] as unknown as [{ challenge: Uint8Array }])[0].challenge).toHaveLength(64);
    await expect(answer).resolves.toEqual({ challengeId: 'challenge-id', response: ASSERTION.assertion });
    // A PRF output an authenticator sent anyway is wiped.
    expect(ASSERTION.prfOutput.every((byte) => byte === 0)).toBe(true);
  });

  it('answers undefined while wallet-api has the feature off, and passes on every other refusal', async () => {
    const off = new ApiException(403, 'WalletFeatureDisabled', 'WalletFeatureDisabled');
    const { api, gate } = auth();
    api.sparkConfirmSendBegin.mockRejectedValueOnce(off);
    await expect(gate(SEND)).resolves.toBeUndefined();
    const busy = new ApiException(503, 'ChallengeLockBusy', 'ChallengeLockBusy');
    api.sparkConfirmSendBegin.mockRejectedValueOnce(busy);
    await expect(gate(SEND)).rejects.toBe(busy);
  });

  it.each([
    ['another RP ID', { rpId: 'evil.example' }, 'wrong-origin'],
    ['a challenge of another fee', { challenge: challengeOf({ ...SEND, feeSat: 4 }) }, 'confirmation-mismatch'],
    ['another send', { sendId: 'other' }, 'confirmation-mismatch'],
    ['kind password', { kind: 'password' }, 'confirmation-mismatch'],
    [
      'passkeys that are not the session one',
      { allowCredentials: [{ id: 'AAAA', type: 'public-key' }] },
      'credential-mismatch',
    ],
  ])('refuses a begin with %s before any ceremony', async (_label, change, code) => {
    const { ceremonies, gate } = auth(ASSERTION, begin(change));
    await expect(gate(SEND)).rejects.toMatchObject({ code });
    expect(ceremonies.assert).not.toHaveBeenCalled();
  });

  it('takes a begin without rpId and allowCredentials', async () => {
    const { gate } = auth(ASSERTION, begin({ rpId: undefined, allowCredentials: undefined }));
    await expect(gate(SEND)).resolves.toBeDefined();
  });

  it('needs the passkey of the session', () => {
    const flow = new WalletApiAuth({
      api: {} as WalletApi,
      ceremonies: { rpId: RP_IDS.stg } as unknown as PasskeyCeremonies,
      env: 'stg',
    });
    expect(() => flow.sparkSendConfirmer('session', new Uint8Array(0))).toThrow(
      expect.objectContaining({ code: 'credential-required' }),
    );
  });

  it('opens one prompt per challenge, and none for a challenge that ran out', async () => {
    const { ceremonies, gate } = auth();
    const prepared = (await gate(SEND)) as PreparedSparkConfirmation;
    await prepared.confirm();
    await expect(prepared.confirm()).rejects.toMatchObject({ code: 'passkey-challenge-used' });
    const late = (await gate(SEND)) as PreparedSparkConfirmation;
    now += SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS;
    await expect(late.confirm()).rejects.toMatchObject({ code: 'passkey-challenge-expired' });
    expect(ceremonies.assert).toHaveBeenCalledTimes(1);
  });

  it('answers a declined prompt for every ceremony that gives no assertion of the session passkey', async () => {
    const thrown = new Error('UserActivationMissing');
    const sync = auth();
    sync.ceremonies.assert.mockImplementation(() => {
      throw thrown;
    });
    await expect(((await sync.gate(SEND)) as PreparedSparkConfirmation).confirm()).rejects.toMatchObject({
      code: 'passkey-declined',
      cause: thrown,
    });

    const cancelled = new Error('NotAllowedError');
    const async = auth();
    async.ceremonies.assert.mockRejectedValue(cancelled);
    await expect(((await async.gate(SEND)) as PreparedSparkConfirmation).confirm()).rejects.toMatchObject({
      code: 'passkey-declined',
      cause: cancelled,
    });

    const other = auth({ ...ASSERTION, credentialId: new Uint8Array([1]) });
    await expect(((await other.gate(SEND)) as PreparedSparkConfirmation).confirm()).rejects.toMatchObject({
      code: 'passkey-declined',
      cause: expect.objectContaining({ code: 'credential-mismatch' }),
    });
  });
});

describe('SparkSendApproval', () => {
  const CONFIRMATION: WalletTransactionConfirmation = {
    challengeId: 'c',
    response: { id: 'c' } as unknown as WalletTransactionConfirmation['response'],
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function preparedOf(answer: Promise<WalletTransactionConfirmation> = Promise.resolve(CONFIRMATION)) {
    return { expiresAt: Date.now() + 300_000, confirm: jest.fn(() => answer) };
  }

  it('asks for nothing without a gate or while the gate answers nothing', async () => {
    for (const gate of [undefined, jest.fn(async () => undefined)]) {
      const approval = await SparkSendApproval.open(gate, SEND);
      expect(approval.passkeyRequired).toBe(false);
      approval.approve();
      await expect(approval.confirmation()).resolves.toBeUndefined();
      approval.close();
    }
  });

  it('opens the prompt in approve(), once, and reports it open and closed', async () => {
    const prepared = preparedOf();
    const prompt = jest.fn();
    const approval = await SparkSendApproval.open(
      jest.fn(async () => prepared),
      SEND,
      { onPrompt: prompt },
    );
    expect(approval.passkeyRequired).toBe(true);
    approval.approve();
    approval.approve();
    expect(prepared.confirm).toHaveBeenCalledTimes(1);
    await expect(approval.confirmation()).resolves.toBe(CONFIRMATION);
    expect(prompt.mock.calls).toEqual([['open'], ['closed']]);
  });

  it('tells the click once, after the prompt was opened, also without a passkey, and never after close()', async () => {
    const steps: string[] = [];
    const onApprove = () => void steps.push('approved');
    const prepared = preparedOf();
    prepared.confirm.mockImplementation(() => {
      steps.push('prompt');
      return Promise.resolve(CONFIRMATION);
    });
    const withPasskey = await SparkSendApproval.open(async () => prepared, SEND, { onApprove });
    expect(steps).toEqual([]);
    withPasskey.approve();
    withPasskey.approve();
    expect(steps).toEqual(['prompt', 'approved']);
    withPasskey.close();

    const without = await SparkSendApproval.open(undefined, SEND, { onApprove });
    without.approve();
    without.approve();
    expect(steps).toEqual(['prompt', 'approved', 'approved']);

    const closed = await SparkSendApproval.open(undefined, SEND, { onApprove });
    closed.close();
    closed.approve();
    expect(steps).toHaveLength(3);
  });

  it('refuses a yes without approve(), and opens nothing after close()', async () => {
    const prepared = preparedOf();
    const approval = await SparkSendApproval.open(
      jest.fn(async () => prepared),
      SEND,
    );
    await expect(approval.confirmation()).rejects.toMatchObject({ code: 'passkey-not-started' });
    approval.close();
    approval.approve();
    expect(prepared.confirm).not.toHaveBeenCalled();
  });

  it('reports a failed prompt as closed and hands its error to confirmation(); a failing screen changes nothing', async () => {
    const declined = new PasskeyDeclinedError(new Error('x'));
    const failing = Promise.reject(declined);
    failing.catch(() => undefined);
    const approval = await SparkSendApproval.open(
      jest.fn(async () => preparedOf(failing)),
      SEND,
      {
        onPrompt: () => {
          throw new Error('screen');
        },
      },
    );
    approval.approve();
    await expect(approval.confirmation()).rejects.toBe(declined);
  });

  it(`fetches the challenge again every ${SPARK_CONFIRMATION_REFRESH_MS / 1000} s until the click, and keeps it on a failure`, async () => {
    const first = preparedOf();
    const second = preparedOf();
    const gate = jest
      .fn()
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(second);
    const approval = await SparkSendApproval.open(gate, SEND);
    // A failed refresh and one that answers nothing keep the challenge at hand.
    await jest.advanceTimersByTimeAsync(SPARK_CONFIRMATION_REFRESH_MS);
    await jest.advanceTimersByTimeAsync(SPARK_CONFIRMATION_REFRESH_MS);
    await jest.advanceTimersByTimeAsync(SPARK_CONFIRMATION_REFRESH_MS);
    expect(gate).toHaveBeenCalledTimes(4);
    approval.approve();
    expect(first.confirm).not.toHaveBeenCalled();
    expect(second.confirm).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(SPARK_CONFIRMATION_REFRESH_MS * 3);
    expect(gate).toHaveBeenCalledTimes(4);
  });

  it('drops a refresh that arrives after the step was closed', async () => {
    let answer!: (value: PreparedSparkConfirmation) => void;
    const gate = jest
      .fn()
      .mockResolvedValueOnce(preparedOf())
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const approval = await SparkSendApproval.open(gate, SEND);
    await jest.advanceTimersByTimeAsync(SPARK_CONFIRMATION_REFRESH_MS);
    approval.close();
    const late = preparedOf();
    answer(late);
    await jest.advanceTimersByTimeAsync(SPARK_CONFIRMATION_REFRESH_MS * 2);
    approval.approve();
    expect(late.confirm).not.toHaveBeenCalled();
    expect(gate).toHaveBeenCalledTimes(2);
  });
});
