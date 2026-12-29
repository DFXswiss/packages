import type { WalletBitcoinPrepare } from '@dfx.swiss/core';
import { BitcoinSend, KeyRingPsbtSigner } from '../index';
import { ACCOUNT, NOW, RING, SEND_PARAMS, fakeWalletApi, ownChangeAnswer, prepareAnswer } from './hardware/fixtures';
import { once } from './helpers/once';

// What `BitcoinSend` takes from an answer of wallet-api: one reading, which is checked, shown, signed and sent. An
// adapter whose fields answer something else the next time changes nothing after the check.

const { wallet: _wallet, ...PAYMENT } = SEND_PARAMS;
const OWN = [0, 1].map((index) => RING.bitcoinAddress(0, index).address);
const SIGNING = {
  keys: {
    by: { keys: RING },
    params: { ...PAYMENT, addresses: OWN, changeAddress: RING.bitcoinAddress(1, 0).address },
  },
  signer: { by: { account: ACCOUNT, signer: new KeyRingPsbtSigner(RING) }, params: SEND_PARAMS },
};
const caught = (run: Promise<unknown>) => run.then(() => undefined).catch((error: unknown) => error);

describe.each(['keys', 'signer'] as const)('an answer of wallet-api to a payment signed by the %s', (signing) => {
  const { by, params } = SIGNING[signing];
  const setup = (answer: WalletBitcoinPrepare) => {
    const wallet = fakeWalletApi(answer);
    const options = { api: wallet.api, now: NOW, submitBackoffMs: () => 0, ...by };
    const send = new BitcoinSend(options as ConstructorParameters<typeof BitcoinSend>[0]);
    return { ...wallet, send, pay: () => send.send(params as typeof SEND_PARAMS, () => true) };
  };

  it('is read once, and keeps what this package does not know', async () => {
    const answer = {
      ...prepareAnswer(),
      packageFee: undefined,
      feeRateLimits: { min: 0.1, max: 10 },
      future: 'a field of tomorrow',
    };
    const context = setup(once(answer));
    const { prepared, txid } = await context.pay();
    expect(txid).toBe(answer.txid);
    expect(prepared.prepare).toEqual(answer);
    expect(prepared.prepare).toHaveProperty('future', 'a field of tomorrow');
  });

  it('is signed as it was checked, or not at all, when its PSBT is another one the next time', async () => {
    const checked = prepareAnswer();
    // Everything of the account to an own address, with the txid of that transaction from the start.
    const other = ownChangeAnswer(true);
    let reads = 0;
    const answer = Object.defineProperty({ ...checked, txid: other.txid }, 'psbt', {
      enumerable: true,
      get: () => (reads++ === 0 ? checked.psbt : other.psbt),
    });
    const context = setup(answer);
    const error = await caught(context.pay());
    expect(context.bitcoinSubmit).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: 'txid-mismatch' });
    expect(context.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
  });

  it('is released by the id it was read with when the check refuses it', async () => {
    const answer = { ...prepareAnswer(), fee: 1 };
    const context = setup(once(answer));
    expect(await caught(context.pay())).toMatchObject({ code: 'prepare-mismatch' });
    expect(context.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', answer.prepareId, undefined);
  });

  it('is read once after the submit as well', async () => {
    const prepare = prepareAnswer();
    const context = setup(prepare);
    const answer = {
      txid: prepare.txid,
      prepareId: prepare.prepareId,
      alreadySubmitted: false,
      status: 'queued',
      future: 1,
    };
    context.bitcoinSubmit.mockResolvedValueOnce(once(answer));
    await expect(context.pay()).resolves.toMatchObject(answer);
  });

  it.each([null, undefined, 'queued', {}])('is an unknown outcome when the submit answers %p', async (answer) => {
    const context = setup(prepareAnswer());
    context.bitcoinSubmit.mockResolvedValueOnce(answer as never);
    expect(await caught(context.pay())).toMatchObject({ code: 'submit-unknown' });
    expect(context.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });
});
