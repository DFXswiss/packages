import { secp256k1 } from '@noble/curves/secp256k1';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { BitcoinSend, bitcoinMessageMagicHash, signBitcoinPsbt, verifyBitcoinMessage } from '../../index';
// As an app imports it: the subpath export `@dfx.swiss/wallet/hardware/bitbox02`.
import { BITBOX_COINS, BITBOX_MIN_FIRMWARE, BitBox02Signer } from '../../hardware/bitbox';
import type { PairedBitBoxLike } from '../../hardware/index';
import {
  ACCOUNT,
  BITBOX_LIBRARY_ERRORS,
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
      code: 'hardware-cancelled',
      message: 'pairing code rejected by user',
    });
  });

  it('asks for a firmware update when the firmware is too old for the library to connect', async () => {
    const fake = fakeBitBox();
    const onClose = jest.fn();
    const tooOld = { code: 'version', message: 'firmware version >=7.0.0 required' };
    fake.connectAuto.mockRejectedValueOnce(tooOld);
    const bitbox = signer(fake, { onClose });
    await expect(bitbox.connect()).rejects.toMatchObject({
      code: 'hardware-firmware-outdated',
      message: 'The BitBox02 needs firmware 9.29.0 or newer',
      device: 'bitbox02',
      cause: tooOld,
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(bitbox.account()).toBeUndefined();
  });

  it.each(Object.entries(BITBOX_LIBRARY_ERRORS))('answers the library error %s as %s', async (error, code) => {
    const thrown = { code: error, message: 'the reason' };
    const { psbt } = prepareAnswer();
    const connecting = fakeBitBox();
    for (const step of [
      connecting.connectAuto,
      connecting.unpaired.unlockAndPair,
      connecting.pairing.waitConfirm,
      connecting.paired.rootFingerprint,
      connecting.paired.btcXpub,
    ]) {
      (step as jest.Mock).mockRejectedValueOnce(thrown);
      await expect(signer(connecting).connect()).rejects.toMatchObject({ code, cause: thrown });
    }
    const fake = fakeBitBox();
    const bitbox = signer(fake);
    await bitbox.connect();
    const steps: [jest.Mock, () => Promise<unknown>][] = [
      [fake.paired.btcAddress, () => bitbox.showAddress(0, 0)],
      [fake.paired.btcSignPSBT, () => bitbox.signPsbt(psbt, signContext(psbt))],
      [
        fake.paired.btcSignMessage,
        () => bitbox.signKeyProof(`DFX Web Wallet key proof ${ACCOUNT.descriptor().slice(-8)} ${'0f'.repeat(16)}`),
      ],
    ];
    for (const [call, run] of steps) {
      call.mockRejectedValueOnce(thrown);
      await expect(run()).rejects.toMatchObject({ code, cause: thrown });
    }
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

  // `BitcoinSend` asks its guard in the tick it calls the signer: with the one request in that tick too, no end and no
  // cancel fits in between.
  it('makes its only request for a payment, an address and a proof in the tick of the call', async () => {
    const fake = fakeBitBox();
    const bitbox = signer(fake);
    const account = await bitbox.connect();
    const { psbt } = prepareAnswer();
    const requests = () =>
      Object.entries(fake.paired).flatMap(([name, call]) => ((call as jest.Mock).mock.calls.length ? [name] : []));
    const message = `DFX Web Wallet key proof ${account.descriptor().split('#')[1]} ${'0f'.repeat(16)}`;
    for (const [name, call] of [
      ['btcSignPSBT', () => bitbox.signPsbt(psbt, signContext(psbt))],
      ['btcAddress', () => bitbox.showAddress(0, 0)],
      ['btcSignMessage', () => bitbox.signKeyProof(message)],
    ] as const) {
      jest.clearAllMocks();
      const running = call();
      expect(requests()).toEqual([name]);
      await running;
      expect(requests()).toEqual([name]);
    }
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
      // The form wallet-api requires: the header of a P2WPKH signature (39 to 42), r and s, in base64 with padding.
      expect(signature).toMatch(/^[A-Za-z0-9+/]{87}=$/);
      const bytes = base64.decode(signature);
      expect(bytes).toHaveLength(65);
      expect([39, 40, 41, 42]).toContain(bytes[0]);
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
    type Listener = (event: { device: unknown }) => void;

    /** The page's handle of a device. It answers the next `answers` reports, and says `notready` while it is `locked`. */
    function handle(change: Record<string, unknown> = {}) {
      const listeners = new Set<(event: { data: string }) => void>();
      let busy = change.opened === true;
      const device = {
        vendorId: 0x03eb,
        productId: 0x2403,
        productName: 'BitBox02',
        opened: false,
        answers: Infinity,
        locked: false,
        listeners,
        open: jest.fn(async () => {
          if (busy) throw new Error('The device is already open.');
          busy = true;
          await Promise.resolve();
          device.opened = true;
        }),
        close: jest.fn(async () => {
          device.opened = false;
          // The browser takes its time, and refuses to open the device until then.
          await turn();
          busy = false;
        }),
        sendReport: jest.fn(async (_id: number, request: string) => {
          if (device.answers-- <= 0) return;
          // Only a device that waits for its password knows what `retry` asks for.
          const other = request === 'retry' ? 'nack' : 'ok';
          const data = device.locked && request !== 'info' ? 'notready' : other;
          for (const listener of [...listeners]) listener({ data });
        }),
        addEventListener: (_type: string, listener: (event: { data: string }) => void) => void listeners.add(listener),
        removeEventListener: (_type: string, listener: (event: { data: string }) => void) =>
          void listeners.delete(listener),
        ...change,
      };
      return device;
    }
    type Handle = ReturnType<typeof handle>;

    /** The browser of a page that may use `devices`; `choose` is the user in front of the device chooser. */
    function browser(devices: Handle[], choose: () => Promise<Handle[]> = async () => []) {
      const listeners = new Set<Listener>();
      const hid = {
        getDevices: jest.fn(async () => [...devices]),
        requestDevice: jest.fn(async (_options: unknown) => choose()),
        addEventListener: (_type: string, listener: Listener) => void listeners.add(listener),
        removeEventListener: (_type: string, listener: Listener) => void listeners.delete(listener),
      };
      const unplug = (device: Handle) => {
        device.opened = false;
        for (const listener of [...listeners]) listener({ device });
      };
      return { navigator: { hid }, hid, listeners, unplug };
    }

    /**
     * A BitBox02 whose library uses WebHID as the installed one does (`openWebHID`, `openSession` and the pairing of
     * version 0.4.0): it takes the first device of the page, reports an unplug only after the first answer, leaves a
     * read without an answer open for ever, and closes its device when the unlock or the pairing fails.
     */
    function hidBitBox() {
      const fake = fakeBitBox();
      fake.connectAuto.mockImplementation(async (onClose?: () => void) => {
        const { hid } = (globalThis as unknown as { navigator: ReturnType<typeof browser>['navigator'] }).navigator;
        let device: Handle | undefined;
        try {
          [device] = await hid.getDevices();
          if (!device) [device] = await hid.requestDevice({});
        } catch {
          device = undefined;
        }
        if (!device?.productName.includes('BitBox02')) throw { code: 'user-abort', message: 'no BitBox02 selected' };
        const own = device;
        await own.open().catch((error: Error) => {
          throw { code: 'webhid', message: `failed to open HID device: ${error.message}` };
        });
        const answers: string[] = [];
        const readers: ((answer: string) => void)[] = [];
        const onReport = ({ data }: { data: string }) => {
          const reader = readers.shift();
          if (reader) reader(data);
          else answers.push(data);
        };
        let armed = false;
        let gone = false;
        const guard = () => {
          if (gone) return;
          gone = true;
          if (armed) onClose?.();
        };
        const onDisconnect: Listener = (event) => {
          if (event.device === own) guard();
        };
        own.addEventListener('inputreport', onReport);
        hid.addEventListener('disconnect', onDisconnect);
        const close = () => {
          own.removeEventListener('inputreport', onReport);
          hid.removeEventListener('disconnect', onDisconnect);
          void own.close();
          guard();
        };
        const query = async (request: string): Promise<string> => {
          if (!own.opened) throw { code: 'write', message: 'HID device is closed' };
          void own.sendReport(0, request);
          const answer = answers.shift() ?? (await new Promise<string>((resolve) => readers.push(resolve)));
          if (answer === 'nack') throw { code: 'info', message: 'HWW response opcode 3' };
          return answer;
        };
        const closing = async <T>(step: () => Promise<T>): Promise<T> => {
          try {
            return await step();
          } catch (error) {
            close();
            throw error;
          }
        };
        await closing(() => query('info'));
        armed = true;
        const waitConfirm = () =>
          closing(async () => ({ ...(await fake.pairing.waitConfirm()), close }) as PairedBitBoxLike);
        return {
          unlockAndPair: () =>
            closing(async () => {
              for (let answer = await query('unlock'); answer === 'notready'; answer = await query('retry')) {
                await turn();
              }
              return { ...fake.pairing, waitConfirm };
            }),
        };
      });
      return fake;
    }

    /** What `run` ends with, or `'waits'` when it does not end by itself. */
    const outcome = (run: Promise<unknown>) => {
      let waited: Promise<unknown> = turn();
      for (let i = 0; i < 20; i++) waited = waited.then(turn);
      return Promise.race([run.catch((error: unknown) => error), waited.then(() => 'waits')]);
    };

    it('closes the handle it opened and no other one', async () => {
      const own = handle();
      const others = [handle({ vendorId: 0x2c97, productName: 'Nano X' }), handle({ productId: 0x2402 })];
      const second = handle({ opened: true });
      const page = browser([...others, own, second]);
      await withNavigator(page.navigator, async () => {
        const fake = hidBitBox();
        const bitbox = signer(fake);
        await bitbox.connect();
        expect(own.opened).toBe(true);
        await bitbox.disconnect();
        expect(own.opened).toBe(false);
        // Given up during the pairing, when the library has no way to close it.
        own.locked = true;
        const connecting = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
        await turn();
        expect(own.opened).toBe(true);
        await bitbox.disconnect();
        await connecting;
        expect(own.opened).toBe(false);
        // The page has its own WebHID back, and nobody listens any more.
        expect((globalThis as unknown as { navigator: unknown }).navigator).toEqual({ hid: page.hid });
        expect(page.listeners.size + own.listeners.size).toBe(0);
      });
      for (const other of [...others, second]) {
        expect(other.open).not.toHaveBeenCalled();
        expect(other.close).not.toHaveBeenCalled();
      }
    });

    it.each(['disconnect', 'connect'] as const)(
      'connects at once after a connection given up before its pairing, by a %s; the old call touches nothing',
      async (step) => {
        const own = handle({ locked: true });
        await withNavigator(browser([own]).navigator, async () => {
          const onClose = jest.fn();
          const bitbox = signer(hidBitBox(), { onClose });
          const older = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
          await turn();
          expect(own.sendReport).toHaveBeenCalledWith(0, 'unlock');
          own.locked = false;
          if (step === 'disconnect') await bitbox.disconnect();
          const account = await bitbox.connect();
          await older;
          own.sendReport.mockClear();
          // The library asks the device again for the connection that is over.
          for (let i = 0; i < 5; i++) await turn();
          expect(own.sendReport).not.toHaveBeenCalled();
          expect(own.opened).toBe(true);
          expect(own.close).toHaveBeenCalledTimes(1);
          expect(bitbox.account()).toBe(account);
          expect(onClose).not.toHaveBeenCalled();
        });
      },
    );

    it('ends when the device is unplugged before its first answer, and connects again', async () => {
      const own = handle({ answers: 0 });
      const other = handle();
      const page = browser([own, other]);
      await withNavigator(page.navigator, async () => {
        const onClose = jest.fn();
        const bitbox = signer(hidBitBox(), { onClose });
        const connecting = outcome(bitbox.connect());
        await turn();
        page.unplug(other);
        expect(onClose).not.toHaveBeenCalled();
        page.unplug(own);
        expect(await connecting).toMatchObject(CLOSED);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(page.listeners.size + own.listeners.size).toBe(0);
        own.answers = Infinity;
        await expect(bitbox.connect()).resolves.toBeDefined();
      });
    });

    it('ends when the device takes no report', async () => {
      const own = handle();
      await withNavigator(browser([own]).navigator, async () => {
        own.sendReport.mockRejectedValueOnce(new Error('Failed to write the report.'));
        const bitbox = signer(hidBitBox());
        expect(await outcome(bitbox.connect())).toMatchObject(CLOSED);
        await expect(bitbox.connect()).resolves.toBeDefined();
      });
    });

    it('waits until the device is closed before it opens it again, also from the close callback', async () => {
      const own = handle();
      await withNavigator(browser([own]).navigator, async () => {
        const fake = hidBitBox();
        const rejected = { code: 'pairing-rejected', message: 'pairing code rejected by user' };
        fake.pairing.waitConfirm.mockRejectedValueOnce(rejected);
        let again: Promise<unknown> | undefined;
        const bitbox: BitBox02Signer = signer(fake, { onClose: () => (again = bitbox.connect()) });
        await expect(bitbox.connect()).rejects.toMatchObject({ message: 'pairing code rejected by user' });
        await expect(again).resolves.toBeDefined();
        expect(bitbox.account()).toBeDefined();
        expect(own.opened).toBe(true);
      });
    });

    it('leaves the device of another signer alone when a second connection fails, is cancelled or given up', async () => {
      const { psbt } = prepareAnswer();
      const own = handle();
      await withNavigator(browser([own]).navigator, async () => {
        const first = signer(hidBitBox());
        await first.connect();
        const signs = async () => {
          expect(own.close).not.toHaveBeenCalled();
          expect(own.opened).toBe(true);
          await expect(first.signPsbt(psbt, signContext(psbt))).resolves.toEqual(expect.any(String));
        };

        const second = hidBitBox();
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
      const own = handle({ answers: 0 });
      await withNavigator(browser([own]).navigator, async () => {
        const bitbox = signer(hidBitBox());
        const connecting = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
        await turn();
        await bitbox.disconnect();
        await connecting;
        expect(own.opened).toBe(false);
        own.answers = Infinity;
        await expect(bitbox.connect()).resolves.toBeDefined();
      });
    });

    /** Lets the browser hold its next answer to `open()` of `device`. */
    const holdOpen = (device: Handle) => {
      const answer = pending<void>();
      const open = device.open.getMockImplementation() as () => Promise<void>;
      device.open.mockImplementationOnce(async () => {
        await answer.promise;
        await open();
      });
      return answer;
    };

    it.each([
      ['disconnect', 'opens it'],
      ['disconnect', 'cannot open it'],
      ['connect', 'opens it'],
      ['connect', 'cannot open it'],
    ] as const)('ends at once by a %s while the browser opens the device; it %s later', async (step, late) => {
      const own = handle();
      const page = browser([own]);
      await withNavigator(page.navigator, async () => {
        const opening = holdOpen(own);
        const bitbox = signer(hidBitBox());
        const older = outcome(bitbox.connect());
        await turn();
        expect(own.open).toHaveBeenCalledTimes(1);
        if (step === 'disconnect') {
          expect(await outcome(bitbox.disconnect())).toBeUndefined();
          expect(await older).toMatchObject(CLOSED);
          // The next one cannot open the device yet, and can be given up in the same way.
          const waiting = outcome(bitbox.connect());
          await turn();
          expect(await outcome(bitbox.disconnect())).toBeUndefined();
          expect(await waiting).toMatchObject(CLOSED);
        }
        const again = bitbox.connect();
        expect(await older).toMatchObject(CLOSED);
        // The browser refuses to open a device it is opening.
        expect(own.open).toHaveBeenCalledTimes(1);
        if (late === 'opens it') opening.resolve();
        else opening.reject(new Error('Failed to open the device.'));
        expect(await outcome(again)).toBe(bitbox.account());
        expect(bitbox.account()).toBeDefined();
        expect(own.close).toHaveBeenCalledTimes(late === 'opens it' ? 1 : 0);
        expect(own.open).toHaveBeenCalledTimes(2);
        expect(own.opened).toBe(true);
        await bitbox.disconnect();
        expect(own.opened).toBe(false);
        expect(page.listeners.size + own.listeners.size).toBe(0);
      });
    });

    it('ends at once by an unplug while the browser opens the device, and connects when it is plugged in again', async () => {
      const own = handle();
      const devices = [own];
      const page = browser(devices);
      await withNavigator(page.navigator, async () => {
        const opening = holdOpen(own);
        const onClose = jest.fn();
        const bitbox = signer(hidBitBox(), { onClose });
        const connecting = outcome(bitbox.connect());
        await turn();
        page.unplug(own);
        expect(await connecting).toMatchObject(CLOSED);
        expect(onClose).toHaveBeenCalledTimes(1);
        // The browser has another handle for it now, and never answered for the old one.
        const next = handle();
        devices.splice(0, 1, next);
        expect(await outcome(bitbox.connect())).toBe(bitbox.account());
        expect(bitbox.account()).toBeDefined();
        opening.resolve();
        await turn();
        expect(own.close).toHaveBeenCalledTimes(1);
        expect([own.opened, next.opened]).toEqual([false, true]);
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    });

    it('connects without WebHID, and names no device when the browser cannot', async () => {
      for (const navigator of [undefined, {}]) {
        await withNavigator(navigator, async () => {
          const bitbox = signer(fakeBitBox());
          await bitbox.connect();
          await expect(bitbox.disconnect()).resolves.toBeUndefined();
        });
      }
      const page = browser([]);
      page.hid.getDevices.mockRejectedValue(new Error('gone'));
      await withNavigator(page.navigator, async () => {
        await expect(signer(hidBitBox()).connect()).rejects.toMatchObject({ code: 'hardware-not-selected' });
      });
    });

    it('leaves the WebHID of the page as it is, which a browser has on the prototype of its navigator', async () => {
      const own = handle();
      const { hid } = browser([], async () => [own]);
      const navigator = Object.create({
        get hid() {
          return hid;
        },
      }) as { hid: unknown };
      await withNavigator(navigator, async () => {
        const bitbox = signer(hidBitBox());
        await bitbox.connect();
        expect(own.opened).toBe(true);
        expect(Object.keys(Object.getOwnPropertyDescriptors(navigator))).toEqual([]);
        expect(navigator.hid).toBe(hid);
        await bitbox.disconnect();
        expect(own.opened).toBe(false);
      });
    });

    it('never opens a device the user chose after the connection was given up', async () => {
      const chooser = pending<Handle[]>();
      const page = browser([], () => chooser.promise);
      await withNavigator(page.navigator, async () => {
        const bitbox = signer(hidBitBox());
        const connecting = expect(bitbox.connect()).rejects.toMatchObject(CLOSED);
        await turn();
        expect(page.hid.requestDevice).toHaveBeenCalledTimes(1);
        await bitbox.disconnect();
        await connecting;
        const own = handle();
        chooser.resolve([own]);
        await turn();
        expect(own.open).not.toHaveBeenCalled();
        expect(page.listeners.size).toBe(0);
      });
    });

    it('opens nothing for a connection given up in the same moment', async () => {
      const own = handle();
      await withNavigator(browser([own]).navigator, async () => {
        const fake = hidBitBox();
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
      await withNavigator(browser([own]).navigator, async () => {
        const fake = hidBitBox();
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
      'ends an attempt at whatever step a %s comes in; a newer attempt works, and no handle stays open',
      async (step) => {
        let connected = 0;
        for (let ticks = 0; connected < 3; ticks++) {
          expect(ticks).toBeLessThan(500);
          const own = handle();
          const page = browser([own]);
          await withNavigator(page.navigator, async () => {
            const bitbox = signer(hidBitBox());
            const attempt = bitbox.connect().catch((error: unknown) => error);
            for (let i = 0; i < ticks; i++) await Promise.resolve();
            const account = bitbox.account();
            await bitbox[step]();
            if (account) {
              connected++;
              expect(await attempt).toBe(account);
            } else {
              expect(await attempt).toMatchObject(CLOSED);
            }
            await turn();
            expect(own.opened).toBe(step === 'connect');
            expect(bitbox.account() !== undefined).toBe(step === 'connect');
            await bitbox.disconnect();
            expect(own.opened).toBe(false);
            expect(page.listeners.size + own.listeners.size).toBe(0);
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
