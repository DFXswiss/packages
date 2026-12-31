import type { WalletSubmitConfirmation, WalletUltraPrepare } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { Transaction } from '@scure/btc-signer';
import {
  KeyRingMultisigSigner,
  MultisigConfirmationError,
  MultisigSend,
  MultisigSubmitError,
  MultisigWallet,
} from '../index';
import type { MultisigSendOptions, MultisigSigner, MultisigSignProgress, PreparedMultisigSend } from '../index';
import { KeyRing } from '../derivation/keyring';
import { mnemonicFromPrfV1, PRF_OUTPUT_BYTES } from '../derivation/v1';
import { signedMultisigPsbtFault } from '../signing/multisig-psbt';
import { GATE, ring } from './hardware/fixtures';
import { httpError } from './helpers/http-error';
import {
  DESCRIPTOR,
  DEVICE_A,
  DEVICE_B,
  fakeSigner,
  fakeUltraApi,
  keyOf,
  multisigPrepare,
  PARAMS,
  signaturesOf,
  VIEW,
  WALLET,
  WALLET_KEY,
  WORDS,
} from './multisig-fixtures';

const PREPARE = multisigPrepare();
const { preparedId: ID, txid } = PREPARE;
const EXPIRY = '2026-11-28T00:05:00.000Z';
/** The confirmation of each kind of session: a PRF and a password session confirm with a passkey, an e-mail session not. */
const PASSKEY = (id = 'c') =>
  ({ challengeId: id, response: { id }, expiresAt: EXPIRY }) as unknown as WalletSubmitConfirmation;
const EMAIL = (id = 'c') => ({ challengeId: id, signature: 'signature' }) as unknown as WalletSubmitConfirmation;
const SESSIONS = [
  ['PRF', PASSKEY],
  ['password', PASSKEY],
  ['e-mail', EMAIL],
] as const;

const refusal = (code: string, status = 403) =>
  new ApiException(status, 'x', code, undefined, false, undefined, `${code} said.`);
const LOST = () => new ApiException(0, 'network', 'network');
const DECLINED = new Error('declined');

interface Outcome {
  value?: Awaited<ReturnType<MultisigSend['send']>>;
  error?: Error & { code?: string; cause?: unknown; prepared: PreparedMultisigSend; signed: never };
}
const outcome = (call: () => unknown): Promise<Outcome> =>
  (async () => call())().then(
    (value) => ({ value: value as Outcome['value'] }),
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

type Options = Partial<MultisigSendOptions<WalletSubmitConfirmation>>;
/** A send with the devices `signers`, one after the other. */
function setup(options: Options = {}, prepare: WalletUltraPrepare = PREPARE) {
  const wallet = fakeUltraApi(prepare);
  const [a, b] = [fakeSigner(DEVICE_A), fakeSigner(DEVICE_B)];
  const send = new MultisigSend<WalletSubmitConfirmation>({
    api: wallet.api,
    token: 'token',
    bitcoinNetwork: 'regtest',
    gate: GATE,
    submitBackoffMs: () => 0,
    ...options,
  });
  const progress: MultisigSignProgress[] = [];
  const queue: unknown[] = [a, b];
  const signers = jest.fn((asked: MultisigSignProgress) => {
    progress.push(asked);
    return queue.shift() as MultisigSigner;
  });
  const pay = (
    params = PARAMS as Parameters<typeof send.send>[0],
    confirm: () => boolean | Promise<boolean> = () => true,
  ) => outcome(() => send.send(params, confirm, signers));
  const released = () => wallet.bitcoinCancelPrepare.mock.calls.map((call) => call[1]);
  return { ...wallet, a, b, send, queue, signers, progress, pay, released };
}

describe('a payment of a multisig wallet', () => {
  // CONTRIBUTING.md, "Password wallets are equal to PRF wallets", point 5: run with a PRF ring and a password ring.
  it.each([
    ['PRF', mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7))],
    ['password', WORDS[WALLET_KEY]],
  ])('is signed by the key of a %s session and a device', async (_session, mnemonic) => {
    const keys = KeyRing.fromMnemonic(mnemonic, { bitcoinNetwork: 'regtest', env: 'loc' });
    const wallet = MultisigWallet.create([keys.bitcoinMultisigAccount(), keyOf(DEVICE_A), keyOf(DEVICE_B)], 'regtest');
    const prepare = multisigPrepare({ wallet });
    const { address } = wallet.address(1, 0);
    const view = { ...VIEW, descriptor: wallet.descriptor, addresses: [{ ...VIEW.addresses[3], address }] };
    const { pay, queue, released, ultraSubmit } = setup({}, prepare);
    queue[1] = new KeyRingMultisigSigner(keys);
    const { value } = await pay({ ...PARAMS, wallet: view });
    expect(value).toMatchObject({ txid: prepare.txid });
    const { psbt } = ultraSubmit.mock.calls[0][1];
    expect(signedMultisigPsbtFault(wallet, prepare.psbt, psbt)).toBeUndefined();
    expect(signaturesOf(psbt)).toHaveLength(4);
    expect(released()).toEqual([]);
  });

  it.each(SESSIONS)('of a %s session goes from prepare to submit with two devices', async (_session, confirmation) => {
    const log: string[] = [];
    const note =
      <T>(name: string, value: T) =>
      async () => {
        log.push(name);
        return value;
      };
    const gate = jest.fn(note('gate', confirmation()));
    const beforeSign = jest.fn(note('beforeSign', true));
    const context = setup({ confirmTransaction: gate, beforeSign });
    const { pay, a, b, progress, released, ultraPrepare, ultraCombine, ultraSubmit, bitcoinCheckPrepare } = context;
    for (const [name, call] of Object.entries({ ultraPrepare, bitcoinCheckPrepare, ultraCombine, ultraSubmit })) {
      const answer = call.getMockImplementation() as (...args: unknown[]) => Promise<never>;
      (call as jest.Mock).mockImplementation((...args) => (log.push(name), answer(...args)));
    }
    for (const [name, device] of Object.entries({ a, b })) {
      const { multisigKey, register, signPsbt } = device;
      for (const [step, call] of Object.entries({ multisigKey, register, signPsbt })) {
        const answer = call.getMockImplementation() as (...args: unknown[]) => Promise<never>;
        (call as jest.Mock).mockImplementation((...args) => (log.push(`${name}.${step}`), answer(...args)));
      }
    }
    const shown: PreparedMultisigSend[] = [];
    const { value } = await pay(PARAMS, ((prepared: PreparedMultisigSend) => {
      log.push('confirm');
      shown.push(prepared);
      return true;
    }) as never);
    const turns = (name: string) => ['multisigKey', 'register'].map((step) => `${name}.${step}`);
    expect(log).toEqual([
      ...['ultraPrepare', 'confirm', 'gate'],
      ...[...turns('a'), 'beforeSign', 'bitcoinCheckPrepare', 'a.signPsbt', 'ultraCombine'],
      ...[...turns('b'), 'beforeSign', 'bitcoinCheckPrepare', 'b.signPsbt', 'ultraCombine'],
      'ultraSubmit',
    ]);
    expect(bitcoinCheckPrepare).toHaveBeenCalledWith('BitcoinRegtest', ID, 'token', expect.any(AbortSignal));
    expect(ultraPrepare).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { id: VIEW.id, destination: PARAMS.destination, feeRate: 2, amount: '50000' },
      'token',
    );
    expect(shown[0]).toMatchObject({
      blockchain: 'BitcoinRegtest',
      descriptor: DESCRIPTOR,
      prepare: PREPARE,
      summary: { fee: 612n },
      feeRate: { satPerVb: 2, exact: true },
      vsize: { min: 305, max: 306 },
    });
    expect(gate).toHaveBeenCalledWith({ blockchain: 'BitcoinRegtest', prepareId: ID, txid });
    expect(gate).toHaveBeenCalledTimes(1);
    expect(progress).toEqual([
      { signatures: 0, signedBy: [] },
      { signatures: 1, signedBy: [DEVICE_A] },
    ]);
    // Each device gets the wallet, its key and what it signs; no signature of the other one.
    for (const [device, key] of [
      [a, DEVICE_A],
      [b, DEVICE_B],
    ] as const) {
      expect(device.register.mock.calls[0][0].descriptor).toBe(DESCRIPTOR);
      const [psbt, context] = device.signPsbt.mock.calls[0];
      expect(signaturesOf(psbt)).toEqual([]);
      expect(context).toMatchObject({ key: keyOf(key), summary: { fee: 612n } });
      expect(context.wallet.descriptor).toBe(DESCRIPTOR);
    }
    // The first signature is counted alone, the second one with what wallet-api combined.
    expect(ultraCombine.mock.calls.map(([, { psbts }]) => psbts.map((psbt) => signaturesOf(psbt).length))).toEqual([
      [2],
      [2, 2],
    ]);
    expect(value).toMatchObject({ txid, status: 'queued', prepared: { prepare: PREPARE }, signed: { txid } });
    expect(value?.signed.signedBy).toEqual([DEVICE_A, DEVICE_B]);
    expect(signedMultisigPsbtFault(WALLET, PREPARE.psbt, value?.signed.psbt as string)).toBeUndefined();
    const { expiresAt: _local, ...sent } = confirmation() as { expiresAt?: string };
    expect(ultraSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { preparedId: ID, psbt: value?.signed.psbt, confirmation: sent },
      'token',
    );
    expect(released()).toEqual([]);
  });

  it('is signed by the open wallet and a device, in either order, without a gate or a check', async () => {
    for (const first of ['wallet', 'device']) {
      const { pay, queue, a, ultraSubmit } = setup();
      const own = new KeyRingMultisigSigner(ring());
      queue.splice(0, 2, ...(first === 'wallet' ? [own, a] : [a, own]));
      const { value } = await pay();
      expect(value?.signed.signedBy).toEqual(first === 'wallet' ? [WALLET_KEY, DEVICE_A] : [DEVICE_A, WALLET_KEY]);
      expect(ultraSubmit.mock.calls[0][1]).toEqual({ preparedId: ID, psbt: value?.signed.psbt });
    }
  });

  it('sends everything, at the rate of a class and at most for the limit', async () => {
    const prepare = multisigPrepare({ changeIndex: null });
    const { pay, ultraPrepare, bitcoinFees } = setup({}, prepare);
    const { feeRateSatPerVb: _rate, ...params } = PARAMS;
    const { value } = await pay({ ...params, amount: 'max', maxFee: 526n });
    expect(value?.prepared).toMatchObject({ feeRate: { satPerVb: 2, exact: false } });
    expect(ultraPrepare.mock.calls[0][1]).toEqual({
      id: VIEW.id,
      destination: PARAMS.destination,
      feeRate: 'normal',
      sendAll: true,
    });
    expect(bitcoinFees).toHaveBeenCalledWith('BitcoinRegtest', 'token');
    const limited = setup({}, prepare);
    expect((await limited.pay({ ...params, feeRate: 'fast', amount: 'max', maxFee: 525 })).error).toMatchObject({
      code: 'prepare-mismatch',
    });
    expect(limited.released()).toEqual([ID]);
  });

  it('is asked for nothing with parameters it cannot use', async () => {
    const { send, signers, ultraPrepare, pay, released } = setup();
    const confirm = undefined as never;
    expect((await outcome(() => send.send(PARAMS, confirm, signers))).error).toMatchObject({
      code: 'confirm-required',
    });
    expect((await outcome(() => send.send(PARAMS, () => true, confirm))).error).toMatchObject({
      code: 'invalid-options',
    });
    for (const [change, code] of [
      [{ amount: -1 }, 'invalid-amount'],
      [{ maxFee: 0 }, 'invalid-amount'],
      [{ feeRateSatPerVb: 0.05 }, 'invalid-fee-rate'],
      [{ wallet: { ...VIEW, descriptor: 'wpkh(x)' } }, 'multisig-not-supported'],
    ] as const) {
      expect((await pay({ ...PARAMS, ...change })).error).toMatchObject({ code });
    }
    expect(ultraPrepare).not.toHaveBeenCalled();
    expect(released()).toEqual([]);
    expect(() => new MultisigSend({ api: {} as never, bitcoinNetwork: 'regtest' })).toThrow();
  });
});

describe('wallet-api is asked before each signer whether the payment can still be sent', () => {
  const NONE = [undefined, undefined, undefined, undefined, undefined, undefined] as const;
  // Another device prepared a payment of the same wallet meanwhile.
  const SUPERSEDED = new ApiException(
    410,
    'PrepareExpired',
    'PrepareExpired',
    undefined,
    false,
    undefined,
    'It can no longer be sent.',
    ...NONE,
    'superseded',
  );
  const UNRESOLVED = new ApiException(409, 'x', 'PaymentUnresolved', undefined, true, 'other', 'Another one is open.');

  it('no signer gets a payment that ended', async () => {
    const { pay, a, bitcoinCheckPrepare, ultraPrepare, ultraSubmit, released } = setup();
    bitcoinCheckPrepare.mockRejectedValueOnce(SUPERSEDED);
    expect((await pay()).error).toMatchObject({ code: 'prepare-expired', cause: SUPERSEDED });
    expect(a.signPsbt).not.toHaveBeenCalled();
    expect(ultraSubmit).not.toHaveBeenCalled();
    expect(ultraPrepare).toHaveBeenCalledTimes(1);
    expect(released()).toEqual([ID]);
  });

  it('the second signer does not get one that ended after the first signature', async () => {
    const { pay, a, b, bitcoinCheckPrepare, ultraSubmit } = setup();
    bitcoinCheckPrepare.mockResolvedValueOnce(undefined).mockRejectedValueOnce(SUPERSEDED);
    expect((await pay()).error).toMatchObject({ code: 'prepare-expired', cause: SUPERSEDED });
    expect(a.signPsbt).toHaveBeenCalledTimes(1);
    expect(b.signPsbt).not.toHaveBeenCalled();
    expect(ultraSubmit).not.toHaveBeenCalled();
  });

  it('nor when the begin of its confirmation says so', async () => {
    const { pay, signers } = setup({ confirmTransaction: async () => Promise.reject(SUPERSEDED) });
    expect((await pay()).error).toMatchObject({ code: 'prepare-expired', cause: SUPERSEDED });
    expect(signers).not.toHaveBeenCalled();
  });

  it('a refusal that can pass ends it before the first signature', async () => {
    const { pay, a, bitcoinCheckPrepare, released } = setup();
    bitcoinCheckPrepare.mockRejectedValueOnce(UNRESOLVED);
    expect((await pay()).error).toBe(UNRESOLVED);
    expect(a.signPsbt).not.toHaveBeenCalled();
    // Nothing signed, and no way to go on with this prepared payment.
    expect(released()).toEqual([ID]);
  });

  it('a refusal that can pass keeps the first signature, and nobody signs until a check allows it', async () => {
    const { pay, a, b, queue, progress, bitcoinCheckPrepare, ultraPrepare, ultraSubmit, released } = setup();
    queue.push(b, b);
    // No answer to the next check does not lift the refusal.
    bitcoinCheckPrepare
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(UNRESOLVED)
      .mockRejectedValueOnce(LOST())
      .mockImplementationOnce(async () => {
        expect(b.signPsbt).not.toHaveBeenCalled();
        expect(ultraSubmit).not.toHaveBeenCalled();
      });
    const { value } = await pay();
    expect(value).toMatchObject({ txid, signed: { signedBy: [DEVICE_A, DEVICE_B] } });
    const first = { signatures: 1, signedBy: [DEVICE_A] };
    expect(progress).toEqual([
      { signatures: 0, signedBy: [] },
      first,
      { ...first, failure: UNRESOLVED },
      { ...first, failure: UNRESOLVED },
    ]);
    expect(bitcoinCheckPrepare).toHaveBeenCalledTimes(4);
    for (const once of [a.signPsbt, b.signPsbt, ultraPrepare, ultraSubmit]) expect(once).toHaveBeenCalledTimes(1);
    expect(released()).toEqual([]);

    // An app that answers no further signer ends the send: nothing is submitted, and the payment stays prepared.
    const left = setup();
    left.bitcoinCheckPrepare.mockResolvedValueOnce(undefined).mockRejectedValueOnce(UNRESOLVED);
    expect((await left.pay()).error).toMatchObject({ code: 'send-cancelled' });
    expect(left.b.signPsbt).not.toHaveBeenCalled();
    expect(left.ultraSubmit).not.toHaveBeenCalled();
    expect(left.released()).toEqual([]);
  });

  it('a check that never answers blocks no signer', async () => {
    const { pay, bitcoinCheckPrepare } = setup({ checkTimeoutMs: 1 });
    bitcoinCheckPrepare.mockImplementation(() => new Promise<void>(() => undefined));
    expect((await pay()).value).toMatchObject({ txid });
    expect(bitcoinCheckPrepare).toHaveBeenCalledTimes(2);
  });

  it.each(['first', 'second'])('a cancel before the %s signature aborts the check at once', async (signature) => {
    const { pay, send, a, b, bitcoinCheckPrepare, ultraSubmit, released } = setup();
    if (signature === 'second') bitcoinCheckPrepare.mockResolvedValueOnce(undefined);
    const asked = pending<AbortSignal>();
    bitcoinCheckPrepare.mockImplementationOnce((...args) => {
      asked.resolve(args[3] as AbortSignal);
      return new Promise<void>(() => undefined);
    });
    const paying = pay();
    const signal = await asked.promise;
    expect(signal.aborted).toBe(false);
    await send.cancel(ID);
    // Long before the time limit of the check (10 s).
    expect((await paying).error).toMatchObject({ code: 'send-cancelled' });
    await turn();
    expect(signal.aborted).toBe(true);
    expect(a.signPsbt).toHaveBeenCalledTimes(signature === 'second' ? 1 : 0);
    for (const never of [b.signPsbt, ultraSubmit]) expect(never).not.toHaveBeenCalled();
    expect(released()).toEqual([ID]);
  });

  it('no answer, and a wallet-api without the route, leave it to the submit', async () => {
    for (const answer of [LOST(), new ApiException(404, 'Cannot POST')]) {
      const { pay, bitcoinCheckPrepare } = setup();
      bitcoinCheckPrepare.mockRejectedValue(answer);
      expect((await pay()).value).toMatchObject({ txid });
      expect(bitcoinCheckPrepare).toHaveBeenCalledTimes(2);
    }
    // A wallet-api without the route, once its own time limit has passed: no `reason`, and nothing is sent.
    const { pay, bitcoinCheckPrepare, ultraSubmit, ultraPrepare } = setup();
    bitcoinCheckPrepare.mockRejectedValue(new ApiException(404, 'Cannot POST'));
    ultraSubmit.mockRejectedValueOnce(refusal('PrepareExpired', 410));
    const { error } = await pay();
    expect(error).toMatchObject({ code: 'submit-refused', refusal: { code: 'PrepareExpired', retryable: false } });
    expect(ultraSubmit).toHaveBeenCalledTimes(1);
    expect(ultraPrepare).toHaveBeenCalledTimes(1);
  });
});

describe('a step that fails before the first signature releases the payment', () => {
  const first = (change: (context: ReturnType<typeof setup>) => void, options?: Options) => async () => {
    const context = setup(options);
    change(context);
    return context;
  };
  const CASES: [name: string, start: () => Promise<ReturnType<typeof setup>>, error: object][] = [
    [
      'a check on this device',
      async () => setup({}, multisigPrepare({ amount: 49_000 })),
      { code: 'prepare-mismatch' },
    ],
    [
      'the gate',
      first(() => undefined, { confirmTransaction: async () => Promise.reject(DECLINED) }),
      { message: 'declined' },
    ],
    [
      'the signers',
      first(({ signers }) => void signers.mockImplementation(() => Promise.reject(DECLINED) as never)),
      { message: 'declined' },
    ],
    [
      'no signer',
      first(({ queue }) => void queue.splice(0, 2)),
      { code: 'send-cancelled', message: 'No further key signs the payment' },
    ],
    [
      'something that is no signer',
      first(({ queue }) => void queue.splice(0, 2, { multisigKey: () => undefined })),
      { code: 'send-cancelled' },
    ],
    ['the key of a signer', first(({ a }) => void a.multisigKey.mockRejectedValue(DECLINED)), { message: 'declined' }],
    ['a registration', first(({ a }) => void a.register.mockRejectedValue(DECLINED)), { message: 'declined' }],
    [
      'the check before a signer',
      first(() => undefined, { beforeSign: () => false }),
      { code: 'sign-check-refused', message: 'The transaction is no longer valid: nothing was signed' },
    ],
    ['a signer', first(({ a }) => void a.signPsbt.mockRejectedValue(DECLINED)), { message: 'declined' }],
    [
      'a signer that answers no signature',
      first(({ a }) => void a.signPsbt.mockImplementation(async (psbt) => psbt)),
      { code: 'signature-missing' },
    ],
  ];

  it.each(CASES)('%s', async (_name, start, error) => {
    const { pay, released, ultraCombine, ultraSubmit } = await start();
    expect((await pay()).error).toMatchObject(error);
    expect(released()).toEqual([ID]);
    expect(ultraCombine).not.toHaveBeenCalled();
    expect(ultraSubmit).not.toHaveBeenCalled();
  });

  it('a review that is not confirmed', async () => {
    for (const answer of [false, undefined, 'yes']) {
      const { pay, released, signers } = setup();
      const { error } = await pay(PARAMS, () => answer as boolean);
      expect(error).toMatchObject({ code: 'send-cancelled', message: 'The payment was not confirmed' });
      expect(released()).toEqual([ID]);
      expect(signers).not.toHaveBeenCalled();
    }
  });

  it('a rate of fees() that is missing, whenever wallet-api answers it', async () => {
    const { pay, bitcoinFees, released } = setup();
    const { feeRateSatPerVb: _rate, ...params } = PARAMS;
    bitcoinFees.mockRejectedValueOnce(DECLINED);
    expect((await pay(params)).error).toBe(DECLINED);
    bitcoinFees.mockResolvedValueOnce({} as never);
    expect((await pay(params)).error).toMatchObject({ code: 'invalid-fee-rate' });
    expect(released()).toEqual([ID, ID]);
  });

  it('nothing when wallet-api prepared nothing', async () => {
    const { pay, ultraPrepare, released } = setup();
    ultraPrepare.mockRejectedValueOnce(refusal('UnconfirmedChange', 422));
    expect((await pay()).error).toMatchObject({ code: 'UnconfirmedChange' });
    expect(released()).toEqual([]);
  });
});

describe('a signer that gives no signature', () => {
  it('is none of the three keys: the next one is asked for, before the first signature as well', async () => {
    const { pay, queue, a, b, progress, released } = setup();
    const foreign = fakeSigner(DEVICE_A);
    foreign.multisigKey.mockResolvedValue(undefined);
    const stranger = fakeSigner(DEVICE_A);
    stranger.multisigKey.mockResolvedValue(keyOf(DEVICE_A, 'mainnet'));
    queue.splice(0, 2, foreign, a, stranger, b);
    expect((await pay()).value).toBeDefined();
    const unknown = expect.objectContaining({ code: 'multisig-signer-unknown' });
    expect(progress).toEqual([
      { signatures: 0, signedBy: [] },
      { signatures: 0, signedBy: [], failure: unknown },
      { signatures: 1, signedBy: [DEVICE_A] },
      { signatures: 1, signedBy: [DEVICE_A], failure: unknown },
    ]);
    for (const device of [foreign, stranger]) {
      expect(device.register).not.toHaveBeenCalled();
      expect(device.signPsbt).not.toHaveBeenCalled();
    }
    expect(released()).toEqual([]);
  });

  it('is the key that signed already', async () => {
    const { pay, queue, a, b, progress } = setup();
    queue.splice(0, 2, a, a, b);
    expect((await pay()).value).toBeDefined();
    expect(progress[2]).toEqual({
      signatures: 1,
      signedBy: [DEVICE_A],
      failure: expect.objectContaining({ code: 'multisig-already-signed' }),
    });
    expect(a.signPsbt).toHaveBeenCalledTimes(1);
  });

  it('is the second one: whatever it fails with, the payment waits for another one', async () => {
    const { pay, queue, a, b, progress, released } = setup();
    const bad = () => fakeSigner(DEVICE_B);
    const [noKey, noRegister, noSignature, wrong] = [bad(), bad(), bad(), bad()];
    noKey.multisigKey.mockRejectedValue(DECLINED);
    noRegister.register.mockRejectedValue(DECLINED);
    noSignature.signPsbt.mockRejectedValue(undefined);
    wrong.signPsbt.mockImplementation(async (psbt) => psbt);
    queue.splice(0, 2, a, noKey, noRegister, noSignature, wrong, b);
    expect((await pay()).value).toBeDefined();
    expect(progress.map((turned) => turned.failure)).toEqual([
      undefined,
      undefined,
      DECLINED,
      DECLINED,
      undefined,
      expect.objectContaining({ code: 'signature-missing' }),
    ]);
    // Also a failure without a word is one.
    expect(progress.map((turned) => 'failure' in turned)).toEqual([false, false, true, true, true, true]);
    expect(released()).toEqual([]);
  });

  it('is nobody any more: the payment stays prepared with its signature', async () => {
    const { pay, queue, released } = setup();
    queue.splice(1, 1);
    expect((await pay()).error).toMatchObject({ code: 'send-cancelled' });
    expect(released()).toEqual([]);
  });
});

describe('the prepared payment is checked again before every signer', () => {
  it('and signed however long it waited, whatever the clock of the device says', async () => {
    const clock = jest.spyOn(Date, 'now');
    const now = jest.fn();
    try {
      for (const expiresAt of [undefined, '2000-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z']) {
        for (const hours of [-12, 12, 2_000]) {
          const gate = jest.fn(async () => PASSKEY());
          const prepare = { ...PREPARE, expiresAt } as WalletUltraPrepare;
          const { pay, signers, released, ultraSubmit } = setup({ now, confirmTransaction: gate }, prepare);
          const next = signers.getMockImplementation() as (asked: MultisigSignProgress) => MultisigSigner;
          signers.mockImplementation((asked) => {
            clock.mockReturnValue(Date.parse(PREPARE.expiresAt) + hours * 3_600_000);
            return next(asked);
          });
          expect((await pay()).value).toMatchObject({ txid });
          expect(gate).toHaveBeenCalledTimes(1);
          expect(ultraSubmit).toHaveBeenCalledTimes(1);
          expect(released()).toEqual([]);
        }
      }
      expect(now).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([0, 1])('changed before signer %i', async (at) => {
    for (const change of [{ psbt: 'x' }, { psbt: undefined }, { preparedId: 'x' }, { txid: 'x' }]) {
      let shown: PreparedMultisigSend | undefined;
      let turns = 0;
      const beforeSign = () => {
        if (turns++ === at) Object.assign(shown as object, { prepare: { ...PREPARE, ...change } });
        return true;
      };
      const { pay, released, a, b } = setup({ beforeSign });
      const { error } = await pay(PARAMS, ((prepared: PreparedMultisigSend) => {
        shown = prepared;
        return true;
      }) as never);
      expect(error).toMatchObject({ code: 'prepare-changed' });
      expect([a, b][at].signPsbt).not.toHaveBeenCalled();
      expect(released()).toEqual(at === 0 ? [ID] : []);
    }
  });

  it('refused by the check before the second signer: nothing is released', async () => {
    const beforeSign = jest.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(DECLINED);
    const { pay, released, b } = setup({ beforeSign });
    expect((await pay()).error).toMatchObject({ code: 'sign-check-refused', cause: DECLINED });
    expect(b.signPsbt).not.toHaveBeenCalled();
    expect(released()).toEqual([]);
  });
});

describe('combine', () => {
  it('is repeated like a submit when it has no answer', async () => {
    const { pay, ultraCombine, released } = setup();
    ultraCombine.mockRejectedValueOnce(LOST()).mockRejectedValueOnce(new ApiException(503, 'x', 'SpendLockBusy'));
    expect((await pay()).value).toBeDefined();
    const [first, second, third] = ultraCombine.mock.calls;
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(released()).toEqual([]);
  });

  it('ends the send with its refusal, and with the last failure once every attempt is used up', async () => {
    const final = new ApiException(503, 'x', 'PrepareExpired', undefined, false, undefined, 'Expired.');
    for (const [error, calls] of [
      [refusal('PrepareExpired', 410), 1],
      [final, 1],
      [new ApiException(400, 'x', 'BadRequest'), 1],
      [new Error('no answer of an API'), 1],
      [LOST(), 3],
      // This step sends nothing, so it goes by the status the body names, as every call but a submit.
      [await httpError(502, { statusCode: 400, code: 'BadRequest', message: 'x' }), 1],
      [await httpError(400, { statusCode: 502, code: 'BadGateway', message: 'x' }), 3],
    ] as const) {
      const { pay, ultraCombine, released } = setup({ submitAttempts: 3 });
      ultraCombine.mockRejectedValue(error);
      expect((await pay()).error).toBe(error);
      expect(ultraCombine).toHaveBeenCalledTimes(calls);
      expect(released()).toEqual([]);
    }
  });

  it('answers the prepared transaction with the signatures counted here, or ends the send', async () => {
    const other = multisigPrepare({ amount: 49_999 }).psbt;
    const { psbt } = PREPARE;
    for (const [answer, code] of [
      [{ psbt: other, signatures: [1, 1], complete: false }, 'txid-mismatch'],
      [{ psbt: 5, signatures: [1, 1], complete: false }, 'txid-mismatch'],
      [{ psbt, signatures: 1, complete: false }, 'combine-mismatch'],
      [{ psbt, signatures: [], complete: false }, 'combine-mismatch'],
      [{ psbt, signatures: [1, 'x'], complete: false }, 'combine-mismatch'],
      [{ psbt, signatures: [999], complete: true }, 'combine-mismatch'],
      [{ psbt, signatures: [1], complete: false }, 'combine-mismatch'],
      [{ psbt, signatures: [1, 1, 1], complete: false }, 'combine-mismatch'],
      [{ psbt, signatures: [1, 0], complete: false }, 'combine-mismatch'],
      [{ psbt, signatures: [2, 2], complete: false }, 'combine-mismatch'],
      [{ psbt, signatures: [1, 1], complete: true }, 'combine-mismatch'],
      [{ psbt, signatures: [1, 1] }, 'combine-mismatch'],
    ] as const) {
      const { pay, ultraCombine, released, progress } = setup();
      ultraCombine.mockResolvedValue(answer as never);
      expect((await pay()).error).toMatchObject({ code });
      // Nothing of the answer reached the code that asks for the next signer.
      expect(progress).toEqual([{ signatures: 0, signedBy: [] }]);
      expect(released()).toEqual([]);
    }
  });

  it('has to count two signatures on every input before the submit', async () => {
    const { pay, ultraCombine, ultraSubmit } = setup();
    const answer = ultraCombine.getMockImplementation() as (...args: unknown[]) => Promise<object>;
    ultraCombine.mockImplementation((async (...args: unknown[]) => ({
      ...(await answer(...args)),
      complete: false,
    })) as never);
    expect((await pay()).error).toMatchObject({ code: 'combine-mismatch' });
    expect(ultraSubmit).not.toHaveBeenCalled();
  });

  it('has to count the second signature on every input', async () => {
    const { pay, ultraCombine, ultraSubmit } = setup();
    const answer = ultraCombine.getMockImplementation() as (...args: unknown[]) => Promise<object>;
    ultraCombine.mockImplementation((async (...args: unknown[]) => {
      const counted = (await answer(...args)) as { complete: boolean };
      return counted.complete ? { ...counted, signatures: [2, 1] } : counted;
    }) as never);
    expect((await pay()).error).toMatchObject({ code: 'combine-mismatch' });
    expect(ultraSubmit).not.toHaveBeenCalled();
  });
});

describe('what wallet-api names besides the payment', () => {
  it('reaches no callback when it says something else', async () => {
    const { pay, a } = setup({}, { ...PREPARE, changeAddress: PARAMS.destination });
    const confirm = jest.fn(() => true);
    expect((await pay(PARAMS, confirm)).error).toMatchObject({ code: 'prepare-mismatch' });
    expect(confirm).not.toHaveBeenCalled();
    expect(a.signPsbt).not.toHaveBeenCalled();
  });

  it('does not change the id of a submitted payment', async () => {
    const { pay, ultraSubmit } = setup();
    ultraSubmit.mockResolvedValueOnce({ txid, prepareId: 'other', status: 'queued', alreadySubmitted: false });
    expect((await pay()).value).toMatchObject({ txid, prepareId: ID, status: 'queued' });
  });
});

describe('the key of the open wallet', () => {
  it.each(['end', 'cancel'] as const)('signs nothing after an %s, first or second', async (act) => {
    for (const before of [0, 1]) {
      const { promise, resolve } = pending<boolean>();
      const beforeSign: jest.Mock = jest.fn(async () => (beforeSign.mock.calls.length > before ? promise : true));
      const { pay, send, queue } = setup({ beforeSign });
      queue.splice(before, 2 - before, new KeyRingMultisigSigner(ring()));
      const paying = pay();
      while (beforeSign.mock.calls.length <= before) await turn();
      const signs = jest.spyOn(Transaction.prototype, 'signIdx');
      if (act === 'end') send.end();
      else await send.cancel(ID);
      resolve(true);
      expect((await paying).error).toMatchObject({ code: act === 'end' ? 'sign-check-refused' : 'send-cancelled' });
      for (let i = 0; i < 5; i++) await turn();
      expect(signs).not.toHaveBeenCalled();
      signs.mockRestore();
    }
  });
});

describe('the second confirmation', () => {
  it.each(SESSIONS)(
    'of a %s session is asked for when wallet-api refuses the first one',
    async (_session, confirmation) => {
      const gate = jest.fn().mockResolvedValueOnce(confirmation('1')).mockResolvedValueOnce(confirmation('2'));
      const { pay, ultraSubmit, released, signers } = setup({ confirmTransaction: gate });
      ultraSubmit.mockRejectedValueOnce(refusal('TransactionConfirmationInvalid'));
      const { value } = await pay();
      expect(gate).toHaveBeenCalledTimes(2);
      expect(signers).toHaveBeenCalledTimes(2);
      const sent = ultraSubmit.mock.calls.map(
        ([, request]) => (request as never as { confirmation: object }).confirmation,
      );
      expect(sent).toMatchObject([{ challengeId: '1' }, { challengeId: '2' }]);
      expect(value).toMatchObject({ txid });
      expect(released()).toEqual([]);
    },
  );

  it('that is declined keeps the signed payment: it is confirmed again, or given up', async () => {
    const gate = jest.fn().mockResolvedValueOnce(PASSKEY()).mockRejectedValue(DECLINED);
    const { pay, send, ultraSubmit, released, signers } = setup({ confirmTransaction: gate });
    ultraSubmit.mockRejectedValueOnce(refusal('TransactionConfirmationInvalid'));
    const { error } = await pay();
    expect(error).toBeInstanceOf(MultisigConfirmationError);
    expect(error).toMatchObject({ code: 'confirmation-failed', cause: DECLINED, prepared: { prepare: PREPARE } });
    expect(released()).toEqual([]);
    const { prepared, signed } = error as Required<Outcome>['error'];
    // Declined once more, then confirmed, with the same signatures.
    const again = await outcome(() => send.confirmAndSubmit(prepared, signed));
    expect(again.error).toBeInstanceOf(MultisigConfirmationError);
    gate.mockResolvedValueOnce(PASSKEY('3'));
    const { value } = await outcome(() => send.confirmAndSubmit(prepared, signed));
    expect(value).toMatchObject({ txid, signed: { signedBy: [DEVICE_A, DEVICE_B] } });
    expect(signers).toHaveBeenCalledTimes(2);
    expect(released()).toEqual([]);
    await send.cancel(ID);
    expect(released()).toEqual([ID]);
  });

  it.each(SESSIONS)(
    'is not asked for when a %s session sent none that was required',
    async (_session, confirmation) => {
      const gate = jest.fn(async () => confirmation());
      const { pay, ultraSubmit, released } = setup({ confirmTransaction: gate });
      ultraSubmit.mockRejectedValueOnce(refusal('TransactionConfirmationRequired'));
      const { error } = await pay();
      expect(error).toBeInstanceOf(MultisigSubmitError);
      expect(error).toMatchObject({ code: 'submit-refused', message: 'TransactionConfirmationRequired said.' });
      expect(gate).toHaveBeenCalledTimes(1);
      expect(released()).toEqual([ID]);
    },
  );
});

describe('a payment wallet-api refuses for its missing confirmation, without a gate here', () => {
  it.each(['TransactionConfirmationRequired', 'TransactionConfirmationInvalid'])('is released: %s', async (code) => {
    const { pay, ultraSubmit, released } = setup();
    ultraSubmit.mockRejectedValueOnce(refusal(code));
    const { error } = await pay();
    expect(error).toBeInstanceOf(MultisigSubmitError);
    expect(error).toMatchObject({ code: 'submit-refused', message: `${code} said.` });
    expect(released()).toEqual([ID]);
  });

  it('is kept after a lost answer, and after every other refusal', async () => {
    const lost = setup();
    lost.ultraSubmit.mockRejectedValueOnce(LOST()).mockRejectedValueOnce(refusal('TransactionConfirmationRequired'));
    expect((await lost.pay()).error).toMatchObject({ code: 'submit-unknown' });
    expect(lost.released()).toEqual([]);
    const other = setup();
    other.ultraSubmit.mockRejectedValueOnce(refusal('BroadcastFailed', 502));
    expect((await other.pay()).error).toMatchObject({ code: 'submit-refused' });
    expect(other.released()).toEqual([]);
  });
});

describe('confirmAndSubmit', () => {
  it('asks for nothing with another transaction or without two valid signatures', async () => {
    const gate = jest.fn(async () => PASSKEY());
    const { pay, send, ultraSubmit, released } = setup({ confirmTransaction: gate });
    const { value } = await pay();
    const { prepared, signed } = value as Required<Outcome>['value'];
    gate.mockClear();
    ultraSubmit.mockClear();
    for (const [change, code] of [
      [{ txid: '0'.repeat(64) }, 'txid-mismatch'],
      [{ psbt: PREPARE.psbt }, 'invalid-signature'],
      [{ psbt: 'x' }, 'invalid-signature'],
    ] as const) {
      expect((await outcome(() => send.confirmAndSubmit(prepared, { ...signed, ...change }))).error).toMatchObject({
        code: expect.stringMatching(code),
      });
    }
    expect(gate).not.toHaveBeenCalled();
    expect(ultraSubmit).not.toHaveBeenCalled();
    expect(released()).toEqual([]);
  });
});

describe('the submit', () => {
  it('without an answer is an unknown outcome, and the same payment is submitted again', async () => {
    const { pay, send, ultraSubmit, released } = setup({
      submitAttempts: 2,
      confirmTransaction: async () => PASSKEY(),
    });
    ultraSubmit.mockRejectedValueOnce(LOST()).mockRejectedValueOnce(LOST());
    const { error } = await pay();
    expect(error).toBeInstanceOf(MultisigSubmitError);
    expect(error).toMatchObject({ code: 'submit-unknown', confirmation: PASSKEY(), prepared: { prepare: PREPARE } });
    expect(ultraSubmit).toHaveBeenCalledTimes(2);
    const { prepared, signed } = error as Required<Outcome>['error'];
    await expect(send.submit(prepared, signed, { confirmation: PASSKEY() })).resolves.toMatchObject({ txid });
    expect(ultraSubmit.mock.calls[2]).toEqual(ultraSubmit.mock.calls[0]);
    expect(released()).toEqual([]);
  });

  it('that wallet-api refuses is final, and says so', async () => {
    const { pay, ultraSubmit, released } = setup();
    ultraSubmit.mockRejectedValueOnce(refusal('PrepareExpired', 410));
    expect((await pay()).error).toMatchObject({ code: 'submit-refused', refusal: { code: 'PrepareExpired' } });
    expect(released()).toEqual([]);
  });

  it.each(SESSIONS)(
    'of a %s session is an unknown outcome when status and body of the answer differ, and nothing is repeated',
    async (_session, confirmation) => {
      const { pay, ultraSubmit, released } = setup({ confirmTransaction: async () => confirmation() });
      const said = { statusCode: 410, code: 'PrepareExpired', message: 'x', userMessage: 'Expired.', retryable: false };
      ultraSubmit.mockRejectedValueOnce(await httpError(502, said));
      expect((await pay()).error).toMatchObject({ code: 'submit-unknown', refusal: undefined });
      expect(ultraSubmit).toHaveBeenCalledTimes(1);
      expect(released()).toEqual([]);
    },
  );

  it('runs through the method of the instance, which an app may replace', async () => {
    const { pay, send, ultraSubmit } = setup({ confirmTransaction: async () => PASSKEY() });
    const submit = send.submit.bind(send);
    send.submit = jest.fn((...args: Parameters<typeof submit>) => submit(...args));
    expect((await pay()).value).toMatchObject({ txid });
    expect(send.submit).toHaveBeenCalledTimes(1);
    expect(ultraSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('an end while a signer holds the request', () => {
  const holding = (at: number) => {
    const context = setup();
    const held = pending<string>();
    [context.a, context.b][at].signPsbt.mockReturnValueOnce(held.promise);
    return { ...context, held };
  };
  const asked = async (signer: ReturnType<typeof fakeSigner>) => {
    while (signer.signPsbt.mock.calls.length === 0) await turn();
  };

  it.each([
    ['end', 0, 'sign-check-refused', [ID]],
    ['end', 1, 'sign-check-refused', []],
    ['cancel', 0, 'send-cancelled', [ID]],
    ['cancel', 1, 'send-cancelled', [ID]],
  ] as const)('%s at signer %i: the late signature is dropped', async (act, at, code, releases) => {
    const { pay, send, a, b, held, released, ultraCombine, ultraSubmit } = holding(at);
    const paying = pay();
    await asked([a, b][at]);
    const combined = ultraCombine.mock.calls.length;
    if (act === 'end') send.end();
    else await send.cancel(ID);
    // At once, without waiting for the signer.
    expect((await paying).error).toMatchObject({ code });
    held.resolve('late');
    await turn();
    expect(released()).toEqual(releases);
    expect(ultraCombine).toHaveBeenCalledTimes(combined);
    expect(ultraSubmit).not.toHaveBeenCalled();
  });

  it('and while the user looks for the second device', async () => {
    for (const act of ['end', 'cancel'] as const) {
      const { pay, send, signers, released } = setup();
      const held = pending<MultisigSigner>();
      const next = signers.getMockImplementation() as (asked: MultisigSignProgress) => MultisigSigner;
      signers.mockImplementation((turned) => (turned.signatures === 1 ? held.promise : next(turned)) as never);
      const paying = pay();
      while (signers.mock.calls.length < 2) await turn();
      if (act === 'end') send.end();
      else await send.cancel(ID);
      expect((await paying).error).toMatchObject({ code: act === 'end' ? 'sign-check-refused' : 'send-cancelled' });
      held.reject(new Error('late'));
      await turn();
      expect(released()).toEqual(act === 'end' ? [] : [ID]);
    }
  });

  it('and while the second gate is open: the signed payment is dropped and nothing is released', async () => {
    const held = pending<WalletSubmitConfirmation>();
    const gate = jest.fn().mockResolvedValueOnce(PASSKEY()).mockReturnValueOnce(held.promise);
    const { pay, send, ultraSubmit, released } = setup({ confirmTransaction: gate });
    ultraSubmit.mockRejectedValueOnce(refusal('TransactionConfirmationInvalid'));
    const paying = pay();
    while (gate.mock.calls.length < 2) await turn();
    send.end();
    expect((await paying).error).toMatchObject({ code: 'sign-check-refused' });
    held.resolve(PASSKEY('2'));
    await turn();
    expect(ultraSubmit).toHaveBeenCalledTimes(1);
    expect(released()).toEqual([]);
  });

  it('and while combine waits for its next attempt', async () => {
    const { pay, send, ultraCombine, released } = setup({ submitBackoffMs: () => 1 });
    ultraCombine.mockImplementation(async () => {
      setTimeout(() => send.end(), 0);
      throw LOST();
    });
    expect((await pay()).error).toMatchObject({ code: 'sign-check-refused' });
    expect(ultraCombine).toHaveBeenCalledTimes(1);
    expect(released()).toEqual([]);
  });

  it('leaves a submit that started to its answer', async () => {
    const { pay, send, ultraSubmit, released } = setup();
    const answer = ultraSubmit.getMockImplementation() as typeof ultraSubmit;
    ultraSubmit.mockImplementationOnce(async (...args) => {
      send.end();
      await turn();
      return answer(...args);
    });
    expect((await pay()).value).toMatchObject({ txid });
    expect(released()).toEqual([]);
  });
});
