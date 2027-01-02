import { BitcoinSend, signBitcoinPsbt } from '../../index';
import { HardwareSdkUnavailableError, HardwareWalletError } from '../../hardware/index';
// As an app imports them: the subpath exports `@dfx.swiss/wallet/hardware/ledger` and `.../ledger-ble`.
import { LedgerBaseSigner, LedgerSigner } from '../../hardware/ledger';
import { LedgerBaseSigner as BleBaseSigner, LedgerBleSigner } from '../../hardware/ledger-ble';
import type { LedgerAppClientLike, LedgerPartialSignature } from '../../hardware/index';
import {
  ABANDON,
  ACCOUNT,
  DESTINATION,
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
import { BitcoinWatchAccount } from '../../derivation/watch-account';
import { KeyRing } from '../../derivation/keyring';

interface FakeLedger {
  transport: { close: jest.Mock };
  create: jest.Mock;
  client: jest.Mocked<LedgerAppClientLike>;
  policies: unknown[][];
  imports: Record<string, () => Promise<unknown>>;
}

/** A Ledger with the Bitcoin (Test) app of the test mnemonic, faked at the transport and `ledger-bitcoin` boundary. */
function fakeLedger(keys: KeyRing = RING): FakeLedger {
  const transport = { close: jest.fn().mockResolvedValue(undefined) };
  const create = jest.fn().mockResolvedValue(transport);
  const info = keys.bitcoinAccount();
  const client: jest.Mocked<LedgerAppClientLike> = {
    getMasterFingerprint: jest.fn().mockResolvedValue(info.fingerprint),
    getExtendedPubkey: jest.fn().mockResolvedValue(info.xpub),
    getWalletAddress: jest.fn(async (_policy, _hmac, change, index) => keys.bitcoinAddress(change as 0, index).address),
    signPsbt: jest.fn(async (psbt: string) =>
      deviceSignatures(psbt).map(
        ({ index, pubkey, signature }) =>
          [index, { pubkey: Buffer.from(pubkey), signature: Buffer.from(signature) }] as [
            number,
            LedgerPartialSignature,
          ],
      ),
    ),
  };
  const policies: unknown[][] = [];
  class AppClient {
    constructor(readonly transport: unknown) {
      return client as unknown as AppClient;
    }
  }
  class DefaultWalletPolicy {
    constructor(...args: unknown[]) {
      policies.push(args);
    }
  }
  const lib = { AppClient, DefaultWalletPolicy };
  const imports = {
    ledgerWebHid: async () => ({ default: { create } }),
    ledgerWebBle: async () => ({ default: { default: { create } } }),
    ledgerBitcoin: async () => lib,
  };
  return { transport, create, client, policies, imports };
}

const signer = (fake: FakeLedger, options: Record<string, unknown> = {}) =>
  new LedgerSigner({ bitcoinNetwork: 'regtest', gate: GATE, imports: fake.imports, ...options });

describe('LedgerSigner', () => {
  it('connects over WebHID and reads the account with the standard wpkh policy', async () => {
    const fake = fakeLedger();
    const ledger = signer(fake);
    expect(ledger.device).toBe('ledger');
    expect(ledger.bitcoinNetwork).toBe('regtest');
    expect(ledger.accountPath).toBe("m/84'/1'/0'");
    expect(ledger.account()).toBeUndefined();
    const account = await ledger.connect();
    expect(account.bitcoinAccount()).toEqual(INFO);
    expect(ledger.account()).toBe(account);
    expect(fake.client.getExtendedPubkey).toHaveBeenCalledWith("m/84'/1'/0'", false);
    expect(fake.policies).toEqual([['wpkh(@0/**)', `[${INFO.fingerprint}/84'/1'/0']${INFO.xpub}`]]);
  });

  it('connects over Web Bluetooth and to another account', async () => {
    const fake = fakeLedger();
    fake.client.getExtendedPubkey.mockResolvedValue(
      KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' }).bitcoinAccount().xpub,
    );
    // The Web Bluetooth signer loads only the BLE transport, never the WebHID one.
    const ble = new LedgerBleSigner({
      bitcoinNetwork: 'regtest',
      gate: GATE,
      account: 0,
      imports: { ...fake.imports, ledgerWebHid: () => Promise.reject(new Error('not installed')) },
    });
    expect(ble).toBeInstanceOf(LedgerBaseSigner);
    expect(BleBaseSigner).toBe(LedgerBaseSigner);
    expect(signer(fake)).toBeInstanceOf(LedgerBaseSigner);
    await ble.connect();
    expect(fake.create).toHaveBeenCalledTimes(1);
    const hidOnly = signer(fake, { imports: { ...fake.imports, ledgerWebBle: () => Promise.reject(new Error('x')) } });
    await expect(hidOnly.connect()).resolves.toBeDefined();
    await expect(signer(fake, { account: 1 }).connect()).rejects.toMatchObject({ code: 'invalid-xpub' });
    expect(() => signer(fake, { account: -1 })).toThrow(expect.objectContaining({ code: 'invalid-derivation-path' }));
    expect(() => signer(fake, { account: 2 ** 31 })).toThrow(
      expect.objectContaining({ code: 'invalid-derivation-path' }),
    );
    expect(() => new LedgerSigner({ bitcoinNetwork: 'regtest' })).toThrow(
      expect.objectContaining({ code: 'network-not-allowed' }),
    );
  });

  it('reports a missing SDK or one of another shape, without its error text', async () => {
    const fake = fakeLedger();
    const missing = signer(fake, {
      imports: { ...fake.imports, ledgerWebHid: () => Promise.reject(new TypeError('x')) },
    });
    const error = await missing.connect().catch((caught) => caught);
    expect(error).toBeInstanceOf(HardwareSdkUnavailableError);
    expect(error).toMatchObject({ code: 'hardware-sdk-unavailable', sdk: 'ledgerWebHid', causeKind: 'TypeError' });
    await expect(
      signer(fake, { imports: { ...fake.imports, ledgerWebHid: async () => ({}) } }).connect(),
    ).rejects.toMatchObject({ sdk: 'ledgerWebHid', causeKind: 'shape' });
    await expect(
      signer(fake, { imports: { ...fake.imports, ledgerBitcoin: async () => ({ AppClient: class {} }) } }).connect(),
    ).rejects.toMatchObject({ sdk: 'ledgerBitcoin', causeKind: 'shape' });
    await expect(
      signer(fake, { imports: { ...fake.imports, ledgerBitcoin: async () => undefined } }).connect(),
    ).rejects.toMatchObject({ sdk: 'ledgerBitcoin', causeKind: 'shape' });
  });

  it('turns device refusals into hardware-cancelled and other failures into hardware-device-error', async () => {
    const fake = fakeLedger();
    fake.create.mockRejectedValueOnce(Object.assign(new Error('denied'), { statusCode: 0x6985 }));
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-cancelled', device: 'ledger' });
    fake.create.mockRejectedValueOnce(new Error('No device selected'));
    const error = await signer(fake)
      .connect()
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(HardwareWalletError);
    expect(error).toMatchObject({ code: 'hardware-device-error', message: 'No device selected' });
    fake.create.mockRejectedValueOnce(null);
    await expect(signer(fake).connect()).rejects.toMatchObject({ message: 'The device call failed' });
  });

  it('closes the transport when reading the account fails, also when closing fails', async () => {
    const fake = fakeLedger();
    fake.client.getExtendedPubkey.mockResolvedValueOnce(ring('mainnet').bitcoinAccount().xpub);
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'invalid-xpub' });
    expect(fake.transport.close).toHaveBeenCalledTimes(1);
    fake.client.getMasterFingerprint.mockRejectedValueOnce(Object.assign(new Error('locked'), { statusCode: 0x5501 }));
    fake.transport.close.mockRejectedValueOnce(new Error('gone'));
    await expect(signer(fake).connect()).rejects.toMatchObject({ code: 'hardware-cancelled' });
  });

  it('shows an address on the device and compares it with the derived one', async () => {
    const fake = fakeLedger();
    const ledger = signer(fake);
    await expect(ledger.showAddress(0, 0)).rejects.toMatchObject({ code: 'hardware-not-connected' });
    await ledger.connect();
    await expect(ledger.showAddress(1, 4)).resolves.toBe(RING.bitcoinAddress(1, 4).address);
    expect(fake.client.getWalletAddress).toHaveBeenLastCalledWith(
      fake.policies[0] && expect.anything(),
      null,
      1,
      4,
      true,
    );
    // The Bitcoin Test app shows a regtest address with the testnet prefix.
    fake.client.getWalletAddress.mockResolvedValueOnce(ring('testnet4').bitcoinAddress(0, 2).address);
    await expect(ledger.showAddress(0, 2)).resolves.toBe(RING.bitcoinAddress(0, 2).address);
    fake.client.getWalletAddress.mockResolvedValueOnce(RING.bitcoinAddress(0, 3).address);
    await expect(ledger.showAddress(0, 2)).rejects.toMatchObject({ code: 'hardware-address-mismatch' });
    fake.client.getWalletAddress.mockResolvedValueOnce(42 as unknown as string);
    await expect(ledger.showAddress(0, 2)).rejects.toMatchObject({ code: 'hardware-address-mismatch' });
    fake.client.getWalletAddress.mockResolvedValueOnce(DESTINATION);
    await expect(ledger.showAddress(0, 2)).rejects.toMatchObject({ code: 'hardware-address-mismatch' });
  });

  it('signs a payment through BitcoinSend; only the verified signatures are used', async () => {
    const fake = fakeLedger();
    const ledger = signer(fake);
    const account = await ledger.connect();
    const prepare = prepareAnswer();
    const { api, bitcoinSubmit } = fakeWalletApi(prepare);
    const send = new BitcoinSend({ api, account, signer: ledger, now: NOW });
    const result = await send.send(SEND_PARAMS, () => true);
    expect(result.txid).toBe(prepare.txid);
    expect(result.signed.hex).toBe(signBitcoinPsbt(RING, prepare.psbt).hex);
    expect(bitcoinSubmit).toHaveBeenCalledTimes(1);
    expect(fake.client.signPsbt).toHaveBeenCalledWith(prepare.psbt, expect.anything(), null);
  });

  it.each(hostilePsbts())('hands the device what was checked alone: $name', async ({ psbt }) => {
    const fake = fakeLedger();
    const ledger = signer(fake);
    await ledger.connect();
    const checked = prepareAnswer().psbt;
    await ledger.signPsbt(psbt, signContext(checked));
    expect(fake.client.signPsbt.mock.calls.map(([asked]) => asked)).toEqual([checked]);
  });

  // As for the BitBox02: `BitcoinSend` asks its guard in the tick it calls the signer.
  it('makes its only request for a payment and an address in the tick of the call', async () => {
    const fake = fakeLedger();
    const ledger = signer(fake);
    await ledger.connect();
    const { psbt } = prepareAnswer();
    const requests = () =>
      Object.entries(fake.client).flatMap(([name, call]) => (call.mock.calls.length ? [name] : []));
    for (const [name, call] of [
      ['signPsbt', () => ledger.signPsbt(psbt, signContext(psbt))],
      ['getWalletAddress', () => ledger.showAddress(0, 0)],
    ] as const) {
      jest.clearAllMocks();
      const running = call();
      expect(requests()).toEqual([name]);
      await running;
      expect(requests()).toEqual([name]);
    }
  });

  it('refuses to sign before connecting or for another account', async () => {
    const fake = fakeLedger();
    const ledger = signer(fake);
    const { psbt } = prepareAnswer();
    await expect(ledger.signPsbt(psbt, signContext(psbt))).rejects.toMatchObject({ code: 'hardware-not-connected' });
    await ledger.connect();
    const other = BitcoinWatchAccount.fromKeyRing(
      KeyRing.fromMnemonic('legal winner thank year wave sausage worth useful legal winner thank yellow', {
        bitcoinNetwork: 'regtest',
        env: 'loc',
      }),
    );
    const context = signContext(psbt);
    const mismatch = { code: 'hardware-account-mismatch' };
    await expect(ledger.signPsbt(psbt, { ...context, account: other.bitcoinAccount() })).rejects.toMatchObject(
      mismatch,
    );
    await expect(ledger.signPsbt(psbt, { ...context, network: 'mainnet' })).rejects.toMatchObject(mismatch);
    await expect(
      ledger.signPsbt(psbt, { ...context, account: { ...INFO, fingerprint: '00000000' } }),
    ).rejects.toMatchObject(mismatch);
    await expect(
      ledger.signPsbt(psbt, { ...context, account: { ...INFO, path: "m/84'/1'/1'" } }),
    ).rejects.toMatchObject(mismatch);
    await expect(ledger.signPsbt(psbt, undefined as never)).rejects.toMatchObject(mismatch);
    expect(fake.client.signPsbt).not.toHaveBeenCalled();
  });

  it('refuses an invalid answer of the device', async () => {
    const fake = fakeLedger();
    const ledger = signer(fake);
    await ledger.connect();
    const { psbt } = prepareAnswer();
    const context = signContext(psbt);
    const [first] = deviceSignatures(psbt);
    const valid = { pubkey: first.pubkey, signature: first.signature };
    const answers: unknown[] = [
      'nonsense',
      ['not a pair'],
      [[2, valid]],
      [[-1, valid]],
      [[0.5, valid]],
      [[0, { ...valid, tapleafHash: new Uint8Array(32) }]],
      [[0, { ...valid, pubkey: 'ab' }]],
      [[0, { pubkey: valid.pubkey }]],
      [[0, undefined]],
      // The same key with two different signatures.
      [
        [0, valid],
        [0, { ...valid, signature: Uint8Array.from([...valid.signature.subarray(0, -2), 0x00, 0x01]) }],
      ],
    ];
    for (const answer of answers) {
      fake.client.signPsbt.mockResolvedValueOnce(answer as never);
      await expect(ledger.signPsbt(psbt, context)).rejects.toMatchObject({ code: 'hardware-invalid-answer' });
    }
  });

  it('disconnects, also when closing fails, and reconnects', async () => {
    const fake = fakeLedger();
    const ledger = signer(fake);
    await ledger.disconnect();
    await ledger.connect();
    await ledger.connect();
    expect(fake.transport.close).toHaveBeenCalledTimes(1);
    fake.transport.close.mockRejectedValueOnce(new Error('gone'));
    await ledger.disconnect();
    expect(ledger.account()).toBeUndefined();
    await expect(ledger.showAddress(0, 0)).rejects.toMatchObject({ code: 'hardware-not-connected' });
    expect(ACCOUNT.bitcoinAccount()).toEqual(INFO);
  });
});
