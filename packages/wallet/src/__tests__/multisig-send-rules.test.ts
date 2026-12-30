import type { WalletSubmitConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { MultisigSend } from '../index';
import type { MultisigSigner, PreparedMultisigSend, SignedMultisigTransaction } from '../index';
import { signedMultisigPsbt, multisigSignatures } from '../signing/multisig-psbt';
import { GATE, NOW } from './hardware/fixtures';
import { once } from './helpers/once';
import { reachable } from './helpers/reachable';
import { spoil } from './helpers/spoil';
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
  signedBy,
  WALLET,
} from './multisig-fixtures';

// The rules `MultisigSend` shares with `BitcoinSend` (`payment-runs.ts`), over every step of a multisig payment: an end
// or a cancel at any moment stops everything after it, nothing the code of the caller changes counts, an answer is read
// once, and the instance keeps no signature.

// The sweeps sign and check every payment for real.
jest.setTimeout(120_000);

const PREPARE = multisigPrepare();
const { preparedId: ID, txid } = PREPARE;
const PASSKEY = { challengeId: 'c', response: { id: 'c' } } as unknown as WalletSubmitConfirmation;
const SIGNATURES = [DEVICE_A, DEVICE_B].flatMap((key) => signaturesOf(signedBy(key as never, PREPARE.psbt)));
const BOTH = signedMultisigPsbt(
  WALLET,
  PREPARE.psbt,
  ([DEVICE_A, DEVICE_B] as const).map((name) =>
    multisigSignatures(WALLET, keyOf(name), PREPARE.psbt, signedBy(name, PREPARE.psbt)),
  ),
);
const SIGNED: SignedMultisigTransaction = { psbt: BOTH, txid, signedBy: [DEVICE_A, DEVICE_B] };
const PAYMENT = {
  blockchain: 'BitcoinRegtest',
  descriptor: DESCRIPTOR,
  prepare: PREPARE,
} as unknown as PreparedMultisigSend;
const LOST = () => new ApiException(0, 'network', 'network');
const refusal = (code: string) => new ApiException(403, 'x', code, undefined, false, undefined, 'Refused.');

interface Outcome {
  value?: unknown;
  error?: { code?: string; message: string };
}
const outcome = (call: () => unknown): Promise<Outcome> =>
  (async () => call())().then(
    (value) => ({ value }),
    (error: Outcome['error']) => ({ error }),
  );
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * `values` with every field as a getter and every function wrapped, each of which tells `hit` before it runs. wallet-api
 * works with what it was sent, whatever `hit` does to the arguments then.
 */
function probe<T extends object>(values: T, name: string, hit: (what: string, args?: unknown[]) => void): T {
  const type = {};
  for (const [key, value] of Object.entries(values)) {
    const call = (...args: unknown[]) => {
      const sent = name === 'api' ? structuredClone(args) : args;
      hit(`${name}.${key}()`, args);
      return value(...sent);
    };
    Object.defineProperty(type, key, {
      get: () => {
        hit(`${name}.${key}`);
        return typeof value === 'function' ? call : value;
      },
    });
  }
  return Object.create(type);
}

type Flow = 'send' | 'confirmAndSubmit';
/** What the caller and wallet-api are asked for: none of it may follow an end or a cancel. */
const EFFECTS = [
  ...['api.bitcoinFees()', 'api.ultraPrepare()', 'api.ultraCombine()', 'api.ultraSubmit()'],
  ...['confirm()', 'gate()', 'beforeSign()', 'signers()'],
  ...['signer.multisigKey()', 'signer.register()', 'signer.signPsbt()'],
];

/** One payment whose every contact with the outside tells `on`. */
function run(flow: Flow, on: (what: string, args: unknown[], context: { send: Send }) => void) {
  const wallet = fakeUltraApi(PREPARE);
  // Every way round: a lost combine, and a first confirmation wallet-api refuses.
  wallet.ultraCombine.mockRejectedValueOnce(LOST());
  if (flow === 'send') wallet.ultraSubmit.mockRejectedValueOnce(refusal('TransactionConfirmationInvalid'));
  const log: string[] = [];
  const hit = (what: string, args: unknown[] = []) => {
    log.push(what);
    on(what, args, { send });
  };
  const { ultraPrepare, ultraCombine, ultraSubmit, bitcoinFees, bitcoinCancelPrepare } = wallet;
  const asked = probe({ ultraPrepare, ultraCombine, ultraSubmit, bitcoinFees }, 'api', hit);
  const api = Object.defineProperty(asked, 'bitcoinCancelPrepare', { value: bitcoinCancelPrepare });
  const send: Send = new MultisigSend<WalletSubmitConfirmation>({
    api: api as never,
    bitcoinNetwork: 'regtest',
    gate: GATE,
    now: () => (hit('now()'), NOW()),
    submitBackoffMs: () => (hit('submitBackoffMs()'), 0),
    confirmTransaction: async (...args) => (hit('gate()', args), PASSKEY),
    beforeSign: async (...args) => (hit('beforeSign()', args), true),
  });
  const devices = [fakeSigner(DEVICE_A), fakeSigner(DEVICE_B)].map((device) => probe(device, 'signer', hit));
  const signers = (...args: unknown[]) => {
    hit('signers()', args);
    return devices.shift() as unknown as MultisigSigner;
  };
  const { feeRateSatPerVb: _rate, wallet: view, ...rest } = PARAMS;
  const params = probe({ ...rest, wallet: probe(view, 'wallet', hit) }, 'params', hit);
  const call = () =>
    flow === 'send'
      ? send.send(params, (...args) => (hit('confirm()', args), true), signers)
      : send.confirmAndSubmit(
          probe({ ...PAYMENT, prepare: probe(PREPARE, 'prepare', hit) }, 'prepared', hit),
          probe(SIGNED, 'signed', hit),
        );
  const released = () => bitcoinCancelPrepare.mock.calls.map((given) => given[1]);
  return { ...wallet, send, log, call, released };
}
type Send = MultisigSend<WalletSubmitConfirmation>;

describe.each(['send', 'confirmAndSubmit'] as const)('A. %s, stopped between any two steps', (flow) => {
  it.each(['end', 'cancel'] as const)('does nothing after an %s', async (act) => {
    const seen = new Set<string>();
    for (let at = 1; ; at++) {
      let hits = 0;
      let stopped: { what: string; from: number; before: string[] } | undefined;
      const context = run(flow, (what, _args, { send }) => {
        if (++hits !== at) return;
        stopped = { what, from: context.log.length, before: [...context.log] };
        if (act === 'end') send.end();
        else void send.cancel(ID);
      });
      const { value, error } = await outcome(context.call);
      for (let i = 0; i < 3; i++) await turn();
      expect(reachable(context.send, SIGNATURES)).toEqual([]);
      if (!stopped) {
        expect(value).toMatchObject({ txid });
        break;
      }
      const { what, from, before } = stopped;
      seen.add(what);
      const where = `${act} at ${what} (${at})`;
      // Nobody can name the id of a payment that is not prepared yet: such a cancel ends it as soon as it is.
      const early = act === 'cancel' && flow === 'send' && !before.includes('api.ultraPrepare()');
      const effects = context.log.slice(from).filter((entry) => EFFECTS.includes(entry));
      const none = early ? effects.filter((entry) => !/bitcoinFees|ultraPrepare/.test(entry)) : effects;
      expect([where, none]).toEqual([where, []]);
      if (what === 'api.ultraSubmit()') {
        // Its answer says how the payment ended; the refused one asks for no second confirmation.
        const refused = flow === 'send' && context.ultraSubmit.mock.calls.length === 1;
        if (refused) expect([where, error?.code]).toEqual([where, 'submit-refused']);
        else expect([where, value]).toEqual([where, expect.objectContaining({ txid })]);
      } else {
        expect([where, error?.code]).toEqual([where, act === 'end' ? 'sign-check-refused' : 'send-cancelled']);
      }
      if (act === 'cancel') {
        expect([where, context.released()]).toEqual([where, [ID]]);
        continue;
      }
      // Prepared, and without a signature: released once. With one it stays prepared.
      const prepared = before.includes('api.ultraPrepare()');
      const signed = flow === 'confirmAndSubmit' || before.includes('api.ultraCombine');
      expect([where, context.released()]).toEqual([where, prepared && !signed ? [ID] : []]);
    }
    const expected =
      flow === 'send' ? [...EFFECTS, 'params.wallet', 'wallet.descriptor', 'now()'] : ['gate()', 'signed.psbt'];
    expect([...seen]).toEqual(expect.arrayContaining([...expected, 'api.ultraSubmit']));
  });
});

describe('B. what the code of the caller changes', () => {
  const SITES = EFFECTS.filter((name) => name !== 'confirm()' && name !== 'api.bitcoinFees()');

  it.each(SITES)('counts for nothing: %s', async (site) => {
    const requests: string[] = [];
    const text = (value: unknown) =>
      JSON.stringify(value, (_name, inner) => (typeof inner === 'bigint' ? inner.toString() : inner));
    let spoiled = 0;
    const context = run('send', (what, args) => {
      if (what === 'api.ultraSubmit()') requests.push(text(args));
      if (what !== site) return;
      spoiled++;
      for (const one of args) spoil(one, 'another');
    });
    const { value, error } = await outcome(context.call);
    expect(error).toBeUndefined();
    expect(spoiled).toBeGreaterThan(0);
    expect(value).toMatchObject({
      txid,
      prepared: { prepare: PREPARE, descriptor: DESCRIPTOR, request: { destination: PARAMS.destination } },
      signed: { txid, signedBy: [DEVICE_A, DEVICE_B] },
    });
    const { psbt } = (value as { signed: SignedMultisigTransaction }).signed;
    expect(signaturesOf(psbt).sort()).toEqual([...SIGNATURES].sort());
    const request = text(['BitcoinRegtest', { preparedId: ID, psbt, confirmation: PASSKEY }, undefined]);
    expect(requests).toEqual([request, request]);
    expect(context.released()).toEqual([]);
  });

  it('counts for nothing in the review but to refuse', async () => {
    const { send, released } = run('send', () => undefined);
    const confirm = (prepared: PreparedMultisigSend) => {
      spoil(prepared, 'another');
      prepared.prepare = { ...PREPARE, txid: 'x' };
      return true;
    };
    const { error } = await outcome(() => send.send(PARAMS, confirm, () => fakeSigner(DEVICE_A)));
    expect(error).toMatchObject({ code: 'prepare-changed' });
    expect(released()).toEqual([ID]);
  });
});

describe('every answer of wallet-api', () => {
  it('is read once', async () => {
    const { api, ultraPrepare, ultraCombine, ultraSubmit } = fakeUltraApi(PREPARE);
    ultraPrepare.mockImplementation(async () => once(PREPARE));
    for (const call of [ultraCombine, ultraSubmit] as jest.Mock[]) {
      const answer = call.getMockImplementation() as (...args: unknown[]) => Promise<object>;
      call.mockImplementation(async (...args: unknown[]) => once(await answer(...args)));
    }
    const send = new MultisigSend({ api, bitcoinNetwork: 'regtest', gate: GATE, now: NOW });
    const devices = [fakeSigner(DEVICE_A), fakeSigner(DEVICE_B)];
    await expect(
      send.send(
        PARAMS,
        () => true,
        ({ signatures }) => devices[signatures],
      ),
    ).resolves.toMatchObject({ txid });
  });
});

describe('C. a payment has one owner', () => {
  it('a later confirmAndSubmit takes it over, and the older call releases nothing', async () => {
    const { api, bitcoinCancelPrepare, ultraSubmit } = fakeUltraApi(PREPARE);
    const send = new MultisigSend({ api, bitcoinNetwork: 'regtest', gate: GATE, now: NOW });
    let later: Promise<Outcome> | undefined;
    const older = await outcome(() =>
      send.send(
        PARAMS,
        () => true,
        () => {
          later = outcome(() => send.confirmAndSubmit(PAYMENT, SIGNED));
          return fakeSigner(DEVICE_A);
        },
      ),
    );
    expect(older.error).toMatchObject({ code: expect.stringMatching(/^(send-cancelled|submit-unknown)$/) });
    expect((await later)?.value).toMatchObject({ txid });
    expect(ultraSubmit).toHaveBeenCalledTimes(1);
    expect(bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('nothing is said to be unsent after a submit without an answer', async () => {
    const { api, bitcoinCancelPrepare, ultraSubmit } = fakeUltraApi(PREPARE);
    const send = new MultisigSend({ api, bitcoinNetwork: 'regtest', gate: GATE, now: NOW, submitAttempts: 1 });
    ultraSubmit.mockRejectedValueOnce(LOST());
    expect((await outcome(() => send.submit(PAYMENT, SIGNED))).error).toMatchObject({ code: 'submit-unknown' });
    // wallet-api answers the same prepare again, and the user declines it.
    const { error } = await outcome(() =>
      send.send(
        PARAMS,
        () => false,
        () => fakeSigner(DEVICE_A),
      ),
    );
    expect(error).toMatchObject({ code: 'submit-unknown', message: expect.stringMatching(/may have been submitted/) });
    expect(bitcoinCancelPrepare).not.toHaveBeenCalled();
  });
});
