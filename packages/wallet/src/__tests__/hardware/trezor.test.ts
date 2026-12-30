import { bytesToHex } from '@noble/hashes/utils';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { BitcoinSend, bitcoinOutputScript, signBitcoinPsbt } from '../../index';
// As an app imports it: the subpath export `@dfx.swiss/wallet/hardware/trezor`.
import { TREZOR_COINS, TrezorSigner } from '../../hardware/trezor';
import type { TrezorConnectLike } from '../../hardware/index';
import {
  GATE,
  INFO,
  NOW,
  RING,
  SEND_PARAMS,
  deviceSignatures,
  fakeWalletApi,
  hostilePsbts,
  prepareAnswer,
  ring,
  signContext,
} from './fixtures';

const MANIFEST = { appName: 'Test app', appUrl: 'https://example.com', email: 'test@example.com' };

const ok = <T>(payload: T) => Promise.resolve({ success: true as const, payload });
/** A failure as Connect 10 answers it. */
const fail = (message: unknown, code?: string) =>
  Promise.resolve({ success: false as const, error: { message, code } as { message: string; code?: string } });
/** A failure as Connect 9 answers it. */
const failV9 = (error: unknown, code?: string) =>
  Promise.resolve({ success: false as const, payload: { error, code } as { error: string; code?: string } });

const MASTER_FINGERPRINT = parseInt(INFO.fingerprint, 16);

/**
 * `getPublicKey` as Connect validates it (`@trezor/connect` 9.4.0 / 9.7.4 and `@trezor/connect-core` 10.0.1,
 * `api/getPublicKey.js`): with `coin` the path needs at least 3 levels (`validatePath(path, coinInfo ? 3 : 0)`);
 * without `coin` Connect 10 takes the coin from the path's second level and refuses a path that names none unless
 * `_v9_compat` is set, Connect 9 falls back to Bitcoin. `rootFingerprint` only from Connect 10 (with firmware that
 * reports it). The answer's `fingerprint` is the parent fingerprint: of a depth 1 node the master fingerprint.
 */
function fakeGetPublicKey(version: 9 | 10, rootFingerprint: number | undefined) {
  return (params: Record<string, unknown>) => {
    const levels = String(params.path).split('/').length - 1;
    const invalid = fail('Parameter "path" has invalid value', 'Method_InvalidParameter');
    if (params.coin !== undefined && levels < 3) return invalid;
    if (params.coin === undefined && version === 10 && levels < 2 && params._v9_compat !== true) return invalid;
    if (levels === 1) return ok({ xpub: 'xpub-of-depth-1', depth: 1, fingerprint: MASTER_FINGERPRINT });
    return ok({
      xpub: INFO.xpub,
      depth: levels,
      fingerprint: 0x12345678,
      ...(version === 10 ? { rootFingerprint } : {}),
    });
  };
}

/** Trezor Connect with the test mnemonic on the device, faked at the `TrezorConnect` boundary. */
function fakeConnect(rootFingerprint: number | null = MASTER_FINGERPRINT, version: 9 | 10 = 10) {
  const connect: jest.Mocked<TrezorConnectLike> = {
    init: jest.fn().mockResolvedValue(undefined),
    getPublicKey: jest.fn(fakeGetPublicKey(version, rootFingerprint ?? undefined)) as never,
    getAddress: jest.fn((params: Record<string, unknown>) => ok({ address: params.address as string })),
    signTransaction: jest.fn(() => ok({ signatures: [] as string[], serializedTx: '' })),
    dispose: jest.fn(),
  };
  return { connect, imports: { trezorConnect: async () => ({ default: connect }) } };
}

const signer = (fake: ReturnType<typeof fakeConnect>, options: Record<string, unknown> = {}) =>
  new TrezorSigner({ bitcoinNetwork: 'regtest', gate: GATE, manifest: MANIFEST, imports: fake.imports, ...options });

/** What the device signs: DER without the SIGHASH byte, as Connect answers. */
function connectSignatures(psbt: string): string[] {
  return deviceSignatures(psbt).map(({ signature }) => bytesToHex(signature.subarray(0, -1)));
}

describe('TrezorSigner', () => {
  it('initializes Connect with the manifest and reads the account with its root fingerprint', async () => {
    const fake = fakeConnect();
    const trezor = signer(fake, { settings: { coreMode: 'suite-web', manifest: 'ignored' } });
    expect(trezor.device).toBe('trezor');
    expect(trezor.accountPath).toBe("m/84'/1'/0'");
    const account = await trezor.connect();
    expect(account.bitcoinAccount()).toEqual(INFO);
    expect(trezor.account()).toBe(account);
    expect(fake.connect.init).toHaveBeenCalledWith({ coreMode: 'suite-web', manifest: MANIFEST });
    expect(fake.connect.getPublicKey).toHaveBeenCalledTimes(1);
    expect(fake.connect.getPublicKey).toHaveBeenCalledWith({
      path: "m/84'/1'/0'",
      coin: 'regtest',
      showOnTrezor: false,
    });
    // A second connect uses the started Connect.
    await trezor.connect();
    expect(fake.connect.init).toHaveBeenCalledTimes(1);
    expect(TREZOR_COINS).toEqual({ mainnet: 'btc', testnet4: 'test', regtest: 'regtest', mutinynet: 'test' });
  });

  it('refuses, like Connect, a path shorter than 3 levels with a coin', async () => {
    for (const version of [9, 10] as const) {
      const getPublicKey = fakeGetPublicKey(version, undefined);
      await expect(getPublicKey({ path: "m/84'", coin: 'regtest', showOnTrezor: false })).resolves.toMatchObject({
        success: false,
        error: { code: 'Method_InvalidParameter' },
      });
      await expect(getPublicKey({ path: "m/0'", showOnTrezor: false, _v9_compat: true })).resolves.toMatchObject({
        success: true,
        payload: { depth: 1, fingerprint: MASTER_FINGERPRINT },
      });
    }
    await expect(fakeGetPublicKey(10, undefined)({ path: "m/0'", showOnTrezor: false })).resolves.toMatchObject({
      success: false,
    });
    await expect(fakeGetPublicKey(9, undefined)({ path: "m/0'", showOnTrezor: false })).resolves.toMatchObject({
      success: true,
    });
  });

  it('takes the master fingerprint from the depth 1 node m/0h when Connect answers no root fingerprint', async () => {
    for (const fake of [fakeConnect(null, 10), fakeConnect(null, 9)]) {
      const account = await signer(fake).connect();
      expect(account.bitcoinAccount()).toEqual(INFO);
      expect(fake.connect.getPublicKey).toHaveBeenCalledTimes(2);
      expect(fake.connect.getPublicKey).toHaveBeenLastCalledWith({
        path: "m/0'",
        showOnTrezor: false,
        _v9_compat: true,
      });
    }
    // A fallback node that is not of depth 1 names no master fingerprint.
    const deep = fakeConnect(null, 9);
    deep.connect.getPublicKey.mockImplementation((params) =>
      params.path === "m/0'"
        ? ok({ xpub: 'x', depth: 2, fingerprint: MASTER_FINGERPRINT })
        : ok({ xpub: INFO.xpub, depth: 3, fingerprint: 1 }),
    );
    await expect(signer(deep).connect()).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
    const fake = fakeConnect(null);
    fake.connect.getPublicKey.mockImplementation(() => ok(undefined as never));
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
    fake.connect.getPublicKey.mockImplementation(() =>
      ok({ xpub: INFO.xpub, depth: 3, fingerprint: 1, rootFingerprint: -1 }),
    );
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
    fake.connect.getPublicKey.mockImplementation(() =>
      ok({ xpub: INFO.xpub, depth: 3, fingerprint: 1, rootFingerprint: 2 ** 32 }),
    );
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
  });

  it('continues with a Connect another signer started, and reports other init failures', async () => {
    const fake = fakeConnect();
    fake.connect.init.mockRejectedValueOnce(Object.assign(new Error('already'), { code: 'Init_AlreadyInitialized' }));
    await expect(signer(fake).connect()).resolves.toBeDefined();
    fake.connect.init.mockRejectedValueOnce(new Error('Manifest not set'));
    await expect(signer(fake).connect()).rejects.toMatchObject({
      code: 'hardware-device-error',
      message: 'Manifest not set',
    });
    fake.connect.init.mockRejectedValueOnce(null);
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-device-error' });
    await expect(
      signer(fake, { imports: { trezorConnect: async () => ({ default: {} }) } }).connect(),
    ).rejects.toMatchObject({
      code: 'hardware-sdk-unavailable',
      causeKind: 'shape',
    });
  });

  it('turns failures of Connect into hardware errors', async () => {
    const fake = fakeConnect();
    fake.connect.getPublicKey.mockImplementationOnce(() => fail('Cancelled', 'Method_Cancel'));
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-cancelled', message: 'Cancelled' });
    fake.connect.getPublicKey.mockImplementationOnce(() => failV9('Popup closed', 'Method_Interrupted'));
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-cancelled', message: 'Popup closed' });
    fake.connect.getPublicKey.mockImplementationOnce(() => failV9('Device disconnected'));
    await expect(signer(fake).connect()).rejects.toMatchObject({
      code: 'hardware-device-error',
      message: 'Device disconnected',
    });
    fake.connect.getPublicKey.mockImplementationOnce(() => fail(undefined));
    await expect(signer(fake).connect()).rejects.toMatchObject({
      code: 'hardware-device-error',
      message: 'Trezor Connect failed',
    });
    fake.connect.getPublicKey.mockImplementationOnce(() => Promise.resolve(undefined as never));
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-device-error' });
    fake.connect.getPublicKey.mockImplementationOnce(() =>
      Promise.resolve({ success: false, payload: undefined } as never),
    );
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-device-error' });
    fake.connect.getPublicKey.mockImplementationOnce(() => fail('Device disconnected', 7 as never));
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-device-error' });
  });

  it('shows an address on the device and compares it', async () => {
    const fake = fakeConnect();
    const trezor = signer(fake);
    await expect(trezor.showAddress(0, 0)).rejects.toMatchObject({ code: 'hardware-not-connected' });
    await trezor.connect();
    const expected = RING.bitcoinAddress(0, 3);
    await expect(trezor.showAddress(0, 3)).resolves.toBe(expected.address);
    expect(fake.connect.getAddress).toHaveBeenCalledWith({
      path: expected.path,
      coin: 'regtest',
      showOnTrezor: true,
      address: expected.address,
      scriptType: 'SPENDWITNESS',
    });
    fake.connect.getAddress.mockImplementationOnce(() => ok({ address: RING.bitcoinAddress(0, 4).address }));
    await expect(trezor.showAddress(0, 3)).rejects.toMatchObject({ code: 'hardware-address-mismatch' });
    fake.connect.getAddress.mockImplementationOnce(() => ok(undefined as never));
    await expect(trezor.showAddress(0, 3)).rejects.toMatchObject({ code: 'hardware-address-mismatch' });
  });

  it('signs a payment through BitcoinSend with paths, change path and every previous transaction', async () => {
    const fake = fakeConnect();
    const trezor = signer(fake);
    const account = await trezor.connect();
    const prepare = prepareAnswer();
    fake.connect.signTransaction.mockImplementation(() =>
      ok({ signatures: connectSignatures(prepare.psbt), serializedTx: '' }),
    );
    const { api } = fakeWalletApi(prepare);
    const result = await new BitcoinSend({ api, account, signer: trezor, now: NOW }).send(SEND_PARAMS, () => true);
    expect(result.txid).toBe(prepare.txid);
    expect(result.signed.hex).toBe(signBitcoinPsbt(RING, prepare.psbt).hex);

    const [params] = fake.connect.signTransaction.mock.calls[0] as [Record<string, unknown>][];
    const tx = Transaction.fromPSBT(base64.decode(prepare.psbt));
    const summary = result.prepared.summary;
    expect(params).toMatchObject({ coin: 'regtest', version: tx.version, locktime: tx.lockTime, push: false });
    expect(params.inputs).toEqual(
      summary.inputs.map((input) => ({
        address_n: input.path,
        prev_hash: input.txid,
        prev_index: input.vout,
        amount: input.amount.toString(),
        script_type: 'SPENDWITNESS',
        sequence: 0xfffffffd,
      })),
    );
    expect(params.outputs).toEqual([
      {
        address: summary.outputs[0].address,
        amount: summary.outputs[0].amount.toString(),
        script_type: 'PAYTOADDRESS',
      },
      { address_n: "m/84'/1'/0'/1/0", amount: summary.outputs[1].amount.toString(), script_type: 'PAYTOWITNESS' },
    ]);
    const refTxs = params.refTxs as Record<string, unknown>[];
    expect(refTxs.map((ref) => ref.hash).sort()).toEqual(summary.inputs.map((input) => input.txid).sort());
    const refA = refTxs.find((ref) => ref.hash === summary.inputs.find((input) => input.vout === 1)?.txid) as Record<
      string,
      unknown
    >;
    expect(refA).toMatchObject({ version: 2, lock_time: 0 });
    expect(refA.inputs).toEqual([{ prev_hash: '41'.repeat(32), prev_index: 0, script_sig: '', sequence: 0xffffffff }]);
    expect(refA.bin_outputs).toEqual([
      { amount: '1000', script_pubkey: '0014' + '99'.repeat(20) },
      { amount: '40000', script_pubkey: bytesToHex(bitcoinOutputScript(RING.bitcoinAddress(0, 0).address, 'regtest')) },
    ]);
  });

  it('pays an own receive address as an address, and refuses an output without one', async () => {
    const fake = fakeConnect();
    const trezor = signer(fake);
    await trezor.connect();
    /** The prepared transaction with another output in place of the change. */
    const paying = (script: Uint8Array, bip32Derivation?: ReturnType<Transaction['getOutput']>['bip32Derivation']) => {
      const from = Transaction.fromPSBT(base64.decode(prepareAnswer().psbt));
      const tx = new Transaction({ allowUnknownOutputs: true });
      for (let i = 0; i < from.inputsLength; i++) tx.addInput(from.getInput(i));
      tx.addOutput(from.getOutput(0));
      tx.addOutput({ script, amount: 1_000n, bip32Derivation });
      return base64.encode(tx.toPSBT(0));
    };
    // A payment to an own receive address, also one the PSBT names by its key, is shown as a payment.
    const { address, publicKey } = RING.bitcoinAddress(0, 7);
    const path = [0x80000054, 0x80000001, 0x80000000, 0, 7];
    const own = paying(bitcoinOutputScript(address, 'regtest'), [
      [publicKey, { fingerprint: MASTER_FINGERPRINT, path }],
    ]);
    fake.connect.signTransaction.mockImplementationOnce(() =>
      ok({ signatures: connectSignatures(own), serializedTx: '' }),
    );
    await trezor.signPsbt(own, signContext(own));
    const [params] = fake.connect.signTransaction.mock.calls[0] as [Record<string, unknown>][];
    expect((params.outputs as Record<string, unknown>[])[1]).toEqual({
      address,
      amount: '1000',
      script_type: 'PAYTOADDRESS',
    });
    const data = paying(Uint8Array.of(0x6a, 0x02, 0xab, 0xcd));
    await expect(trezor.signPsbt(data, signContext(data))).rejects.toMatchObject({
      code: 'hardware-unsupported-output',
    });
    expect(fake.connect.signTransaction).toHaveBeenCalledTimes(1);
  });

  it.each(hostilePsbts())('asks the device for what was checked alone: $name', async ({ psbt }) => {
    const fake = fakeConnect();
    const trezor = signer(fake);
    await trezor.connect();
    const checked = prepareAnswer().psbt;
    fake.connect.signTransaction.mockImplementation(() =>
      ok({ signatures: connectSignatures(checked), serializedTx: '' }),
    );
    await trezor.signPsbt(checked, signContext(checked));
    await trezor.signPsbt(psbt, signContext(checked));
    expect(fake.connect.signTransaction.mock.calls[1]).toEqual(fake.connect.signTransaction.mock.calls[0]);
  });

  // As for the BitBox02: `BitcoinSend` asks its guard in the tick it calls the signer.
  it('makes its only request for a payment and an address in the tick of the call', async () => {
    const fake = fakeConnect();
    const trezor = signer(fake);
    await trezor.connect();
    const { psbt } = prepareAnswer();
    fake.connect.signTransaction.mockImplementation(() =>
      ok({ signatures: connectSignatures(psbt), serializedTx: '' }),
    );
    const requests = () =>
      Object.entries(fake.connect).flatMap(([name, call]) => (call.mock.calls.length ? [name] : []));
    for (const [name, call] of [
      ['signTransaction', () => trezor.signPsbt(psbt, signContext(psbt))],
      ['getAddress', () => trezor.showAddress(0, 0)],
    ] as const) {
      jest.clearAllMocks();
      const running = call();
      expect(requests()).toEqual([name]);
      await running;
      expect(requests()).toEqual([name]);
    }
  });

  it('refuses to sign before connecting, for another account, or with invalid signatures', async () => {
    const fake = fakeConnect();
    const trezor = signer(fake);
    const { psbt } = prepareAnswer();
    const context = signContext(psbt);
    await expect(trezor.signPsbt(psbt, context)).rejects.toMatchObject({ code: 'hardware-not-connected' });
    await trezor.connect();
    await expect(trezor.signPsbt(psbt, { ...context, network: 'testnet4' })).rejects.toMatchObject({
      code: 'hardware-account-mismatch',
    });
    const [a, b] = connectSignatures(psbt);
    for (const signatures of [undefined, [a], [a, 'xyz'], [a, 5], [a, 'abc']]) {
      fake.connect.signTransaction.mockImplementationOnce(() =>
        ok({ signatures: signatures as string[], serializedTx: '' }),
      );
      await expect(trezor.signPsbt(psbt, context)).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
    }
    fake.connect.signTransaction.mockImplementationOnce(() =>
      fail('Action cancelled by user', 'Failure_ActionCancelled'),
    );
    await expect(trezor.signPsbt(psbt, context)).rejects.toMatchObject({ code: 'hardware-cancelled' });
    fake.connect.signTransaction.mockImplementationOnce(() => ok({ signatures: [a, b], serializedTx: '' }));
    await expect(trezor.signPsbt(psbt, context)).resolves.toEqual(expect.any(String));
  });

  it('disposes Connect on disconnect, also when that fails', async () => {
    const fake = fakeConnect();
    const trezor = signer(fake);
    await trezor.disconnect();
    expect(fake.connect.dispose).not.toHaveBeenCalled();
    await trezor.connect();
    await trezor.disconnect();
    expect(fake.connect.dispose).toHaveBeenCalledTimes(1);
    expect(trezor.account()).toBeUndefined();
    await trezor.connect();
    fake.connect.dispose.mockImplementationOnce(() => {
      throw new Error('gone');
    });
    await expect(trezor.disconnect()).resolves.toBeUndefined();
    expect(fake.connect.init).toHaveBeenCalledTimes(2);
  });

  it('uses the coin of the network', async () => {
    const fake = fakeConnect();
    const mainnet = ring('mainnet').bitcoinAccount();
    fake.connect.getPublicKey.mockImplementation(() =>
      ok({ xpub: mainnet.xpub, depth: 3, fingerprint: 1, rootFingerprint: parseInt(mainnet.fingerprint, 16) }),
    );
    const trezor = new TrezorSigner({ bitcoinNetwork: 'mainnet', manifest: MANIFEST, imports: fake.imports });
    await trezor.connect();
    expect(trezor.accountPath).toBe("m/84'/0'/0'");
    expect(fake.connect.getPublicKey).toHaveBeenCalledWith({ path: "m/84'/0'/0'", coin: 'btc', showOnTrezor: false });
  });
});
