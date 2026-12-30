import { secp256k1 } from '@noble/curves/secp256k1';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { BITCOIN_BIP32_VERSIONS, p2wpkhAddress } from '../../derivation/bitcoin-keys';
import {
  bitcoinMessageMagicHash,
  describeMultisigPsbt,
  descriptorChecksum,
  MultisigSend,
  MultisigWallet,
  verifyBitcoinMessage,
} from '../../index';
import type { MultisigSignContext } from '../../index';
// As an app imports it: the subpath export `@dfx.swiss/wallet/hardware/bitbox02`.
import { BitBox02MultisigSigner } from '../../hardware/bitbox';
import type { MultisigPairedBitBoxLike } from '../../hardware/index';
import { signerMultisigPsbt } from '../../signing/multisig-psbt';
import {
  coreDescriptor,
  DEVICE_A,
  DEVICE_B,
  fakeSigner,
  fakeUltraApi,
  keyOf,
  multisigPrepare,
  PARAMS,
  privateKeyOf,
  signedBy,
  VIEW,
  WALLET,
  WALLET_KEY,
  WORDS,
} from '../multisig-fixtures';
import type { Fingerprint } from '../multisig-fixtures';
import { BITBOX_LIBRARY_ERRORS, GATE, NOW } from './fixtures';

const FOREIGN = '5436d724';
const TPUBS = Object.fromEntries((Object.keys(WORDS) as Fingerprint[]).map((name) => [name, master(name)]));
function master(fingerprint: Fingerprint): HDKey {
  return HDKey.fromMasterSeed(mnemonicToSeedSync(WORDS[fingerprint]), BITCOIN_BIP32_VERSIONS.regtest);
}

/** A BitBox02 with the seed of `fingerprint`, faked at the boundary of `@bitboxswiss/bitbox-api`. */
function fakeBitBox(fingerprint: Fingerprint = DEVICE_A, registered = false) {
  const names: string[] = [];
  const paired: jest.Mocked<MultisigPairedBitBoxLike> = {
    version: jest.fn(() => '9.29.0'),
    rootFingerprint: jest.fn(async () => fingerprint as string),
    btcXpub: jest.fn(async (_coin, keypath: string) => TPUBS[fingerprint].derive(keypath).publicExtendedKey),
    btcIsScriptConfigRegistered: jest.fn(async () => registered || names.length > 0),
    btcRegisterScriptConfig: jest.fn(async (_coin, _config, _keypath, _type, name: string) => void names.push(name)),
    btcAddress: jest.fn(async (_coin, keypath: string) => {
      const [chain, index] = keypath.split('/').slice(-2).map(Number);
      return WALLET.address(chain as 0, index).address;
    }),
    btcSignPSBT: jest.fn(async (_coin, psbt: string) => signedBy(fingerprint, psbt)),
    btcSignMessage: jest.fn(async (_coin, { keypath }, message: Uint8Array) => {
      const hash = bitcoinMessageMagicHash(Buffer.from(message).toString('utf8'));
      const signature = secp256k1.sign(hash, privateKeyOf(fingerprint, keypath));
      return { sig: signature.toCompactRawBytes(), recid: signature.recovery };
    }),
    close: jest.fn(),
  };
  const pairing = { getPairingCode: jest.fn(() => 'ABCD EFGH'), waitConfirm: jest.fn().mockResolvedValue(paired) };
  const connectAuto = jest.fn().mockResolvedValue({ unlockAndPair: jest.fn().mockResolvedValue(pairing) });
  /** The library's close callback of the last connection: the device was unplugged. */
  const unplug = () => (connectAuto.mock.lastCall as [() => void])[0]();
  return { paired, connectAuto, unplug, imports: { bitbox: async () => ({ bitbox02ConnectAuto: connectAuto }) } };
}

const signer = (fake: ReturnType<typeof fakeBitBox>, options: Record<string, unknown> = {}) =>
  new BitBox02MultisigSigner({ bitcoinNetwork: 'regtest', gate: GATE, imports: fake.imports, ...options });
const connected = async (fake: ReturnType<typeof fakeBitBox>, options = {}) => {
  const bitbox = signer(fake, options);
  await bitbox.connect();
  return bitbox;
};

const PSBT = multisigPrepare().psbt;
const contextOf = (wallet: MultisigWallet, psbt: string, key = keyOf(DEVICE_A)): MultisigSignContext => ({
  wallet,
  key,
  summary: describeMultisigPsbt(wallet, psbt),
});
const CONTEXT = contextOf(WALLET, PSBT);
const MESSAGE = `DFX Web Wallet key proof ${WALLET.checksum} ${'0f'.repeat(16)}`;
/** The configuration the library gets for {@link WALLET}, whose first key is the device's. */
const CONFIG = {
  multisig: {
    threshold: 2,
    xpubs: [DEVICE_A, WALLET_KEY, DEVICE_B].map((name) => keyOf(name as Fingerprint).xpub),
    ourXpubIndex: 0,
    scriptType: 'p2wsh',
  },
};
const PATH = "m/48'/1'/0'/2'";
const CLOSED = { code: 'hardware-device-error', message: 'The connection to the BitBox02 was closed' };
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Every method that asks the device with a wallet, and the library call it ends with. */
const CALLS: [
  name: string,
  call: keyof MultisigPairedBitBoxLike,
  run: (bitbox: BitBox02MultisigSigner) => Promise<unknown>,
][] = [
  ['multisigKey', 'btcXpub', (bitbox) => bitbox.multisigKey(OTHER_ACCOUNT)],
  ['register', 'btcIsScriptConfigRegistered', (bitbox) => bitbox.register(WALLET)],
  ['register', 'btcRegisterScriptConfig', (bitbox) => bitbox.register(WALLET)],
  ['showAddress', 'btcAddress', (bitbox) => bitbox.showAddress(WALLET, 0, 0)],
  ['signPsbt', 'btcSignPSBT', (bitbox) => bitbox.signPsbt(PSBT, CONTEXT)],
  ['signKeyProof', 'btcSignMessage', (bitbox) => bitbox.signKeyProof(WALLET, MESSAGE)],
];

/** The wallet with account 1 of the device in it. */
const OTHER_PATH = "m/48'/1'/1'/2'";
const OTHER_KEY = { ...keyOf(DEVICE_A), path: OTHER_PATH, xpub: TPUBS[DEVICE_A].derive(OTHER_PATH).publicExtendedKey };
const OTHER_ACCOUNT = MultisigWallet.create([OTHER_KEY, keyOf(DEVICE_B), keyOf(WALLET_KEY)], 'regtest');

/** The requests to a device, in the order they are made; `at`: the one that waits until `answer` is called. */
const REQUESTS = [
  ...(['rootFingerprint', 'btcXpub', 'btcIsScriptConfigRegistered', 'btcRegisterScriptConfig'] as const),
  ...(['btcAddress', 'btcSignPSBT', 'btcSignMessage'] as const),
];
function holding({ paired }: ReturnType<typeof fakeBitBox>, at: number) {
  const log: string[] = [];
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  for (const name of REQUESTS) {
    const call = paired[name] as jest.Mock;
    const original = call.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    call.mockImplementation(async (...args) => {
      if (log.push(name) === at) await answered;
      return original(...args);
    });
  }
  return { log, answer };
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await turn();
};

describe('BitBox02MultisigSigner', () => {
  it('pairs and reads the key of a new wallet', async () => {
    const fake = fakeBitBox();
    const onPairingCode = jest.fn();
    const bitbox = signer(fake, { onPairingCode });
    expect(bitbox.key()).toBeUndefined();
    await expect(bitbox.connect()).resolves.toEqual(keyOf(DEVICE_A));
    expect(bitbox.key()).toEqual(keyOf(DEVICE_A));
    expect(onPairingCode).toHaveBeenCalledWith('ABCD EFGH');
    expect(fake.paired.btcXpub).toHaveBeenCalledWith('rbtc', PATH, 'tpub', false);
    await bitbox.disconnect();
    expect(bitbox.key()).toBeUndefined();
  });

  it('reads a mainnet key at the mainnet path', async () => {
    const fake = fakeBitBox();
    fake.paired.btcXpub.mockResolvedValue(keyOf(DEVICE_A, 'mainnet').xpub);
    const bitbox = new BitBox02MultisigSigner({ bitcoinNetwork: 'mainnet', imports: fake.imports });
    await expect(bitbox.connect()).resolves.toEqual(keyOf(DEVICE_A, 'mainnet'));
    expect(fake.paired.btcXpub).toHaveBeenCalledWith('btc', "m/48'/0'/0'/2'", 'xpub', false);
    expect(bitbox.bitcoinNetwork).toBe('mainnet');
    // Regtest needs its gate.
    expect(() => new BitBox02MultisigSigner({ bitcoinNetwork: 'regtest' })).toThrow();
    expect(() => new BitBox02MultisigSigner(undefined as never)).toThrow();
  });

  it('refuses an old firmware before it reads a key', async () => {
    const fake = fakeBitBox();
    fake.paired.version.mockReturnValue('9.28.9');
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-firmware-outdated' });
    expect(fake.paired.btcXpub).not.toHaveBeenCalled();
  });

  it('refuses an answer that is no key of the network', async () => {
    const xprv = TPUBS[DEVICE_A].derive(PATH).privateExtendedKey;
    for (const xpub of ['x', undefined, keyOf(DEVICE_A, 'mainnet').xpub, TPUBS[DEVICE_A].publicExtendedKey, xprv]) {
      const fake = fakeBitBox();
      fake.paired.btcXpub.mockResolvedValue(xpub as string);
      await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
    }
    for (const fingerprint of [undefined, 'B8688DF1', 'b8688d']) {
      const fake = fakeBitBox();
      fake.paired.rootFingerprint.mockResolvedValue(fingerprint as string);
      await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
    }
  });

  it('finds its key in a wallet, at the path the wallet names', async () => {
    const fake = fakeBitBox();
    const bitbox = await connected(fake);
    await expect(bitbox.multisigKey(WALLET)).resolves.toEqual(keyOf(DEVICE_A));
    expect(fake.paired.btcXpub).toHaveBeenCalledTimes(1);
    await expect(bitbox.multisigKey(OTHER_ACCOUNT)).resolves.toEqual(OTHER_KEY);
    expect(fake.paired.btcXpub).toHaveBeenLastCalledWith('rbtc', OTHER_PATH, 'tpub', false);
  });

  it('is no key of a wallet that does not hold it, and is asked for nothing there', async () => {
    const fake = fakeBitBox();
    const bitbox = await connected(fake);
    // Another device, a key of another seed under the fingerprint of the device, and a wallet of another network.
    const words = 'test test test test test test test test test test test junk';
    const foreign = HDKey.fromMasterSeed(mnemonicToSeedSync(words), BITCOIN_BIP32_VERSIONS.regtest);
    const key = (fingerprint: string) => ({ fingerprint, path: PATH, xpub: foreign.derive(PATH).publicExtendedKey });
    const others = [FOREIGN, DEVICE_A].map((fingerprint) =>
      MultisigWallet.create([key(fingerprint), keyOf(DEVICE_B), keyOf(WALLET_KEY)], 'regtest'),
    );
    others.push(MultisigWallet.parse(coreDescriptor('mainnet'), 'mainnet'));
    for (const other of others) {
      await expect(bitbox.multisigKey(other)).resolves.toBeUndefined();
      const context = { ...CONTEXT, wallet: other };
      const message = MESSAGE.replace(WALLET.checksum, other.checksum);
      const mismatch = { code: 'hardware-account-mismatch', device: 'bitbox02' };
      await expect(bitbox.register(other)).rejects.toMatchObject(mismatch);
      await expect(bitbox.showAddress(other, 0, 0)).rejects.toMatchObject(mismatch);
      await expect(bitbox.signKeyProof(other, message)).rejects.toMatchObject(mismatch);
      // The payment is not one of that wallet either.
      await expect(bitbox.signPsbt(PSBT, context)).rejects.toMatchObject({ code: 'foreign-input' });
    }
    for (const call of ['btcRegisterScriptConfig', 'btcAddress', 'btcSignPSBT', 'btcSignMessage'] as const) {
      expect(fake.paired[call]).not.toHaveBeenCalled();
    }
  });

  it('registers a wallet once, under the name with its checksum', async () => {
    const fake = fakeBitBox();
    const bitbox = await connected(fake);
    await bitbox.register(WALLET);
    await bitbox.register(WALLET);
    expect(fake.paired.btcIsScriptConfigRegistered).toHaveBeenCalledWith('rbtc', CONFIG, PATH);
    expect(fake.paired.btcRegisterScriptConfig).toHaveBeenCalledTimes(1);
    expect(fake.paired.btcRegisterScriptConfig).toHaveBeenCalledWith(
      'rbtc',
      CONFIG,
      PATH,
      'autoXpubTpub',
      `DFX Multisig ${WALLET.checksum}`,
    );
    const known = fakeBitBox(DEVICE_A, true);
    await (await connected(known)).register(WALLET);
    expect(known.paired.btcRegisterScriptConfig).not.toHaveBeenCalled();
  });

  it('shows an address of a wallet it holds and compares it', async () => {
    const fake = fakeBitBox();
    const bitbox = await connected(fake);
    await expect(bitbox.showAddress(WALLET, 1, 7)).resolves.toBe(WALLET.address(1, 7).address);
    expect(fake.paired.btcRegisterScriptConfig).toHaveBeenCalledTimes(1);
    expect(fake.paired.btcAddress).toHaveBeenCalledWith('rbtc', `${PATH}/1/7`, CONFIG, true);
    fake.paired.btcAddress.mockResolvedValueOnce(WALLET.address(1, 6).address);
    await expect(bitbox.showAddress(WALLET, 1, 7)).rejects.toMatchObject({ code: 'hardware-address-mismatch' });
    await expect(bitbox.showAddress(WALLET, 0, -1)).rejects.toMatchObject({ code: 'invalid-derivation-path' });
  });

  it('signs a PSBT built from checked values with the multisig script config', async () => {
    const fake = fakeBitBox();
    const bitbox = await connected(fake);
    await expect(bitbox.signPsbt(PSBT, CONTEXT)).resolves.toBe(
      signedBy(DEVICE_A, signerMultisigPsbt(WALLET, PSBT).psbt),
    );
    const keypath = { scriptConfig: CONFIG, keypath: PATH };
    expect(fake.paired.btcSignPSBT).toHaveBeenCalledWith(
      'rbtc',
      signerMultisigPsbt(WALLET, PSBT).psbt,
      keypath,
      'default',
    );
    fake.paired.btcSignPSBT.mockResolvedValueOnce(undefined as never);
    await expect(bitbox.signPsbt(PSBT, CONTEXT)).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
  });

  it('signs the proof request with its key at 0/0 below its account', async () => {
    const fake = fakeBitBox();
    const bitbox = await connected(fake);
    const { fingerprint, signature } = await bitbox.signKeyProof(WALLET, MESSAGE);
    expect(fingerprint).toBe(DEVICE_A);
    const publicKey = secp256k1.getPublicKey(privateKeyOf(DEVICE_A, `${PATH}/0/0`), true);
    expect(verifyBitcoinMessage('regtest', p2wpkhAddress(publicKey, 'regtest'), MESSAGE, signature)).toBe(true);
    expect(fake.paired.btcSignMessage).toHaveBeenCalledWith(
      'rbtc',
      { scriptConfig: { simpleType: 'p2wpkh' }, keypath: `${PATH}/0/0` },
      new Uint8Array(Buffer.from(MESSAGE, 'utf8')),
    );
    // Another form, the checksum of another registration, and an answer of another key.
    const others = [`${MESSAGE} `, MESSAGE.replace(WALLET.checksum, descriptorChecksum('wsh()')), 'I own this address'];
    for (const other of others) {
      await expect(bitbox.signKeyProof(WALLET, other)).rejects.toMatchObject({ code: 'hardware-invalid-message' });
    }
    expect(fake.paired.btcSignMessage).toHaveBeenCalledTimes(1);
    fake.paired.btcSignMessage.mockResolvedValueOnce(undefined as never);
    await expect(bitbox.signKeyProof(WALLET, MESSAGE)).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
  });

  describe.each(CALLS)('%s', (_name, call, run) => {
    it(`is refused without a device: ${call}`, async () => {
      await expect(run(signer(fakeBitBox()))).rejects.toMatchObject({ code: 'hardware-not-connected' });
    });

    it.each(Object.entries(BITBOX_LIBRARY_ERRORS))(
      `names the library's error %s as %s: ${call}`,
      async (error, code) => {
        const fake = fakeBitBox();
        const bitbox = await connected(fake);
        const thrown = { code: error, message: 'x' };
        (fake.paired[call] as jest.Mock).mockRejectedValueOnce(thrown);
        await expect(run(bitbox)).rejects.toMatchObject({ code, cause: thrown });
      },
    );

    it.each(['unplug', 'disconnect'])(
      `that is never answered ends at an %s, and the device connects again: ${call}`,
      async (end) => {
        const fake = fakeBitBox();
        const bitbox = await connected(fake);
        (fake.paired[call] as jest.Mock).mockReturnValueOnce(new Promise(() => undefined));
        const waiting = expect(run(bitbox)).rejects.toMatchObject(CLOSED);
        await turn();
        if (end === 'unplug') fake.unplug();
        else await bitbox.disconnect();
        await waiting;
        await expect(bitbox.connect()).resolves.toEqual(keyOf(DEVICE_A));
        await run(bitbox);
      },
    );
  });

  it('signs only the payment of its context', async () => {
    const fake = fakeBitBox();
    const bitbox = await connected(fake);
    const other = multisigPrepare({ amount: 10_000, fee: 50_000, changeIndex: 99 }).psbt;
    for (const [psbt, context] of [
      [other, CONTEXT],
      [PSBT, { wallet: WALLET } as MultisigSignContext],
    ] as const) {
      await expect(bitbox.signPsbt(psbt, context)).rejects.toMatchObject({ code: 'prepare-mismatch' });
    }
    expect(fake.paired.btcSignPSBT).not.toHaveBeenCalled();
  });

  // The device holds the wallet's key at account 1, which it is asked for again in every step: whichever request waits
  // while the payment is ended or cancelled, it is the last one the device gets.
  const STEPS = [
    ['the key for multisigKey', 'btcXpub'],
    ['the key for register', 'btcXpub'],
    ['the question whether the wallet is registered', 'btcIsScriptConfigRegistered'],
    ['the registration', 'btcRegisterScriptConfig'],
    ['the key for signPsbt', 'btcXpub'],
    ['the signature', 'btcSignPSBT'],
  ];
  const WAITING = STEPS.map(([waiting], i) => [waiting, i + 1] as const);
  describe.each(['end', 'cancel'] as const)('after the %s of a send', (act) => {
    it.each(WAITING)('gets no further request when it waits for %s', async (_waiting, at) => {
      const prepare = multisigPrepare({ wallet: OTHER_ACCOUNT });
      const row = { ...VIEW.addresses[3], address: OTHER_ACCOUNT.address(1, 0).address };
      const view = { ...VIEW, descriptor: OTHER_ACCOUNT.descriptor, addresses: [row] };
      const fake = fakeBitBox();
      const bitbox = await connected(fake);
      const { log, answer } = holding(fake, at);
      const { api, bitcoinCancelPrepare, ultraCombine } = fakeUltraApi(prepare);
      const send = new MultisigSend({ api, bitcoinNetwork: 'regtest', gate: GATE, now: NOW });
      const paying = expect(
        send.send(
          { ...PARAMS, wallet: view },
          () => true,
          () => bitbox,
        ),
      ).rejects.toMatchObject({ code: act === 'end' ? 'sign-check-refused' : 'send-cancelled' });
      while (log.length < at) await turn();
      if (act === 'end') send.end();
      else await send.cancel(prepare.preparedId);
      await paying;
      // Released while the device still has not answered.
      await settle();
      expect(bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
      answer();
      await settle();
      expect(log).toEqual(STEPS.slice(0, at).map(([, request]) => request));
      expect(ultraCombine).not.toHaveBeenCalled();
    });
  });

  // Without a send the connection is what ends: a lock disconnects the device.
  it.each<[name: string, steps: string[], run: (bitbox: BitBox02MultisigSigner) => Promise<unknown>]>([
    ['connect', ['rootFingerprint', 'btcXpub'], (bitbox) => bitbox.connect()],
    ['multisigKey', ['btcXpub'], (bitbox) => bitbox.multisigKey(OTHER_ACCOUNT)],
    [
      'register',
      ['btcXpub', 'btcIsScriptConfigRegistered', 'btcRegisterScriptConfig'],
      (bitbox) => bitbox.register(OTHER_ACCOUNT),
    ],
    [
      'showAddress',
      ['btcXpub', 'btcIsScriptConfigRegistered', 'btcRegisterScriptConfig', 'btcAddress'],
      (bitbox) => bitbox.showAddress(OTHER_ACCOUNT, 0, 0),
    ],
    [
      'signPsbt',
      ['btcXpub', 'btcSignPSBT'],
      (bitbox) => {
        const { psbt } = multisigPrepare({ wallet: OTHER_ACCOUNT });
        return bitbox.signPsbt(psbt, contextOf(OTHER_ACCOUNT, psbt, OTHER_KEY));
      },
    ],
    [
      'signKeyProof',
      ['btcXpub', 'btcSignMessage'],
      (bitbox) => bitbox.signKeyProof(OTHER_ACCOUNT, MESSAGE.replace(WALLET.checksum, OTHER_ACCOUNT.checksum)),
    ],
  ])('gets no further request of %s after a disconnect, whichever one waits', async (name, steps, run) => {
    for (let at = 1; at <= steps.length; at++) {
      const fake = fakeBitBox();
      const bitbox = name === 'connect' ? signer(fake) : await connected(fake);
      const { log, answer } = holding(fake, at);
      const running = expect(run(bitbox)).rejects.toMatchObject(CLOSED);
      while (log.length < at) await turn();
      await bitbox.disconnect();
      await running;
      answer();
      await settle();
      expect(log).toEqual(steps.slice(0, at));
    }
  });

  it('signs a payment of two devices through MultisigSend, which registers the wallet on each', async () => {
    const [a, b] = [fakeBitBox(DEVICE_A), fakeBitBox(DEVICE_B)];
    const devices = [await connected(a), await connected(b)];
    const { api, ultraSubmit } = fakeUltraApi(multisigPrepare());
    const send = new MultisigSend({ api, bitcoinNetwork: 'regtest', gate: GATE, now: NOW });
    const result = await send.send(
      PARAMS,
      () => true,
      ({ signatures }) => devices[signatures],
    );
    expect(result.signed.signedBy).toEqual([DEVICE_A, DEVICE_B]);
    expect(ultraSubmit).toHaveBeenCalledTimes(1);
    for (const { paired } of [a, b]) expect(paired.btcRegisterScriptConfig).toHaveBeenCalledTimes(1);
    expect((b.paired.btcSignPSBT.mock.calls[0][2].scriptConfig as typeof CONFIG).multisig.ourXpubIndex).toBe(2);
  });

  it('asks for another signer when the second device is unplugged', async () => {
    const fake = fakeBitBox(DEVICE_B);
    const bitbox = await connected(fake);
    fake.paired.btcSignPSBT.mockReturnValueOnce(new Promise(() => undefined));
    const { api, bitcoinCancelPrepare } = fakeUltraApi(multisigPrepare());
    const send = new MultisigSend({ api, bitcoinNetwork: 'regtest', gate: GATE, now: NOW });
    const failures: unknown[] = [];
    const paying = send.send(
      PARAMS,
      () => true,
      ({ signatures, failure }) => {
        if (failure) failures.push(failure);
        return signatures === 0 || failure ? fakeSigner(signatures === 0 ? DEVICE_A : WALLET_KEY) : bitbox;
      },
    );
    while (fake.paired.btcSignPSBT.mock.calls.length === 0) await turn();
    fake.unplug();
    await expect(paying).resolves.toMatchObject({ signed: { signedBy: [DEVICE_A, WALLET_KEY] } });
    expect(failures).toEqual([expect.objectContaining(CLOSED)]);
    expect(bitcoinCancelPrepare).not.toHaveBeenCalled();
  });
});
