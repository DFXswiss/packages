import { secp256k1 } from '@noble/curves/secp256k1';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { BitcoinSend, bitcoinMessageMagicHash, signBitcoinPsbt, verifyBitcoinMessage } from '../../index';
// As an app imports it: the subpath export `@dfx.swiss/wallet/hardware/bitbox02`.
import { BITBOX_COINS, BITBOX_MIN_FIRMWARE, BitBox02Signer } from '../../hardware/bitbox';
import type { PairedBitBoxLike } from '../../hardware/index';
import {
  ACCOUNT,
  GATE,
  INFO,
  NOW,
  RING,
  SEND_PARAMS,
  devicePrivateKey,
  deviceSignatures,
  fakeWalletApi,
  prepareAnswer,
  ring,
  signContext,
} from './fixtures';

/** A BitBox02 with the test mnemonic, faked at the boundary of `@bitboxswiss/bitbox-api`. */
function fakeBitBox(code: string | null = 'ABCD EFGH') {
  const pairingCode = code ?? undefined;
  const paired: jest.Mocked<PairedBitBoxLike> = {
    version: jest.fn(() => '9.29.0'),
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
    btcSignMessage: jest.fn(async (_coin, { keypath }, message: Uint8Array) => {
      const hash = bitcoinMessageMagicHash(Buffer.from(message).toString('utf8'));
      const signature = secp256k1.sign(hash, devicePrivateKey(keypath));
      return { sig: signature.toCompactRawBytes(), recid: signature.recovery };
    }),
    close: jest.fn(),
  };
  const pairing = { getPairingCode: jest.fn(() => pairingCode), waitConfirm: jest.fn().mockResolvedValue(paired) };
  const unpaired = { unlockAndPair: jest.fn().mockResolvedValue(pairing) };
  const connectAuto = jest.fn().mockResolvedValue(unpaired);
  /** The library's close callback of the last connection: the device was unplugged. */
  const unplug = () => (connectAuto.mock.lastCall as [() => void])[0]();
  return {
    paired,
    pairing,
    unpaired,
    connectAuto,
    unplug,
    imports: { bitbox: async () => ({ bitbox02ConnectAuto: connectAuto }) },
  };
}

const signer = (fake: ReturnType<typeof fakeBitBox>, options: Record<string, unknown> = {}) =>
  new BitBox02Signer({ bitcoinNetwork: 'regtest', gate: GATE, imports: fake.imports, ...options });

/** A call the library never answers, as after an unplug, and a way to answer it late. */
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onValue, onError) => {
    resolve = onValue;
    reject = onError;
  });
  return { promise, resolve, reject };
}

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
const CLOSED = { code: 'hardware-device-error', message: 'The connection to the BitBox02 was closed' };

/** Runs `run` with `value` as the browser's `navigator`. */
async function withNavigator(value: unknown, run: () => Promise<void>): Promise<void> {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value });
  try {
    await run();
  } finally {
    if (own) Object.defineProperty(globalThis, 'navigator', own);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
}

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
    expect(onPairingCode).toHaveBeenCalledWith('ABCD EFGH');
    expect(fake.paired.btcXpub).toHaveBeenCalledWith('rbtc', "m/84'/1'/0'", 'tpub', false);
    expect(BITBOX_COINS).toEqual({ mainnet: 'btc', testnet4: 'tbtc', regtest: 'rbtc', mutinynet: 'tbtc' });
    expect(onClose).not.toHaveBeenCalled();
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

  it('works with firmware 9.29.0 and newer, and reads nothing from an older one', async () => {
    expect(BITBOX_MIN_FIRMWARE).toBe('9.29.0');
    for (const version of ['9.29.0', '9.29.1', '9.30.0', '10.0.0', 'v9.29.0']) {
      const fake = fakeBitBox();
      fake.paired.version.mockReturnValue(version);
      await expect(signer(fake).connect()).resolves.toBeDefined();
    }
    for (const version of ['9.28.9', '9.9.0', '8.40.0', '', undefined]) {
      const fake = fakeBitBox();
      fake.paired.version.mockReturnValue(version as string);
      const bitbox = signer(fake);
      await expect(bitbox.connect()).rejects.toMatchObject({ code: 'hardware-firmware-outdated', device: 'bitbox02' });
      expect(fake.paired.rootFingerprint).not.toHaveBeenCalled();
      expect(fake.paired.btcXpub).not.toHaveBeenCalled();
      expect(fake.paired.close).toHaveBeenCalledTimes(1);
      expect(bitbox.account()).toBeUndefined();
    }
  });

  it('tells a closed device chooser apart from a refusal on the device', async () => {
    const fake = fakeBitBox();
    const aborted = { code: 'user-abort', message: 'aborted by the user' };
    fake.connectAuto.mockRejectedValueOnce(aborted);
    await expect(signer(fake).connect()).rejects.toMatchObject({
      code: 'hardware-not-selected',
      message: 'aborted by the user',
      cause: aborted,
    });
    fake.unpaired.unlockAndPair.mockRejectedValueOnce({ code: 'bitbox-user-abort', message: '' });
    await expect(signer(fake).connect()).rejects.toMatchObject({
      code: 'hardware-cancelled',
      message: 'The device call failed',
    });
    const bitbox = signer(fake);
    await bitbox.connect();
    const { psbt } = prepareAnswer();
    const refused = { code: 'bitbox-user-abort', message: 'aborted on the device' };
    fake.paired.btcSignPSBT.mockRejectedValueOnce(refused);
    await expect(bitbox.signPsbt(psbt, signContext(psbt))).rejects.toMatchObject({
      code: 'hardware-cancelled',
      cause: refused,
    });
    fake.paired.btcAddress.mockRejectedValueOnce(refused);
    await expect(bitbox.showAddress(0, 0)).rejects.toMatchObject({ code: 'hardware-cancelled' });
  });

  it('turns every other library error into a device error and closes a paired device that fails', async () => {
    const fake = fakeBitBox();
    fake.paired.rootFingerprint.mockRejectedValueOnce(undefined);
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-device-error' });
    expect(fake.paired.close).toHaveBeenCalledTimes(1);
    fake.paired.btcXpub.mockResolvedValueOnce(ring('mainnet').bitcoinAccount().xpub);
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'invalid-xpub' });
    expect(fake.paired.close).toHaveBeenCalledTimes(2);
  });

  it('names a refused pairing by its own reason, also when the library closes the connection first', async () => {
    const fake = fakeBitBox();
    fake.pairing.waitConfirm.mockImplementationOnce(async () => {
      fake.unplug();
      throw { code: 'pairing-rejected', message: 'pairing code rejected by user' };
    });
    await expect(signer(fake).connect()).rejects.toMatchObject({
      code: 'hardware-device-error',
      message: 'pairing code rejected by user',
    });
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
  });

  describe('signKeyProof', () => {
    const MESSAGE = `DFX Web Wallet key proof ${ACCOUNT.descriptor().slice(-8)} ${'0f'.repeat(16)}`;

    it('signs the proof request with the key of the first receive address', async () => {
      const fake = fakeBitBox();
      const bitbox = signer(fake);
      await expect(bitbox.signKeyProof(MESSAGE)).rejects.toMatchObject({ code: 'hardware-not-connected' });
      await bitbox.connect();
      const signature = await bitbox.signKeyProof(MESSAGE);
      expect(base64.decode(signature)).toHaveLength(65);
      expect(verifyBitcoinMessage('regtest', RING.bitcoinAddress(0, 0).address, MESSAGE, signature)).toBe(true);
      expect(fake.paired.btcSignMessage).toHaveBeenCalledWith(
        'rbtc',
        { scriptConfig: { simpleType: 'p2wpkh' }, keypath: "m/84'/1'/0'/0/0" },
        new Uint8Array(Buffer.from(MESSAGE, 'utf8')),
      );
    });

    it('never hands the device a message of another form', async () => {
      const fake = fakeBitBox();
      const bitbox = signer(fake);
      await bitbox.connect();
      const others = [
        MESSAGE.replace(/ (\w{8}) /, ' aaaaaaaa '),
        `${MESSAGE} `,
        MESSAGE.toUpperCase(),
        'I own this address',
        undefined as unknown as string,
      ];
      for (const message of others) {
        await expect(bitbox.signKeyProof(message)).rejects.toMatchObject({ code: 'hardware-invalid-message' });
      }
      expect(fake.paired.btcSignMessage).not.toHaveBeenCalled();
    });

    it('refuses a signature of another key and an answer without one', async () => {
      const fake = fakeBitBox();
      const bitbox = signer(fake);
      await bitbox.connect();
      const other = secp256k1.sign(bitcoinMessageMagicHash(MESSAGE), devicePrivateKey("m/84'/1'/0'/0/1"));
      for (const answer of [{ sig: other.toCompactRawBytes(), recid: other.recovery }, undefined]) {
        fake.paired.btcSignMessage.mockResolvedValueOnce(answer as never);
        await expect(bitbox.signKeyProof(MESSAGE)).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
      }
      fake.paired.btcSignMessage.mockRejectedValueOnce({ code: 'bitbox-user-abort', message: 'aborted' });
      await expect(bitbox.signKeyProof(MESSAGE)).rejects.toMatchObject({ code: 'hardware-cancelled' });
    });
  });

  describe('a call the library never answers', () => {
    const { psbt } = prepareAnswer();

    it('ends with the device error when the device is unplugged; the device connects again', async () => {
      const fake = fakeBitBox();
      const onClose = jest.fn();
      const bitbox = signer(fake, { onClose });
      await bitbox.connect();
      const held = pending<string>();
      fake.paired.btcSignPSBT.mockReturnValueOnce(held.promise);
      const signing = bitbox.signPsbt(psbt, signContext(psbt));
      fake.unplug();
      fake.unplug();
      await expect(signing).rejects.toMatchObject(CLOSED);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(bitbox.account()).toBeUndefined();
      await expect(bitbox.showAddress(0, 0)).rejects.toMatchObject({ code: 'hardware-not-connected' });
      // A late answer or error of the library changes nothing.
      held.reject(new Error('late'));
      await turn();
      await expect(bitbox.connect()).resolves.toBeDefined();
      await expect(bitbox.signPsbt(psbt, signContext(psbt))).resolves.toEqual(expect.any(String));
    });

    it.each(['right after', 'right before'])(
      'counts no signature that comes in %s the unplug: nothing is signed or submitted',
      async (order) => {
        const fake = fakeBitBox();
        const bitbox = signer(fake);
        const account = await bitbox.connect();
        const signed = await bitbox.signPsbt(psbt, signContext(psbt));
        // Both in one turn of the page, before any timer runs.
        const unplugAndAnswer = (answer: () => void) => {
          if (order === 'right before') answer();
          fake.unplug();
          if (order === 'right after') answer();
        };
        const held = pending<string>();
        fake.paired.btcSignPSBT.mockReturnValueOnce(held.promise);
        const signing = expect(bitbox.signPsbt(psbt, signContext(psbt))).rejects.toMatchObject(CLOSED);
        unplugAndAnswer(() => held.resolve(signed));
        await signing;

        await bitbox.connect();
        const late = pending<string>();
        fake.paired.btcSignPSBT.mockReturnValueOnce(late.promise);
        const { api, bitcoinSubmit, bitcoinCancelPrepare } = fakeWalletApi(prepareAnswer());
        const send = new BitcoinSend({ api, account, signer: bitbox, now: NOW });
        const paying = expect(send.send(SEND_PARAMS, () => true)).rejects.toMatchObject(CLOSED);
        await turn();
        expect(fake.paired.btcSignPSBT).toHaveBeenCalledTimes(3);
        unplugAndAnswer(() => late.resolve(signed));
        await paying;
        expect(bitcoinSubmit).not.toHaveBeenCalled();
        expect(bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
      },
    );

    it('ends with the device error when the caller disconnects, and the device is closed', async () => {
      const fake = fakeBitBox();
      const onClose = jest.fn();
      const bitbox = signer(fake, { onClose });
      await bitbox.connect();
      const held = pending<string>();
      fake.paired.btcSignPSBT.mockReturnValueOnce(held.promise);
      const signing = expect(bitbox.signPsbt(psbt, signContext(psbt))).rejects.toMatchObject(CLOSED);
      // The library refuses to close a session with a request on the way and closes it later.
      fake.paired.close.mockImplementationOnce(() => {
        throw new Error('a request is pending');
      });
      await expect(bitbox.disconnect()).resolves.toBeUndefined();
      await signing;
      fake.unplug();
      expect(onClose).not.toHaveBeenCalled();
      held.resolve('late');
      await expect(bitbox.connect()).resolves.toBeDefined();
    });

    it('works without a close callback', async () => {
      const fake = fakeBitBox();
      const bitbox = signer(fake);
      await bitbox.connect();
      fake.unplug();
      expect(bitbox.account()).toBeUndefined();
    });

    it('ends a connection given up while the device waits for the pairing, and closes a device paired late', async () => {
      const fake = fakeBitBox();
      const bitbox = signer(fake);
      const held = pending<PairedBitBoxLike>();
      fake.pairing.waitConfirm.mockReturnValueOnce(held.promise);
      const connecting = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
      await turn();
      await expect(bitbox.showAddress(0, 0)).rejects.toMatchObject({ code: 'hardware-not-connected' });
      await bitbox.disconnect();
      await connecting;
      expect(fake.paired.close).not.toHaveBeenCalled();
      held.resolve(fake.paired);
      await turn();
      expect(fake.paired.close).toHaveBeenCalledTimes(1);
    });

    it('starts no further call after a disconnect between two of them', async () => {
      const fake = fakeBitBox();
      const bitbox: BitBox02Signer = signer(fake, { onPairingCode: () => void bitbox.disconnect() });
      await expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
      expect(fake.pairing.waitConfirm).not.toHaveBeenCalled();
    });
  });

  describe('the page handles of the browser', () => {
    const handle = (change: Record<string, unknown> = {}) => {
      const device = {
        vendorId: 0x03eb,
        productId: 0x2403,
        opened: false,
        close: jest.fn(async () => {
          device.opened = false;
        }),
        ...change,
      };
      return device;
    };
    type Handle = ReturnType<typeof handle>;
    /** The browser's `navigator` of a page that may use `devices`. */
    const page = (devices: Handle[]) => ({ hid: { getDevices: async () => [...devices] } });

    /**
     * A BitBox02 whose library uses the handles as the real one does: it opens the first BitBox02 the page may use, or
     * the one `choose` answers when there is none, and fails when that one is open already.
     */
    function hidBitBox(devices: Handle[], choose?: () => Promise<Handle>) {
      const fake = fakeBitBox();
      let opened: Handle | undefined;
      fake.connectAuto.mockImplementation(async () => {
        const [known] = devices.filter(({ vendorId, productId }) => vendorId === 0x03eb && productId === 0x2403);
        const device = known ?? (await choose?.());
        if (!device) throw { code: 'user-abort', message: 'no BitBox02 selected' };
        if (device.opened) throw { code: 'webhid', message: 'failed to open HID device' };
        device.opened = true;
        opened = device;
        return fake.unpaired;
      });
      fake.paired.close.mockImplementation(() => void opened?.close());
      return fake;
    }

    it('closes the handle it opened and no other one', async () => {
      const own = handle();
      const others = [handle({ vendorId: 0x2c97 }), handle({ productId: 0x2402 })].map((other) =>
        Object.assign(other, { opened: true }),
      );
      const second = handle({ opened: true });
      const devices = [...others, own, second];
      await withNavigator(page(devices), async () => {
        const fake = hidBitBox(devices);
        const bitbox = signer(fake);
        await bitbox.connect();
        expect(own.opened).toBe(true);
        await bitbox.disconnect();
        expect(own.opened).toBe(false);
        // Given up during the pairing, when the library has no way to close it.
        fake.unpaired.unlockAndPair.mockReturnValueOnce(new Promise(() => undefined));
        const connecting = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
        await turn();
        expect(own.opened).toBe(true);
        await bitbox.disconnect();
        await connecting;
        expect(own.opened).toBe(false);
      });
      for (const other of [...others, second]) expect(other.close).not.toHaveBeenCalled();
    });

    it('leaves the device of another signer alone when a second connection fails, is cancelled or given up', async () => {
      const { psbt } = prepareAnswer();
      const own = handle();
      const devices = [own];
      await withNavigator(page(devices), async () => {
        const first = signer(hidBitBox(devices));
        await first.connect();
        const signs = async () => {
          expect(own.close).not.toHaveBeenCalled();
          expect(own.opened).toBe(true);
          await expect(first.signPsbt(psbt, signContext(psbt))).resolves.toEqual(expect.any(String));
        };

        const second = hidBitBox(devices);
        await expect(signer(second).connect()).rejects.toMatchObject({ code: 'hardware-device-error' });
        await signs();
        second.connectAuto.mockRejectedValueOnce({ code: 'user-abort', message: 'aborted' });
        await expect(signer(second).connect()).rejects.toMatchObject({ code: 'hardware-not-selected' });
        await signs();
        second.connectAuto.mockReturnValueOnce(new Promise(() => undefined));
        const waiting = signer(second);
        const connecting = expect(waiting.connect()).rejects.toMatchObject(CLOSED);
        await turn();
        await waiting.disconnect();
        await connecting;
        await signs();
      });
    });

    it('closes a device that was opened but never answered', async () => {
      const own = handle();
      await withNavigator(page([own]), async () => {
        const fake = hidBitBox([own]);
        fake.connectAuto.mockImplementationOnce(() => {
          own.opened = true;
          return new Promise(() => undefined);
        });
        const bitbox = signer(fake);
        const connecting = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
        await turn();
        await bitbox.disconnect();
        await connecting;
        expect(own.opened).toBe(false);
        await expect(bitbox.connect()).resolves.toBeDefined();
      });
    });

    it('disconnects without WebHID and when the browser cannot name its devices', async () => {
      const failing = { hid: { getDevices: () => Promise.reject(new Error('gone')) } };
      for (const navigator of [undefined, {}, failing]) {
        await withNavigator(navigator, async () => {
          const bitbox = signer(fakeBitBox());
          await bitbox.connect();
          await expect(bitbox.disconnect()).resolves.toBeUndefined();
        });
      }
    });

    it.each([
      ['alone', false],
      ['together with a device of somebody else, which cannot be told apart', true],
    ])('releases a device the user chose after the connection was given up: %s', async (_name, shared) => {
      const devices: Handle[] = [];
      await withNavigator(page(devices), async () => {
        const chooser = pending<Handle>();
        const bitbox = signer(hidBitBox(devices, () => chooser.promise));
        const connecting = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
        await turn();
        await bitbox.disconnect();
        await connecting;
        const own = handle();
        const other = handle({ opened: true });
        devices.push(own, ...(shared ? [other] : []));
        chooser.resolve(own);
        await turn();
        expect(own.opened).toBe(shared);
        expect(other.close).not.toHaveBeenCalled();
      });
    });

    it('opens nothing for a connection given up in the same moment', async () => {
      const own = handle();
      await withNavigator(page([own]), async () => {
        const fake = hidBitBox([own]);
        const bitbox = signer(fake);
        const connecting = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
        await bitbox.disconnect();
        await connecting;
        await turn();
        expect(fake.connectAuto).not.toHaveBeenCalled();
      });
    });

    it('leaves one working connection and no open handle behind when connections are started at once', async () => {
      const own = handle();
      await withNavigator(page([own]), async () => {
        const fake = hidBitBox([own]);
        const bitbox = signer(fake);
        const older = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
        const account = await bitbox.connect();
        await older;
        expect(bitbox.account()).toBe(account);
        expect(fake.connectAuto).toHaveBeenCalledTimes(1);
        expect(own.opened).toBe(true);
        await bitbox.disconnect();
        expect(own.opened).toBe(false);
      });
    });

    it.each(['disconnect', 'connect'] as const)(
      'ends an attempt at whatever step a %s comes in, without an account and without an open handle',
      async (step) => {
        let connected = 0;
        for (let ticks = 0; connected < 3; ticks++) {
          expect(ticks).toBeLessThan(500);
          const own = handle();
          await withNavigator(page([own]), async () => {
            const bitbox = signer(hidBitBox([own]));
            const attempt = bitbox.connect().catch((error: unknown) => error);
            for (let i = 0; i < ticks; i++) await Promise.resolve();
            const account = bitbox.account();
            // A newer attempt can find the device still open; it fails then, and leaves nothing open either.
            await bitbox[step]().catch((error: unknown) =>
              expect(error).toMatchObject({ code: 'hardware-device-error' }),
            );
            if (account) {
              connected++;
              expect(await attempt).toBe(account);
            } else {
              expect(await attempt).toMatchObject(CLOSED);
            }
            await turn();
            expect(own.opened).toBe(bitbox.account() !== undefined);
            await bitbox.disconnect();
            expect(own.opened).toBe(false);
          });
        }
      },
    );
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
