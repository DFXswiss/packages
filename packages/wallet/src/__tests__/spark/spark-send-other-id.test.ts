/**
 * A send is worked on under exactly the send id wallet-api created (or the device took up) for it: an answer of
 * wallet-api that names another send - of a renewal, a read or the confirmation of a leaf swap - is refused, so no
 * other send is ever confirmed or signed on the user's yes. Above all not one this device signed a package of before:
 * one send gets at most one signed package from this device. The attack: payment 1 signs send s-1 (the answer is lost);
 * payment 2, the same payee and amount, gets send s-2, and wallet-api answers a step of s-2 with the row of s-1.
 */
import type { WalletPaymentApproval, WalletTransactionConfirmation } from '@dfx.swiss/core';
import type { SparkTransactionConfirmer } from '../../index';
import { createDefaultKeyValueStore } from '../../util/kv-store';
import { transferLeaf } from './fake-signers';
import {
  flush,
  NOW,
  preparedSend,
  RECEIVER,
  SEND_1,
  SEND_2,
  startSession,
  swapSend,
  useFakeClock,
} from './session-harness';

useFakeClock();

const PAYMENT_1 = {
  destination: RECEIVER.address,
  scanned: RECEIVER.address,
  amountSats: 1005,
  clientRequestId: SEND_1.clientRequestId,
};
const PAYMENT_2 = { ...PAYMENT_1, clientRequestId: SEND_2.clientRequestId };

const lost = () => Object.assign(new Error('lost'), { statusCode: 0 });
const codeOf = (error: unknown) => (error as { code?: string } | undefined)?.code;
const mismatchOf = (error: unknown) => (error as { mismatch?: string } | undefined)?.mismatch;

function assertion(challengeId: string): WalletTransactionConfirmation {
  return {
    challengeId,
    response: { id: 'Y3JlZA', rawId: 'Y3JlZA', type: 'public-key', response: {}, clientExtensionResults: {} },
  };
}

/** The confirming click as an app writes it: `approve()` in the handler, then yes. */
const click = jest.fn((_prepared: unknown, approval: WalletPaymentApproval) => {
  approval.approve();
  return true;
});

/** The signed send s-1 of payment 1, as wallet-api answers it again: prepared, its package as before. */
const S1 = () => preparedSend(SEND_1, [transferLeaf('leaf-p')]);

/**
 * Payment 1 signs s-1 and the answer of its signature is lost; it then only follows s-1 (whose reads never answer).
 * `passkey`: wallet-api asks for the passkey (a gate that answers an assertion for every send).
 */
async function signedS1(passkey: boolean) {
  const gate = jest.fn(async () => ({
    expiresAt: Date.now() + 300_000,
    confirm: jest.fn(async () => assertion('challenge')),
  }));
  const harness = await startSession({
    session: {
      sendRecords: createDefaultKeyValueStore(),
      ...(passkey ? { confirmTransaction: gate as unknown as SparkTransactionConfirmer } : {}),
    },
  });
  harness.api.sparkCreateSend.mockResolvedValueOnce(S1());
  harness.api.sparkSignSend.mockRejectedValue(lost());
  harness.api.sparkSend.mockImplementation(() => new Promise(() => undefined));
  void harness.session.send(PAYMENT_1, click).catch(() => undefined);
  await flush();
  expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
  return harness;
}

type Harness = Awaited<ReturnType<typeof signedS1>>;

/** Runs payment 2 to its end (or until it waits); answers its error. */
async function payment2(harness: Harness) {
  const state: { error?: unknown } = {};
  void harness.session.send(PAYMENT_2, click).catch((error: unknown) => (state.error = error));
  for (let i = 0; i < 6; i++) {
    await flush();
    await jest.advanceTimersByTimeAsync(1_000);
  }
  await flush();
  return state;
}

/** Nothing of s-1 is confirmed, signed or posted a second time, and payment 2 ends refused for another send id. */
function refused(harness: Harness, state: { error?: unknown }) {
  expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
  expect(codeOf(state.error)).toBe('spark-send-mismatch');
  expect(mismatchOf(state.error)).toBe('send');
  expect(harness.api.sparkConfirmSend.mock.calls.filter(([id]) => id === 's-1').length).toBeLessThanOrEqual(1);
}

describe.each([
  ['passkey off', false],
  ['passkey on', true],
])('a step of payment 2 answered with the signed send s-1 (%s)', (_label, passkey) => {
  // The reviewer's reproduction. Red on 6e802f73: the renewal of s-2 answered s-1, the device took it as the send of
  // payment 2, asked the user and signed and posted a second package of s-1 on payment 2's yes.
  it('refuses a renewal that answers another send id', async () => {
    const harness = await signedS1(passkey);
    harness.api.sparkCreateSend.mockResolvedValueOnce(
      preparedSend(SEND_2, [transferLeaf('leaf-q')], { expiresAt: new Date(NOW - 1).toISOString() }),
    );
    harness.api.sparkRenewSend.mockResolvedValue(S1());
    harness.api.sparkRefuseSend.mockResolvedValue({ ...S1(), id: 's-2', status: 'refused' });
    const state = await payment2(harness);
    expect(harness.api.sparkRenewSend).toHaveBeenCalledWith('s-2', 'tok');
    refused(harness, state);
    await harness.session.disconnect();
  });

  it('refuses a read that answers another send id', async () => {
    const harness = await signedS1(passkey);
    harness.api.sparkCreateSend.mockResolvedValueOnce({
      ...preparedSend(SEND_2, []),
      status: 'requested',
      package: null,
    });
    harness.api.sparkSend.mockImplementation((id: string) =>
      id === 's-2' ? Promise.resolve(S1()) : new Promise(() => undefined),
    );
    const state = await payment2(harness);
    const query = { waitSeconds: 20, knownStatus: 'requested' };
    expect(harness.api.sparkSend).toHaveBeenCalledWith('s-2', 'tok', query, expect.anything());
    refused(harness, state);
    await harness.session.disconnect();
  });

  it('refuses the confirmation of a leaf swap that answers another send id', async () => {
    const harness = await signedS1(passkey);
    harness.api.sparkCreateSend.mockResolvedValueOnce(swapSend(SEND_2, 1000));
    harness.api.sparkConfirmSend.mockImplementation(async (id: string) => (id === 's-2' ? S1() : undefined));
    harness.api.sparkRefuseSend.mockResolvedValue({ ...S1(), id: 's-2', status: 'refused' });
    const state = await payment2(harness);
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledWith('s-2', expect.anything(), 'tok');
    refused(harness, state);
    await harness.session.disconnect();
  });
});

describe('the yes of a send is used up by its signed package', () => {
  it('signs no second package of a send whose package this device signed, also when it is taken up again', async () => {
    const harness = await signedS1(false);
    // wallet-api answers payment 2's create with s-1 itself: the signed send is refused before it is confirmed again.
    harness.api.sparkCreateSend.mockResolvedValueOnce(S1());
    const state = await payment2(harness);
    expect(codeOf(state.error)).toBe('spark-send-signed');
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    // s-1 stays bound for the FROST shares of its refunds, and is not refused at wallet-api.
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});
