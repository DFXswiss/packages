/**
 * Waiting for the next status of a send (README "Waiting for the next status"): the long poll of `GET send/:id` at a
 * wallet-api that has it and at one that ignores it, for the wait alone and through the session's `send` and
 * `followSend`.
 */
import type { WalletSparkSend, WalletSparkSendQuery } from '@dfx.swiss/core';
import {
  SPARK_REQUEST_POLL_MS,
  SPARK_SEND_FOLLOW_TIMEOUT_MS,
  SPARK_SEND_PREPARE_TIMEOUT_MS,
  SPARK_SEND_READ_TIMEOUT_MS,
  SPARK_SEND_WAIT_SECONDS,
} from '../../index';
import { KeyRing } from '../../derivation/keyring';
import { mnemonicFromPrfV1, PRF_OUTPUT_BYTES } from '../../derivation/v1';
import { SparkSendWait } from '../../spark/device/spark-send-wait';
import type { SparkSendWaitOptions } from '../../spark/device/spark-send-wait';
import { bytesToHex } from '../../util/bytes';
import { apiError, fakeLoader, fakeModule, fakeSigners, katKeys, transferLeaf } from './fake-signers';
import {
  CLAIM,
  flush,
  NOW,
  preparedSend,
  SEND_1,
  sendJob,
  signRequest,
  startSession,
  SWAP_CONFIRMED_AT,
  swapSend,
  useFakeClock,
} from './session-harness';

useFakeClock();

const lost = () => apiError('Network error', 0);
const at = () => Date.now() - NOW;
const advance = async (ms: number) => {
  await jest.advanceTimersByTimeAsync(ms);
  await flush();
};
const row = (status: string, change: Partial<WalletSparkSend> = {}): WalletSparkSend => ({
  ...preparedSend(SEND_1, [transferLeaf('leaf-p')]),
  ...(status === 'prepared' ? {} : { package: null, signContext: null }),
  status,
  ...change,
});

/** A page whose visibility and connection the test changes; every change is announced as a browser does. */
function page() {
  const state = { visible: true, online: true };
  const listeners = new Set<() => void>();
  return {
    listeners,
    visible: () => state.visible,
    online: () => state.online,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(change: Partial<typeof state>) {
      Object.assign(state, change);
      [...listeners].forEach((listener) => listener());
    },
  };
}

type Read = { at: number; query: WalletSparkSendQuery; signal: AbortSignal };

/**
 * `GET send/:id` of one send. `new`: the long poll as DFXswiss/wallet-api answers it (it looks at the row every 250 ms
 * and ends for another status or another version of the row); `old`: the query is ignored and every read answers at once.
 */
function server(kind: 'new' | 'old', first: WalletSparkSend) {
  const reads: Read[] = [];
  const state = { row: first };
  const read = (query: WalletSparkSendQuery, signal: AbortSignal): Promise<WalletSparkSend> => {
    reads.push({ at: at(), query, signal });
    const version = state.row.updatedAt;
    const until = Date.now() + (query.waitSeconds ?? 0) * 1000;
    const over = () =>
      kind === 'old' ||
      state.row.status !== query.knownStatus ||
      state.row.updatedAt !== version ||
      Date.now() >= until;
    if (over()) return Promise.resolve(state.row);
    return new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        if (!over()) return;
        clearInterval(timer);
        resolve(state.row);
      }, 250);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        reject(lost());
      });
    });
  };
  return { reads, state, read, times: () => reads.map((one) => one.at) };
}

/** Waits like the loops of the session: until the status is not the first one, the time is over, or it is stopped. */
function waitFor(first: WalletSparkSend, options: Partial<SparkSendWaitOptions> & Pick<SparkSendWaitOptions, 'read'>) {
  const env = page();
  const deadline = NOW + 60_000;
  const wait = new SparkSendWait({ deadline, now: Date.now, environment: env, retryLost: () => true, ...options });
  const state: { row: WalletSparkSend; endedAt?: number; error?: unknown } = { row: first };
  void (async () => {
    while (state.row.status === first.status && Date.now() < (options.deadline ?? deadline) && !wait.stopped) {
      const next = await wait.next(state.row);
      if (next) state.row = next.answer;
    }
  })()
    .catch((error: unknown) => (state.error = error))
    .finally(() => (state.endedAt = at()));
  return { env, wait, state };
}

describe('SparkSendWait at a wallet-api with the long poll', () => {
  it('reads at once, waits with the known status and answers as soon as the status changes', async () => {
    const api = server('new', row('requested'));
    const { state } = waitFor(row('requested'), api);
    await flush();
    expect(api.reads.map(({ at: time, query }) => ({ time, query }))).toEqual([
      { time: 0, query: { waitSeconds: SPARK_SEND_WAIT_SECONDS, knownStatus: 'requested' } },
    ]);
    await advance(4_000);
    api.state.row = row('prepared');
    await advance(250);
    expect(state).toMatchObject({ row: { status: 'prepared' }, endedAt: 4_250 });
    expect(api.reads).toHaveLength(1);
  });

  it('waits again at once when a wait ends without a change', async () => {
    const api = server('new', row('requested'));
    waitFor(row('requested'), api);
    await advance(45_000);
    expect(api.times()).toEqual([0, 20_000, 40_000]);
  });

  it('follows a change under the same status at once, so it misses none that comes right after it', async () => {
    const api = server('new', row('prepared'));
    waitFor(row('prepared'), api);
    await advance(1_000);
    api.state.row = row('prepared', { updatedAt: 'swap started' });
    await advance(250);
    expect(api.times()).toEqual([0, 1_250]);
    // A second early answer in a row is not followed at once.
    api.state.row = row('prepared', { updatedAt: 'package stored' });
    await advance(250);
    expect(api.times()).toEqual([0, 1_250]);
    await advance(SPARK_REQUEST_POLL_MS);
    expect(api.times()).toEqual([0, 1_250, 2_500]);
  });

  it('gets the package of a leaf swap within a second when it was stored before the read started', async () => {
    const api = server('new', row('prepared', { updatedAt: 'package stored' }));
    const { state } = waitFor(running(), api);
    await advance(1_000);
    expect(state.row.updatedAt).toBe('package stored');
    expect(api.reads[0].query).toEqual({ waitSeconds: 1, knownStatus: 'prepared' });
  });

  it('never waits past the deadline', async () => {
    const api = server('new', row('requested'));
    const { state } = waitFor(row('requested'), { ...api, deadline: NOW + 25_500 });
    await advance(30_000);
    expect(state.endedAt).toBe(25_500);
    for (const one of api.reads) expect(one.at + (one.query.waitSeconds as number) * 1000).toBeLessThan(25_500);
    expect(api.reads.slice(0, 2).map(({ query }) => query.waitSeconds)).toEqual([20, 4]);
  });

  it('starts no read when the deadline passed since the caller checked it', async () => {
    const read = jest.fn(async () => row('prepared'));
    const wait = new SparkSendWait({
      read,
      deadline: NOW,
      now: Date.now,
      environment: page(),
      retryLost: () => true,
    });
    await expect(wait.next(row('requested'))).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('drops an answer that comes after the deadline when the timer of the page is late', async () => {
    let answer: (send: WalletSparkSend) => void = () => undefined;
    const read = () => new Promise<WalletSparkSend>((resolve) => (answer = resolve));
    const { state } = waitFor(row('requested'), { read, deadline: NOW + 5_000 });
    await flush();
    // Moves the clock without running the timer that is due.
    jest.setSystemTime(NOW + 5_000);
    answer(row('prepared'));
    await flush();
    expect(state).toMatchObject({ endedAt: 5_000, row: { status: 'requested' } });
  });
});

describe('SparkSendWait at a wallet-api without the long poll', () => {
  it('reads once per second, never in a tight loop', async () => {
    const api = server('old', row('requested'));
    const { state } = waitFor(row('requested'), api);
    await advance(4_500);
    expect(api.times()).toEqual([0, 1_000, 2_000, 3_000, 4_000]);
    api.state.row = row('prepared');
    await advance(500);
    expect(state).toMatchObject({ row: { status: 'prepared' }, endedAt: 5_000 });
  });

  it('does not spin when every answer shows another change', async () => {
    const api = server('old', row('requested'));
    let version = 0;
    const read = (query: WalletSparkSendQuery, signal: AbortSignal) => {
      api.state.row = row('requested', { updatedAt: String(version++) });
      return api.read(query, signal);
    };
    waitFor(row('requested'), { read });
    await advance(2_500);
    expect(api.times()).toEqual([0, 0, 1_000, 1_000, 2_000, 2_000]);
  });
});

describe('SparkSendWait: lost answers', () => {
  it('asks a lost answer again after a pause', async () => {
    const api = server('new', row('requested'));
    const read = jest.fn(api.read).mockRejectedValueOnce(lost()).mockRejectedValueOnce(lost());
    waitFor(row('requested'), { read });
    await advance(3_500);
    expect(read).toHaveBeenCalledTimes(3);
    expect(api.times()).toEqual([2_000]);
  });

  it('throws a lost answer that is not to be asked again, and every other error', async () => {
    const error = lost();
    const once = waitFor(row('requested'), { read: async () => Promise.reject(error), retryLost: () => false });
    await flush();
    expect(once.state.error).toBe(error);

    const refused = apiError('SessionInvalid', 401);
    const other = waitFor(row('requested'), { read: async () => Promise.reject(refused) });
    await flush();
    expect(other.state.error).toBe(refused);
  });

  it('counts a read without an answer as lost, later than the longest wait', async () => {
    expect(SPARK_SEND_READ_TIMEOUT_MS).toBeGreaterThan(SPARK_SEND_WAIT_SECONDS * 1000);
    const read = jest.fn((_query: WalletSparkSendQuery, _signal: AbortSignal) => new Promise<never>(() => undefined));
    const { state } = waitFor(row('requested'), { read, retryLost: () => false });
    await advance(SPARK_SEND_READ_TIMEOUT_MS - 1);
    expect(state.error).toBeUndefined();
    expect(read.mock.calls[0][1].aborted).toBe(false);
    await advance(1);
    expect(state.error).toMatchObject({ name: 'ApiException', statusCode: 0 });
    expect(read.mock.calls[0][1].aborted).toBe(true);
  });

  it('counts an answer after the time limit as lost when the timer of the page is late', async () => {
    let answer: (send: WalletSparkSend) => void = () => undefined;
    const read = () => new Promise<WalletSparkSend>((resolve) => (answer = resolve));
    const { state } = waitFor(row('requested'), { read, retryLost: () => false });
    await flush();
    jest.setSystemTime(NOW + SPARK_SEND_READ_TIMEOUT_MS);
    answer(row('prepared'));
    await flush();
    expect(state).toMatchObject({ error: { statusCode: 0 }, row: { status: 'requested' } });
  });

  it('follows a change at once again after the pause of a lost answer', async () => {
    const times: number[] = [];
    const answers = [
      async () => row('requested', { updatedAt: '1' }),
      async () => Promise.reject(lost()),
      async () => row('requested', { updatedAt: '2' }),
    ];
    const read = () => {
      times.push(at());
      return answers.shift()?.() ?? new Promise<never>(() => undefined);
    };
    waitFor(row('requested'), { read });
    await advance(1_000);
    expect(times).toEqual([0, 0, 1_000, 1_000]);
  });

  it('ends a read without an answer at the deadline', async () => {
    const read = jest.fn((_query: WalletSparkSendQuery, _signal: AbortSignal) => new Promise<never>(() => undefined));
    const { state } = waitFor(row('requested'), { read, deadline: NOW + 5_000, retryLost: () => false });
    await advance(5_000);
    expect(state).toMatchObject({ endedAt: 5_000, row: { status: 'requested' } });
    expect(state.error).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('SparkSendWait: the page and the session', () => {
  it('ends a waiting read when the page goes offline and reads nothing until it is online again', async () => {
    const api = server('new', row('requested'));
    const { env, state } = waitFor(row('requested'), { ...api, retryLost: () => false });
    await advance(3_000);
    env.set({ online: false });
    await advance(5_000);
    expect(api.reads).toHaveLength(1);
    expect(api.reads[0].signal.aborted).toBe(true);
    env.set({ online: true });
    await advance(1_000);
    expect(api.reads).toHaveLength(2);
    expect(state.error).toBeUndefined();
    expect(env.listeners.size).toBe(1);
  });

  it('leaves the read of a hidden page running, and reads anew when the page is shown again', async () => {
    const api = server('new', row('requested'));
    const { env, state } = waitFor(row('requested'), api);
    await advance(3_000);
    env.set({ visible: true });
    env.set({ visible: false });
    await advance(3_000);
    expect(api.reads).toHaveLength(1);
    expect(api.reads[0].signal.aborted).toBe(false);
    env.set({ visible: true });
    await flush();
    expect(api.times()).toEqual([0, 6_000]);
    expect(api.reads[0].signal.aborted).toBe(true);
    // An answer that still comes to a hidden page counts.
    env.set({ visible: false });
    api.state.row = row('prepared');
    await advance(250);
    expect(state.row.status).toBe('prepared');
  });

  it('asks an answer again that was lost while the page was hidden, also where a lost answer ends the call', async () => {
    const api = server('new', row('requested'));
    let fail: (error: unknown) => void = () => undefined;
    const read = jest
      .fn(api.read)
      .mockImplementationOnce(() => new Promise<never>((_resolve, reject) => (fail = reject)));
    const { env, state } = waitFor(row('requested'), { read, retryLost: () => false });
    await flush();
    env.set({ visible: false });
    fail(lost());
    await advance(1_000);
    expect(state.error).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a waiting read', 'new' as const],
    ['a pause', 'old' as const],
  ])('ends %s at once when it is stopped, and leaves nothing behind', async (_label, kind) => {
    const api = server(kind, row('requested'));
    const stops = new Set<() => void>();
    const onStop = (stop: () => void) => {
      stops.add(stop);
      return () => stops.delete(stop);
    };
    const { env, state } = waitFor(row('requested'), { ...api, onStop });
    await advance(500);
    [...stops].forEach((stop) => stop());
    await flush();
    expect(state.endedAt).toBe(500);
    expect(api.reads).toHaveLength(1);
    expect(api.reads[0].signal.aborted).toBe(true);
    expect([stops.size, env.listeners.size, jest.getTimerCount()]).toEqual([0, 0, 0]);
  });
});

/** A running session with one send whose reads `api` answers; `first` is wallet-api's answer to `POST send`. */
async function session(
  api: ReturnType<typeof server>,
  first: WalletSparkSend,
  decide?: () => boolean,
  keys: KeyRing = katKeys(),
) {
  const env = page();
  const signers = fakeSigners(bytesToHex(keys.sparkIdentity().publicKey));
  const loader = fakeLoader(fakeModule(signers));
  const harness = { ...(await startSession({ keys, session: { environment: env, loader } })), signers };
  harness.api.sparkSend.mockImplementation((_id: string, _token: string, query = {}, signal?: AbortSignal) =>
    api.read(query, signal as AbortSignal),
  );
  harness.api.sparkConfirmSend.mockImplementation(async () => api.state.row);
  harness.api.sparkSignSend.mockImplementation(async () => (api.state.row = row('signed')));
  return { harness, env, ...(await harness.openSend([first], decide)) };
}

const running = (change: Partial<WalletSparkSend> = {}) => swapSend(SEND_1, 1000, change, SWAP_CONFIRMED_AT);

describe('SparkDeviceSession: waiting for the next status', () => {
  // CONTRIBUTING.md, "Password wallets are equal to PRF wallets", point 5: run with a PRF ring and a password ring.
  const PRF_MNEMONIC = mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7));
  const prfKeys = () => KeyRing.fromMnemonic(PRF_MNEMONIC, { bitcoinNetwork: 'mainnet' });
  it.each([
    ['a PRF session', 'new' as const, prfKeys],
    ['a PRF session', 'old' as const, prfKeys],
    ['a password session', 'new' as const, katKeys],
    ['a password session', 'old' as const, katKeys],
  ])('prepares, signs and follows with %s at a wallet-api with the %s route', async (_session, kind, ring) => {
    const api = server(kind, row('requested'));
    const { harness, confirm, ended } = await session(api, row('requested'), () => true, ring());
    await advance(1_500);
    expect(confirm).not.toHaveBeenCalled();
    api.state.row = row('prepared');
    await advance(500);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    await advance(1_500);
    api.state.row = row('published');
    await advance(1_000);
    expect(ended.result).toMatchObject({ outcome: 'published' });
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    // The new route takes one read per status, the old one a read per second.
    expect(api.reads.map(({ query }) => query.knownStatus)).toEqual(
      kind === 'new' ? ['requested', 'signed'] : ['requested', 'requested', 'requested', 'signed', 'signed', 'signed'],
    );
    await harness.session.disconnect();
  });

  it('gets the package that follows a leaf swap, although its status stays prepared', async () => {
    const api = server('new', running());
    const { harness } = await session(api, swapSend(SEND_1, 1000), () => true);
    await advance(2_000);
    api.state.row = running({ updatedAt: 'swap started' });
    await advance(3_000);
    api.state.row = row('prepared', { updatedAt: 'package stored' });
    await advance(250);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(api.reads.slice(0, 2).map(({ query }) => query)).toEqual([
      { waitSeconds: 1, knownStatus: 'prepared' },
      { waitSeconds: 1, knownStatus: 'prepared' },
    ]);
    await harness.session.disconnect();
  });

  it('refuses a waited answer that names another send', async () => {
    const api = server('new', row('requested'));
    const { harness, confirm, ended } = await session(api, row('requested'));
    api.state.row = row('prepared', { id: 's-2' });
    await advance(250);
    expect(ended.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'send' });
    expect(confirm).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('answers sign requests while a read waits', async () => {
    const api = server('new', row('requested'));
    const { harness } = await session(api, row('requested'));
    const key = signRequest({ ...CLAIM, method: 'getPublicKeyForLeaf', request: { args: [{ id: 'leaf-k' }] } });
    await harness.deliver([key]);
    expect(harness.outcome(key)).toBe('signed');
    const swap = signRequest({ ...sendJob('s-1'), method: 'prepareTransfer', request: { args: [{}] } });
    await harness.deliver([swap]);
    expect(harness.outcome(swap)).toBe('refused: policy');
    expect(api.reads).toHaveLength(1);
    expect(api.reads[0].signal.aborted).toBe(false);
    await harness.session.disconnect();
  });

  it.each(['new' as const, 'old' as const])('keeps both deadlines (%s route)', async (kind) => {
    const preparing = await session(server(kind, row('requested')), row('requested'));
    await advance(SPARK_SEND_PREPARE_TIMEOUT_MS - 1);
    expect(preparing.ended).toEqual({});
    await advance(1);
    expect(preparing.ended.error).toMatchObject({ code: 'spark-timeout' });

    const api = server(kind, row('signed'));
    preparing.harness.api.sparkSend.mockImplementation(
      (_id: string, _token: string, query = {}, signal?: AbortSignal) => api.read(query, signal as AbortSignal),
    );
    const followed: { outcome?: string } = {};
    void preparing.harness.session.followSend('s-1').then(({ outcome }) => (followed.outcome = outcome));
    await advance(SPARK_SEND_FOLLOW_TIMEOUT_MS - 1);
    expect(followed).toEqual({});
    await advance(1);
    expect(followed).toEqual({ outcome: 'pending' });
    await preparing.harness.session.disconnect();
  });

  it('goes on when the page was offline while the send was prepared', async () => {
    const api = server('new', row('requested'));
    const { harness, env, confirm, ended } = await session(api, row('requested'));
    env.set({ online: false });
    await advance(5_000);
    api.state.row = row('prepared');
    env.set({ online: true });
    await advance(1_000);
    expect(ended).toEqual({});
    expect(confirm).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it.each([
    ['is prepared', row('requested')],
    ['is swapped', running()],
  ])('ends a send that %s when the session stops, and refuses nothing', async (_label, first) => {
    const api = server('new', first);
    const { harness, confirm, ended } = await session(api, first);
    expect(api.reads).toHaveLength(1);
    await harness.session.disconnect();
    await flush();
    expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
    expect(api.reads[0].signal.aborted).toBe(true);
    api.state.row = row('prepared');
    await advance(5_000);
    expect(api.reads).toHaveLength(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
  });

  it('ends a waiting send when wallet-api stops the session', async () => {
    const api = server('new', row('requested'));
    const { harness, ended } = await session(api, row('requested'));
    harness.api.sparkSignRequests.mockRejectedValue(apiError('SessionInvalid', 401));
    await harness.idle();
    expect(harness.session.sessionState).toMatchObject({ status: 'stopped', error: 'unauthorized' });
    expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
    expect(api.reads[0].signal.aborted).toBe(true);
    await harness.session.disconnect();
  });

  it.each([
    ['', SPARK_SEND_PREPARE_TIMEOUT_MS],
    [', also when its time is over', 0],
  ])('reads nothing for a send that was created while the session stopped%s', async (_label, timeoutMs) => {
    const api = server('new', row('requested'));
    const { harness } = await session(api, row('failed'));
    let created: (send: WalletSparkSend) => void = () => undefined;
    harness.api.sparkCreateSend.mockReturnValueOnce(new Promise<WalletSparkSend>((resolve) => (created = resolve)));
    const { destination, amountSats } = row('requested');
    const clientRequestId = '0193002d-0000-7000-8000-0000000000b1';
    const sending = harness.session.send(
      { destination, scanned: destination, amountSats: amountSats as number, clientRequestId },
      () => true,
      { timeoutMs },
    );
    const outcome = expect(sending).rejects.toMatchObject({ code: 'spark-session-not-running' });
    await flush();
    await harness.session.disconnect();
    created(row('requested', { clientRequestId }));
    await outcome;
    expect(api.reads).toHaveLength(0);
  });

  it.each([
    ['created', 'requested', 'sparkCreateSend' as const, row('requested'), row('requested')],
    ['created', 'prepared', 'sparkCreateSend' as const, row('prepared'), row('prepared')],
    ['created', 'expired', 'sparkCreateSend' as const, row('expired'), row('expired')],
    ['renewed', 'prepared', 'sparkRenewSend' as const, row('expired'), row('prepared')],
    ['confirmed for its leaf swap', 'swapping', 'sparkConfirmSend' as const, swapSend(SEND_1, 1000), running()],
    ['confirmed for its leaf swap', 'prepared', 'sparkConfirmSend' as const, swapSend(SEND_1, 1000), row('prepared')],
    ['confirmed for its package', 'prepared', 'sparkConfirmSend' as const, row('prepared'), row('prepared')],
  ])(
    'ends a send that was being %s (answer: %s) when wallet-api stopped the session, and refuses nothing',
    async (_label, _answer, call, first, answer) => {
      const harness = await startSession();
      let respond: (send: WalletSparkSend) => void = () => undefined;
      harness.api[call].mockReturnValueOnce(new Promise<WalletSparkSend>((resolve) => (respond = resolve)));
      const { confirm, ended } = await harness.openSend([first], () => true);
      expect(harness.api[call]).toHaveBeenCalledTimes(1);
      const asked = confirm.mock.calls.length;
      const renewals = harness.api.sparkRenewSend.mock.calls.length;
      harness.api.sparkSignRequests.mockRejectedValue(apiError('SessionInvalid', 401));
      await harness.idle();
      expect(harness.session.sessionState).toMatchObject({ status: 'stopped', error: 'unauthorized' });
      expect(ended).toEqual({});
      respond(answer);
      await advance(5_000);
      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(confirm).toHaveBeenCalledTimes(asked);
      expect(harness.api.sparkRenewSend).toHaveBeenCalledTimes(renewals);
      expect(harness.api.sparkSend).not.toHaveBeenCalled();
      expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
      await harness.session.disconnect();
    },
  );

  it('leaves the yes of the next session alone when a call of the stopped session ends late', async () => {
    const harness = await startSession();
    let renewed: (send: WalletSparkSend) => void = () => undefined;
    harness.api.sparkRenewSend.mockReturnValueOnce(new Promise<WalletSparkSend>((resolve) => (renewed = resolve)));
    const old = await harness.openSend([row('expired')]);
    await harness.reconnect(katKeys());

    let confirmed: (send: WalletSparkSend) => void = () => undefined;
    harness.api.sparkConfirmSend.mockReturnValueOnce(new Promise<WalletSparkSend>((resolve) => (confirmed = resolve)));
    harness.api.sparkSignSend.mockResolvedValue(row('published'));
    const { ended } = await harness.openSend([row('prepared')], () => true);
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    renewed(row('prepared'));
    await flush();
    expect(old.ended.error).toMatchObject({ code: 'spark-session-not-running' });
    confirmed(row('prepared'));
    await flush();
    expect(ended.result).toMatchObject({ outcome: 'published' });
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  type Api = Awaited<ReturnType<typeof startSession>>['api'];
  const confirming = (api: Api, late: Promise<never>) => void api.sparkConfirmSend.mockReturnValueOnce(late);
  const expired = apiError('SparkRequestExpired', 410);
  // Without `hold` the late answer is the user's.
  it.each<[string, WalletSparkSend, unknown, ((api: Api, late: Promise<never>) => void) | undefined]>([
    [
      'the created send',
      row('prepared'),
      row('prepared'),
      (api, late) => void api.sparkCreateSend.mockReturnValueOnce(late),
    ],
    [
      'the open send of its invoice',
      row('prepared'),
      row('prepared'),
      (api, late) => {
        const open = Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: 's-1' });
        api.sparkCreateSend.mockRejectedValueOnce(open);
        api.sparkSend.mockReturnValueOnce(late);
      },
    ],
    ['that its package had run out', row('prepared'), expired, confirming],
    ['that its swap had run out', swapSend(SEND_1, 1000), expired, confirming],
    ['the wish for a new package', row('prepared'), 'renew', undefined],
    ['the yes to its package', row('prepared'), true, undefined],
    ['the yes to its swap', swapSend(SEND_1, 1000), true, undefined],
  ])('binds and posts nothing more when a stopped call gets %s late', async (_label, first, answer, hold) => {
    const keys = katKeys();
    const harness = await startSession({ keys });
    let settle: (value: unknown) => void = () => undefined;
    const late = new Promise<never>((resolve, reject) => {
      settle = (value) => (value instanceof Error ? reject(value) : resolve(value as never));
    });
    harness.api.sparkConfirmSend.mockResolvedValue(first);
    hold?.(harness.api, late);
    const { ended } = await harness.openSend([first, row('prepared')], () => (hold ? true : late));
    await harness.reconnect(keys);
    expect(ended).toEqual({});
    settle(answer);
    await flush();
    expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
    expect(await harness.ask(sendJob('s-1'), 'getPublicKeyForLeaf', [{ id: 'leaf-k' }])).toBe('refused: policy');
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(hold === confirming ? 1 : 0);
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('does not repeat a confirmation whose answer was lost when the session stops meanwhile', async () => {
    const harness = await startSession();
    harness.api.sparkConfirmSend.mockRejectedValueOnce(lost());
    const { ended } = await harness.openSend([swapSend(SEND_1, 1000)], () => true);
    await harness.reconnect(katKeys());
    await advance(SPARK_REQUEST_POLL_MS);
    expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('follows a signed send to its end after the session stopped, and signs nothing more', async () => {
    const api = server('new', row('signed'));
    const { harness, ended } = await session(api, row('prepared'), () => true);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
    api.state.row = row('published');
    await advance(250);
    expect(ended.result).toMatchObject({ outcome: 'published' });
    expect(api.reads).toHaveLength(1);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  });
});
