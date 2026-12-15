import type { WalletApi, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { RP_IDS } from '../config/environment';
import { KeyRing } from '../derivation/keyring';
import { BitcoinSend, BitcoinSubmitError, WalletApiAuth, type TransactionConfirmer } from '../index';
import type { PasskeyCeremonies } from '../passkey/ceremonies';
import type { PreparedBitcoinCancel, PreparedBitcoinSend } from '../session/bitcoin-send';
import type { SignedBitcoinTransaction } from '../signing/bitcoin-psbt';

// The passkey confirmation of a transaction (wallet-api feature transactionPasskeyConfirmation): BitcoinSend runs the
// gate after the review and before it signs, signs nothing without it, releases the prepared payment when it fails, and
// sends its answer with every submit of the same payment; WalletApiAuth makes the ceremony bound to the payment.

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PREPARE_ID = '77777777-7777-4777-8777-777777777777';
const TXID = 'ab'.repeat(32);
const SIGNED: SignedBitcoinTransaction = { hex: '00', txid: TXID } as SignedBitcoinTransaction;
const CONFIRMATION: WalletTransactionConfirmation = {
  challengeId: 'challenge-id',
  response: { id: 'c', rawId: 'c', type: 'public-key' } as unknown as WalletTransactionConfirmation['response'],
};

function prepared(): PreparedBitcoinSend {
  return {
    blockchain: 'BitcoinRegtest',
    prepare: { prepareId: PREPARE_ID, expiresAt: '2026-11-28T00:10:00.000Z', psbt: 'cHNidA==', txid: TXID },
  } as unknown as PreparedBitcoinSend;
}

function fakeApi() {
  return {
    bitcoinSubmit: jest.fn(async () => ({ txid: TXID, prepareId: PREPARE_ID, alreadySubmitted: false })),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
  };
}

/** A BitcoinSend whose prepare, prepareCancel and sign are stand-ins, so only the order of the flow is under test. */
function setup(gate?: TransactionConfirmer) {
  const api = fakeApi();
  const order: string[] = [];
  const send = new BitcoinSend({
    api: api as unknown as WalletApi,
    keys: KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'stg' }),
    token: 'session',
    now: () => Date.parse('2026-11-28T00:00:00.000Z'),
    submitBackoffMs: () => 0,
    ...(gate
      ? {
          confirmTransaction: async (payment) => {
            order.push('gate');
            return gate(payment);
          },
        }
      : {}),
  });
  jest.spyOn(send, 'prepare').mockImplementation(async () => prepared());
  jest.spyOn(send, 'prepareCancel').mockImplementation(async () => prepared() as unknown as PreparedBitcoinCancel);
  const sign = jest.spyOn(send, 'sign').mockImplementation(() => {
    order.push('sign');
    return SIGNED;
  });
  const confirm = jest.fn(async () => {
    order.push('review');
    return true;
  });
  return { api, send, sign, confirm, order };
}

const PARAMS = { addresses: ['a'], changeAddress: 'c', destination: 'd', amount: 1000 };

describe('BitcoinSend with a passkey gate', () => {
  it('runs the gate after the review and before the signature, and sends its confirmation (payment and cancellation)', async () => {
    for (const flow of ['send', 'cancel'] as const) {
      const gate = jest.fn(async () => CONFIRMATION);
      const { api, send, confirm, order } = setup(gate);
      if (flow === 'send') await send.send(PARAMS, confirm);
      else await send.cancelPayment('f'.repeat(64), confirm);
      expect(order).toEqual(['review', 'gate', 'sign']);
      expect(gate).toHaveBeenCalledWith(prepared());
      expect(api.bitcoinSubmit).toHaveBeenCalledWith(
        'BitcoinRegtest',
        { prepareId: PREPARE_ID, transactionHex: '00', confirmation: CONFIRMATION },
        'session',
      );
      expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
    }
  });

  it('signs nothing and releases the prepared payment when the gate fails or is cancelled', async () => {
    for (const flow of ['send', 'cancel'] as const) {
      const cancelled = Object.assign(new Error('The operation either timed out or was not allowed.'), {
        name: 'NotAllowedError',
      });
      const { api, send, sign, confirm } = setup(async () => Promise.reject(cancelled));
      const run = flow === 'send' ? send.send(PARAMS, confirm) : send.cancelPayment('f'.repeat(64), confirm);
      await expect(run).rejects.toBe(cancelled);
      expect(sign).not.toHaveBeenCalled();
      expect(api.bitcoinSubmit).not.toHaveBeenCalled();
      expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'session');
    }
  });

  it('does not ask the gate for a declined review', async () => {
    const gate = jest.fn(async () => CONFIRMATION);
    const { send, sign } = setup(gate);
    await expect(send.send(PARAMS, async () => false)).rejects.toMatchObject({ code: 'send-cancelled' });
    expect(gate).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it('sends no confirmation when the gate answers none (wallet-api feature off) or there is no gate', async () => {
    for (const gate of [async () => undefined, undefined]) {
      const { api, send, confirm } = setup(gate);
      await send.send(PARAMS, confirm);
      expect(api.bitcoinSubmit).toHaveBeenCalledWith(
        'BitcoinRegtest',
        { prepareId: PREPARE_ID, transactionHex: '00' },
        'session',
      );
    }
    expect(await setup().send.transactionConfirmation(prepared())).toBeUndefined();
  });

  it('keeps the confirmation for a retry after an unknown outcome, which asks no second ceremony', async () => {
    const gate = jest.fn(async () => CONFIRMATION);
    const { api, send, confirm } = setup(gate);
    api.bitcoinSubmit.mockRejectedValue(new ApiException(0, 'network', 'network'));
    const error = (await send.send(PARAMS, confirm).catch((caught: unknown) => caught)) as BitcoinSubmitError;
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error).toMatchObject({ code: 'submit-unknown', confirmation: CONFIRMATION });
    // Every attempt sent the same confirmation.
    for (const call of api.bitcoinSubmit.mock.calls as unknown[][]) {
      expect(call[1]).toMatchObject({ confirmation: CONFIRMATION });
    }

    // Resumed with a new instance, as after a reload: submit() of the kept payment, no gate.
    const again = setup(gate);
    await again.send.submit(error.prepared, error.signed, { outcomeUnknown: true, confirmation: error.confirmation });
    expect(gate).toHaveBeenCalledTimes(1);
    expect(again.api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: PREPARE_ID, transactionHex: '00', confirmation: CONFIRMATION },
      'session',
    );
  });

  it('releases the prepared payment when wallet-api refuses its confirmation: nothing was queued', async () => {
    for (const code of ['TransactionConfirmationRequired', 'TransactionConfirmationInvalid']) {
      const { api, send } = setup();
      api.bitcoinSubmit.mockRejectedValueOnce(
        new ApiException(code.endsWith('Required') ? 403 : 400, 'x', code, undefined, false, undefined, 'No.'),
      );
      await expect(send.submit(prepared(), SIGNED, { confirmation: CONFIRMATION })).rejects.toMatchObject({
        code: 'submit-refused',
        refusal: { code },
      });
      expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'session');
    }
    // Any other final refusal is the payment's stored outcome and releases nothing here.
    const { api, send } = setup();
    api.bitcoinSubmit.mockRejectedValueOnce(
      new ApiException(410, 'x', 'PrepareExpired', undefined, false, undefined, 'Expired.'),
    );
    await expect(send.submit(prepared(), SIGNED)).rejects.toMatchObject({ code: 'submit-refused' });
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('keeps the confirmation with every kind of submit failure', async () => {
    const cases: [unknown, string][] = [
      [
        new ApiException(403, 'x', 'TransactionConfirmationRequired', undefined, false, undefined, 'Confirm.'),
        'submit-refused',
      ],
      [new ApiException(409, 'x', 'PaymentUnresolved', undefined, true, undefined, 'Wait.'), 'submit-refused'],
      [new ApiException(400, 'x', 'BadRequest'), 'submit-refused'],
    ];
    for (const [rejection, code] of cases) {
      const { api, send } = setup();
      api.bitcoinSubmit.mockRejectedValueOnce(rejection);
      await expect(send.submit(prepared(), SIGNED, { confirmation: CONFIRMATION })).rejects.toMatchObject({
        code,
        confirmation: CONFIRMATION,
      });
    }
    const { api, send } = setup();
    api.bitcoinSubmit.mockResolvedValueOnce({ txid: 'cd'.repeat(32), prepareId: PREPARE_ID, alreadySubmitted: false });
    await expect(send.submit(prepared(), SIGNED, { confirmation: CONFIRMATION })).rejects.toMatchObject({
      code: 'submit-unknown',
      confirmation: CONFIRMATION,
    });
    const later = setup();
    later.api.bitcoinSubmit.mockRejectedValueOnce(new ApiException(400, 'x', 'BadRequest'));
    await expect(
      later.send.submit(prepared(), SIGNED, { outcomeUnknown: true, confirmation: CONFIRMATION }),
    ).rejects.toMatchObject({ code: 'submit-unknown', confirmation: CONFIRMATION });
  });
});

describe('BitcoinSend signs nothing without the gate', () => {
  const KEYS = () => KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'stg' });

  function gated(gate: TransactionConfirmer = async () => CONFIRMATION, signer?: { signPsbt: jest.Mock }) {
    const api = fakeApi();
    const send = new BitcoinSend({
      api: api as unknown as WalletApi,
      ...(signer ? { account: KEYS(), signer } : { keys: KEYS() }),
      token: 'session',
      confirmTransaction: gate,
    } as ConstructorParameters<typeof BitcoinSend>[0]);
    return { api, send };
  }

  // The stand-in PSBT is no transaction: an attempt that passed the gate check fails later, with another code.
  const codeOf = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return (error as { code?: string }).code ?? 'other';
    }
    return 'signed';
  };

  it('refuses to sign a payment the gate did not confirm, and signs a confirmed one once', async () => {
    const { send } = gated();
    expect(codeOf(() => send.sign(prepared()))).toBe('confirmation-required');
    await send.transactionConfirmation(prepared());
    expect(codeOf(() => send.sign(prepared()))).not.toBe('confirmation-required');
    // One signature per ceremony: the success was taken by the attempt above.
    expect(codeOf(() => send.sign(prepared()))).toBe('confirmation-required');
  });

  it('binds the success to the prepareId and the txid of the confirmed payment', async () => {
    const { send } = gated();
    await send.transactionConfirmation(prepared());
    const other = prepared();
    other.prepare = { ...other.prepare, prepareId: '88888888-8888-4888-8888-888888888888' };
    expect(codeOf(() => send.sign(other))).toBe('confirmation-required');
    const changed = prepared();
    changed.prepare = { ...changed.prepare, txid: 'cd'.repeat(32) };
    expect(codeOf(() => send.sign(changed))).toBe('confirmation-required');
  });

  it('signs nothing after a failed or cancelled gate, also when sign is called directly', async () => {
    const cancelled = Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
    const { api, send } = gated(async () => Promise.reject(cancelled));
    await expect(send.transactionConfirmation(prepared())).rejects.toBe(cancelled);
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'session');
    expect(codeOf(() => send.sign(prepared()))).toBe('confirmation-required');
  });

  it('counts a confirmation of this device alone (the gate answers none) as the gate success', async () => {
    const { send } = gated(async () => undefined);
    await expect(send.transactionConfirmation(prepared())).resolves.toBeUndefined();
    expect(codeOf(() => send.sign(prepared()))).not.toBe('confirmation-required');
  });

  it('asks no signer before the gate succeeded (signAsync with a signer)', async () => {
    const signer = { signPsbt: jest.fn() };
    const { send } = gated(undefined, signer);
    await expect(send.signAsync(prepared())).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(signer.signPsbt).not.toHaveBeenCalled();
    await send.transactionConfirmation(prepared());
    const error = (await send.signAsync(prepared()).catch((caught: unknown) => caught)) as { code?: string };
    expect(error.code).not.toBe('confirmation-required');
    await expect(send.signAsync(prepared())).rejects.toMatchObject({ code: 'confirmation-required' });
  });

  it('checks nothing without a gate', () => {
    const send = new BitcoinSend({ api: fakeApi() as unknown as WalletApi, keys: KEYS(), token: 'session' });
    expect(codeOf(() => send.sign(prepared()))).not.toBe('confirmation-required');
  });
});

describe('WalletApiAuth passkey confirmation of a payment', () => {
  const CREDENTIAL = new Uint8Array([9, 9, 9]);
  const assertion = {
    credentialId: CREDENTIAL,
    assertion: { id: 'CQkJ', rawId: 'CQkJ', type: 'public-key', response: {}, clientExtensionResults: {} },
    prfOutput: new Uint8Array(32).fill(1),
    prfSecond: new Uint8Array(32).fill(2),
  };

  function auth(answer = assertion) {
    const api = {
      bitcoinConfirmBegin: jest.fn(async () => ({
        challenge: 'Q'.repeat(86),
        challengeId: 'challenge-id',
        rpId: RP_IDS.stg,
        allowCredentials: [{ id: 'CQkJ', type: 'public-key' }],
        prepareId: PREPARE_ID,
        txid: TXID,
      })),
    };
    const ceremonies = { rpId: RP_IDS.stg, assert: jest.fn(async () => ({ ...answer })) };
    const flow = new WalletApiAuth({
      api: api as unknown as WalletApi,
      ceremonies: ceremonies as unknown as PasskeyCeremonies,
      env: 'stg',
    });
    return { api, ceremonies, flow };
  }

  it('begins the confirmation of exactly this payment and answers the assertion of the session passkey', async () => {
    const prfOutput = new Uint8Array(32).fill(1);
    const { api, ceremonies, flow } = auth({ ...assertion, prfOutput });
    await expect(
      flow.transactionConfirmation('session', { blockchain: 'BitcoinRegtest', prepareId: PREPARE_ID }, CREDENTIAL),
    ).resolves.toEqual({ challengeId: 'challenge-id', response: assertion.assertion });
    expect(api.bitcoinConfirmBegin).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'session');
    expect(ceremonies.assert).toHaveBeenCalledWith({
      challenge: expect.any(Uint8Array),
      credentialId: CREDENTIAL,
      continueCeremony: true,
    });
    expect((ceremonies.assert.mock.calls[0] as unknown as [{ challenge: Uint8Array }])[0].challenge).toHaveLength(64);
    // No PRF output survives the ceremony: the confirmation opens no secret.
    expect(prfOutput).toEqual(new Uint8Array(32));
  });

  it('passes the refusal of the begin on (403 WalletFeatureDisabled while the feature is off) without a ceremony', async () => {
    const { api, ceremonies, flow } = auth();
    const off = new ApiException(403, 'x', 'WalletFeatureDisabled');
    api.bitcoinConfirmBegin.mockRejectedValueOnce(off);
    await expect(
      flow.transactionConfirmation('session', { blockchain: 'BitcoinRegtest', prepareId: PREPARE_ID }),
    ).rejects.toBe(off);
    expect(ceremonies.assert).not.toHaveBeenCalled();
  });

  it('confirms on this device alone with a random challenge, pinned to the session passkey, and wipes PRF output', async () => {
    const answer = { ...assertion, prfOutput: new Uint8Array(32).fill(3), prfSecond: new Uint8Array(32).fill(4) };
    const { ceremonies, flow } = auth(answer);
    ceremonies.assert.mockImplementation(async () => answer);
    await expect(flow.deviceConfirmation(CREDENTIAL)).resolves.toBeUndefined();
    const input = (
      ceremonies.assert.mock.calls[0] as unknown as [{ challenge: Uint8Array; credentialId?: Uint8Array }]
    )[0];
    expect(input).toMatchObject({ credentialId: CREDENTIAL, continueCeremony: true });
    expect(input.challenge).toHaveLength(32);
    expect(answer.prfOutput).toEqual(new Uint8Array(32));
    expect(answer.prfSecond).toEqual(new Uint8Array(32));

    await expect(flow.deviceConfirmation()).resolves.toBeUndefined();
    ceremonies.assert.mockImplementation(async () => ({ ...assertion, credentialId: new Uint8Array([7]) }));
    await expect(flow.deviceConfirmation(CREDENTIAL)).rejects.toMatchObject({ code: 'credential-mismatch' });
  });
});
