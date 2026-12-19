/**
 * The scanned destination inside the signer: a send that names the scanned text (`scanned`) pays only what the device
 * reads there itself. wallet-api's destination answer is the party under suspicion: the request carries what it named
 * (`destination`, `amountSats`, as `sendDestination` of the app builds it), the session and its checks are the real ones.
 */
import fixture from '../fixtures/derivation-v1.json';
import { transferLeaf } from './fake-signers';
import { BOLT11_DONATION } from './bolt11-vectors';
import { encodeLnurl, LINK } from './lnurl-vectors';
import { flush, preparedSend, RECEIVER, SEND_1, startSession, useFakeClock } from './session-harness';

useFakeClock();

const SPARK_A = fixture.vectors[0].spark.address;
const SPARK_B = RECEIVER.address;
const BTC = 'bc1qqk2fea3uc4egh7y4uwlrcvm5szefwncl7qmdeh';

async function send(request: Record<string, unknown>) {
  const harness = await startSession();
  harness.api.sparkCreateSend.mockResolvedValue(preparedSend(SEND_1, [transferLeaf('leaf-p')]));
  harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
  const confirm = jest.fn(() => true);
  const state: { error?: unknown } = {};
  void harness.session
    .send({ clientRequestId: SEND_1.clientRequestId, ...request }, confirm)
    .catch((error: unknown) => (state.error = error));
  await flush();
  return { harness, confirm, state };
}

const mismatch = (error: unknown) => (error as { mismatch?: string } | undefined)?.mismatch;

describe('the device pays the destination that was scanned, not the one wallet-api names', () => {
  it('pays the scanned Spark address that wallet-api names, and signs it', async () => {
    const { harness, confirm, state } = await send({ destination: SPARK_B, amountSats: 1005, scanned: SPARK_B });
    expect(state.error).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  // The reviewer's attacks. Red on 40a10dff, where the device signed what wallet-api named.
  it.each([
    [
      'scanned Spark address A, wallet-api names B',
      { destination: SPARK_B, amountSats: 1005, scanned: SPARK_A },
      'destination',
    ],
    [
      'scanned Lightning address, wallet-api names its own invoice',
      { destination: BOLT11_DONATION, amountSats: 1005, scanned: 'alice@pay.example.com' },
      'kind',
    ],
    [
      'scanned LNURL of the DFX API, wallet-api names its own invoice',
      { destination: BOLT11_DONATION, amountSats: 1005, scanned: encodeLnurl(LINK) },
      'kind',
    ],
    [
      'scanned Bitcoin address, wallet-api names a Spark address',
      { destination: SPARK_B, amountSats: 1005, scanned: BTC },
      'kind',
    ],
    [
      'scanned BIP-21 URI with an amount, wallet-api names another amount',
      { destination: SPARK_B, amountSats: 9999, scanned: `bitcoin:${BTC}?amount=0.00001005&lightning=${SPARK_B}` },
      'amount',
    ],
    [
      'scanned BIP-21 URI, wallet-api names another Lightning destination',
      { destination: SPARK_B, amountSats: 1005, scanned: `bitcoin:${BTC}?lightning=${SPARK_A}` },
      'destination',
    ],
  ])('refuses before anything is created: %s', async (_name, request, expected) => {
    const { harness, confirm, state } = await send(request);
    expect((state.error as { code?: string }).code).toBe('spark-destination-mismatch');
    expect(mismatch(state.error)).toBe(expected);
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('pays the Spark address of a scanned BIP-21 URI with exactly its amount', async () => {
    const { harness, state } = await send({
      destination: SPARK_B,
      amountSats: 1005,
      scanned: `bitcoin:${BTC}?amount=0.00001005&lightning=${SPARK_B}`,
    });
    expect(state.error).toBeUndefined();
    expect(harness.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });
});
