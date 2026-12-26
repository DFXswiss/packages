import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { BitcoinSend, signBitcoinPsbt } from '../../index';
// As an app imports it: the subpath export `@dfx.swiss/wallet/hardware/bitbox02`.
import { BITBOX_COINS, BitBox02Signer } from '../../hardware/bitbox';
import type { PairedBitBoxLike } from '../../hardware/index';
import {
  GATE,
  INFO,
  NOW,
  RING,
  SEND_PARAMS,
  deviceSignatures,
  fakeWalletApi,
  prepareAnswer,
  ring,
  signContext,
} from './fixtures';

/** A BitBox02 with the test mnemonic, faked at the `bitbox-api` boundary. */
function fakeBitBox(code: string | null = 'ABCD EFGH') {
  const pairingCode = code ?? undefined;
  const paired: jest.Mocked<PairedBitBoxLike> = {
    rootFingerprint: jest.fn().mockResolvedValue(INFO.fingerprint),
    btcXpub: jest.fn().mockResolvedValue(INFO.xpub),
    btcAddress: jest.fn(async (_coin, keypath: string) => {
      const [chain, index] = keypath.split('/').slice(-2).map(Number);
      return RING.bitcoinAddress(chain as 0, index).address;
    }),
    btcSignPSBT: jest.fn(async (_coin, psbt: string) => {
      const tx = Transaction.fromPSBT(base64.decode(psbt));
      for (const { index, pubkey, signature } of deviceSignatures(psbt)) {
        tx.updateInput(index, { partialSig: [[pubkey, signature]] }, true);
      }
      return base64.encode(tx.toPSBT(0));
    }),
    close: jest.fn(),
  };
  const pairing = { getPairingCode: jest.fn(() => pairingCode), waitConfirm: jest.fn().mockResolvedValue(paired) };
  const unpaired = { unlockAndPair: jest.fn().mockResolvedValue(pairing) };
  const connectAuto = jest.fn().mockResolvedValue(unpaired);
  return {
    paired,
    pairing,
    unpaired,
    connectAuto,
    imports: { bitbox: async () => ({ bitbox02ConnectAuto: connectAuto }) },
  };
}

const signer = (fake: ReturnType<typeof fakeBitBox>, options: Record<string, unknown> = {}) =>
  new BitBox02Signer({ bitcoinNetwork: 'regtest', gate: GATE, imports: fake.imports, ...options });

describe('BitBox02Signer', () => {
  it('pairs, shows the pairing code and reads the account', async () => {
    const fake = fakeBitBox();
    const onPairingCode = jest.fn();
    const onClose = jest.fn();
    const bitbox = signer(fake, { onPairingCode, onClose });
    expect(bitbox.device).toBe('bitbox02');
    const account = await bitbox.connect();
    expect(account.bitcoinAccount()).toEqual(INFO);
    expect(bitbox.account()).toBe(account);
    expect(fake.connectAuto).toHaveBeenCalledWith(onClose);
    expect(onPairingCode).toHaveBeenCalledWith('ABCD EFGH');
    expect(fake.paired.btcXpub).toHaveBeenCalledWith('rbtc', "m/84'/1'/0'", 'tpub', false);
    expect(BITBOX_COINS).toEqual({ mainnet: 'btc', testnet4: 'tbtc', regtest: 'rbtc', mutinynet: 'tbtc' });
  });

  it('skips the code of a known pairing and works without a pairing callback', async () => {
    const known = fakeBitBox(null);
    const onPairingCode = jest.fn();
    await signer(known, { onPairingCode }).connect();
    expect(onPairingCode).not.toHaveBeenCalled();
    await expect(signer(fakeBitBox()).connect()).resolves.toBeDefined();
  });

  it('reads a mainnet xpub and finds the SDK also behind a default export', async () => {
    const fake = fakeBitBox();
    const mainnet = ring('mainnet').bitcoinAccount();
    fake.paired.btcXpub.mockResolvedValue(mainnet.xpub);
    fake.paired.rootFingerprint.mockResolvedValue(mainnet.fingerprint);
    const bitbox = new BitBox02Signer({
      bitcoinNetwork: 'mainnet',
      imports: { bitbox: async () => ({ default: { bitbox02ConnectAuto: fake.connectAuto } }) },
    });
    await bitbox.connect();
    expect(fake.paired.btcXpub).toHaveBeenCalledWith('btc', "m/84'/0'/0'", 'xpub', false);
    await expect(
      new BitBox02Signer({ bitcoinNetwork: 'mainnet', imports: { bitbox: async () => ({}) } }).connect(),
    ).rejects.toMatchObject({ code: 'hardware-sdk-unavailable', causeKind: 'shape' });
  });

  it('turns bitbox-api errors into hardware errors and closes a paired device that fails', async () => {
    const fake = fakeBitBox();
    fake.connectAuto.mockRejectedValueOnce({ code: 'user-abort', message: 'aborted by the user' });
    await expect(signer(fake).connect()).rejects.toMatchObject({
      code: 'hardware-cancelled',
      message: 'aborted by the user',
    });
    fake.unpaired.unlockAndPair.mockRejectedValueOnce({ code: 'bitbox-user-abort', message: '' });
    await expect(signer(fake).connect()).rejects.toMatchObject({
      code: 'hardware-cancelled',
      message: 'The device call failed',
    });
    fake.pairing.waitConfirm.mockRejectedValueOnce({ code: 'pairing-rejected', message: 'pairing rejected' });
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-device-error' });
    fake.paired.rootFingerprint.mockRejectedValueOnce(undefined);
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-device-error' });
    expect(fake.paired.close).toHaveBeenCalledTimes(1);
    fake.paired.btcXpub.mockResolvedValueOnce(ring('mainnet').bitcoinAccount().xpub);
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'invalid-xpub' });
    expect(fake.paired.close).toHaveBeenCalledTimes(2);
  });

  it('shows an address on the device and compares it', async () => {
    const fake = fakeBitBox();
    const bitbox = signer(fake);
    await expect(bitbox.showAddress(0, 0)).rejects.toMatchObject({ code: 'hardware-not-connected' });
    await bitbox.connect();
    await expect(bitbox.showAddress(1, 2)).resolves.toBe(RING.bitcoinAddress(1, 2).address);
    expect(fake.paired.btcAddress).toHaveBeenCalledWith('rbtc', "m/84'/1'/0'/1/2", { simpleType: 'p2wpkh' }, true);
    fake.paired.btcAddress.mockResolvedValueOnce(RING.bitcoinAddress(1, 3).address);
    await expect(bitbox.showAddress(1, 2)).rejects.toMatchObject({ code: 'hardware-address-mismatch' });
  });

  it('signs a payment through BitcoinSend with the BIP-84 script config forced', async () => {
    const fake = fakeBitBox();
    const bitbox = signer(fake);
    const account = await bitbox.connect();
    const prepare = prepareAnswer();
    const { api } = fakeWalletApi(prepare);
    const result = await new BitcoinSend({ api, account, signer: bitbox, now: NOW }).send(SEND_PARAMS, () => true);
    expect(result.txid).toBe(prepare.txid);
    expect(result.signed.hex).toBe(signBitcoinPsbt(RING, prepare.psbt).hex);
    expect(fake.paired.btcSignPSBT).toHaveBeenCalledWith(
      'rbtc',
      prepare.psbt,
      { scriptConfig: { simpleType: 'p2wpkh' }, keypath: "m/84'/1'/0'" },
      'default',
    );
  });

  it('refuses to sign before connecting, for another account, or without a PSBT in the answer', async () => {
    const fake = fakeBitBox();
    const bitbox = signer(fake);
    const { psbt } = prepareAnswer();
    const context = signContext(psbt);
    await expect(bitbox.signPsbt(psbt, context)).rejects.toMatchObject({ code: 'hardware-not-connected' });
    await bitbox.connect();
    await expect(
      bitbox.signPsbt(psbt, { ...context, account: { ...context.account, xpub: 'x' } }),
    ).rejects.toMatchObject({
      code: 'hardware-account-mismatch',
    });
    fake.paired.btcSignPSBT.mockResolvedValueOnce(undefined as never);
    await expect(bitbox.signPsbt(psbt, context)).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
    fake.paired.btcSignPSBT.mockRejectedValueOnce({ code: 'user-abort', message: 'aborted' });
    await expect(bitbox.signPsbt(psbt, context)).rejects.toMatchObject({ code: 'hardware-cancelled' });
  });

  it('closes on disconnect, also when closing throws, and reconnects', async () => {
    const fake = fakeBitBox();
    const bitbox = signer(fake);
    await bitbox.disconnect();
    await bitbox.connect();
    await bitbox.connect();
    expect(fake.paired.close).toHaveBeenCalledTimes(1);
    fake.paired.close.mockImplementationOnce(() => {
      throw new Error('gone');
    });
    await expect(bitbox.disconnect()).resolves.toBeUndefined();
    expect(bitbox.account()).toBeUndefined();
  });
});
