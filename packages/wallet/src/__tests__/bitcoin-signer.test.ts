import type { WalletApi, WalletBitcoinPrepare } from '@dfx.swiss/core';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { base64 } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { OutScript, SigHash, Transaction } from '@scure/btc-signer';
import {
  BitcoinSend,
  BitcoinWatchAccount,
  KeyRing,
  KeyRingPsbtSigner,
  bitcoinAccountDescriptor,
  buildBitcoinSendPsbt,
  describeBitcoinPsbt,
  describeBitcoinPsbtKeys,
  estimateBitcoinVsize,
  finalizeSignedBitcoinPsbt,
  signBitcoinPsbt,
  verifyBitcoinPrepare,
} from '../index';
import type { BitcoinPsbtSigner, PreparedBitcoinSend } from '../index';
import { hash160 } from '../derivation/bitcoin-keys';
import { bitcoinOutputScript } from '../signing/bitcoin-psbt';
import { FOREIGN_SCRIPT, fundingTransaction } from './bitcoin-funding';
import { DEVICE_WALLET } from './hardware/fixtures';

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const DESTINATION = 'bcrt1p8wpt9v4frpf3tkn0srd97pksgsxc5hs52lafxwru9kgeephvs7rqjeprhg';
const NOW = () => Date.parse('2026-11-28T00:00:00.000Z');

const ring = () => KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' });
const RING = ring();
const ACCOUNT = BitcoinWatchAccount.fromKeyRing(RING);
const RECEIVE0 = RING.bitcoinAddress(0, 0).address;
const RECEIVE1 = RING.bitcoinAddress(0, 1).address;
const CHANGE0 = RING.bitcoinAddress(1, 0).address;

/** The private key of a BIP-84 address of the ring, derived here independently of the code under test. */
function privateKey(chain: 0 | 1, index: number): Uint8Array {
  const master = HDKey.fromMasterSeed(mnemonicToSeedSync(ABANDON));
  return master.derive(`m/84'/1'/0'/${chain}/${index}`).privateKey as Uint8Array;
}

const FUND_A = fundingTransaction(
  [
    { script: FOREIGN_SCRIPT, amount: 1_000n },
    { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: 40_000n },
  ],
  { seed: 0x31 },
);
const FUND_B = fundingTransaction([{ script: bitcoinOutputScript(RECEIVE1, 'regtest'), amount: 25_000n }], {
  seed: 0x32,
});

interface PrepareOptions {
  /** Transforms the built PSBT before it is reported, e.g. to drop derivations. */
  edit?: (tx: Transaction) => void;
  changeIndex?: number;
  feeRate?: number;
  /** The destination (default `DESTINATION`); wallet-api gives it no derivation, also when it is an own address. */
  to?: string;
}

/**
 * A prepare answer with BIP-32 derivation on inputs and change (as wallet-api#95 adds it): built by
 * `buildBitcoinSendPsbt` of the ring, reported consistently with the PSBT.
 */
function prepareAnswer(options: PrepareOptions = {}): WalletBitcoinPrepare {
  const feeRate = options.feeRate ?? 2;
  const built = buildBitcoinSendPsbt(RING, {
    to: options.to ?? DESTINATION,
    amount: 50_000,
    feeRate,
    changeIndex: options.changeIndex ?? 0,
    utxos: [
      { txid: FUND_A.txid, vout: 1, value: 40_000, address: RECEIVE0, rawTransaction: FUND_A.hex },
      { txid: FUND_B.txid, vout: 0, value: 25_000, address: RECEIVE1, rawTransaction: FUND_B.hex },
    ],
  });
  const tx = Transaction.fromPSBT(base64.decode(built.psbt));
  options.edit?.(tx);
  const psbt = base64.encode(tx.toPSBT(0));
  const change = built.outputs.find((output) => output.change);
  const changeAddress = RING.bitcoinAddress(1, options.changeIndex ?? 0).address;
  return {
    prepareId: '66666666-6666-4666-8666-666666666666',
    expiresAt: '2026-11-28T00:10:00.000Z',
    blockchain: 'BitcoinRegtest',
    psbt,
    txid: bytesToHex(sha256(sha256(tx.unsignedTx)).reverse()),
    destination: options.to ?? DESTINATION,
    amount: 50_000,
    fee: Number(built.fee),
    feeRate,
    change: Number(change?.amount ?? 0n),
    changeAddress,
    changeAddedToFee: 0,
    vsize: estimateBitcoinVsize(built).max,
    rbf: true,
    totalInput: 65_000,
    uneconomicalUtxos: 0,
    inputs: built.inputs.map((input) => ({
      txid: input.txid,
      vout: input.vout,
      value: Number(input.amount),
      address: input.vout === 1 ? RECEIVE0 : RECEIVE1,
    })),
    outputs: built.outputs.map((output) => ({
      address: output.address as string,
      value: Number(output.amount),
      kind: output.change ? ('change' as const) : ('destination' as const),
    })),
  };
}

function fakeApi(prepare: WalletBitcoinPrepare, submittedTxid?: (hex: string) => string) {
  const bitcoinPrepare = jest.fn().mockResolvedValue(prepare);
  const bitcoinSubmit = jest.fn(async (_chain: string, request: { transactionHex: string }) => ({
    txid: submittedTxid
      ? submittedTxid(request.transactionHex)
      : Transaction.fromRaw(hexBytes(request.transactionHex)).id,
    status: 'queued',
    alreadySubmitted: false,
  }));
  const bitcoinAccount = jest.fn().mockResolvedValue({});
  const bitcoinFees = jest.fn();
  const bitcoinCancelPrepare = jest.fn().mockResolvedValue(undefined);
  return {
    api: { bitcoinPrepare, bitcoinSubmit, bitcoinAccount, bitcoinFees, bitcoinCancelPrepare } as unknown as WalletApi,
    bitcoinPrepare,
    bitcoinSubmit,
    bitcoinAccount,
    bitcoinCancelPrepare,
  };
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) as string[], (byte) => parseInt(byte, 16));
}

const PAYMENT = { destination: DESTINATION, amount: 50_000, feeRateSatPerVb: 2 };
/** With `keys`: the addresses of the ring. */
const KEY_PARAMS = { ...PAYMENT, addresses: [RECEIVE0, RECEIVE1], changeAddress: CHANGE0 };
/** With `account` and `signer`: the account's wallet as the wallet list answers it. */
const PARAMS = { ...PAYMENT, wallet: DEVICE_WALLET };

const expectation = (prepare: WalletBitcoinPrepare) => ({
  blockchain: 'BitcoinRegtest' as const,
  addresses: [RECEIVE0, RECEIVE1],
  changeAddress: prepare.changeAddress as string,
  destination: DESTINATION,
  amount: 50_000n,
  feeRate: { satPerVb: 2, exact: true },
});

/** A PSBT whose inputs carry partial signatures made with the independently derived keys. */
function partiallySigned(psbt: string, sign: (tx: Transaction) => void = signBoth): string {
  const tx = Transaction.fromPSBT(base64.decode(psbt));
  sign(tx);
  return base64.encode(tx.toPSBT(0));
}

function signBoth(tx: Transaction): void {
  tx.signIdx(privateKey(0, 0), 0, [SigHash.ALL]);
  tx.signIdx(privateKey(0, 1), 1, [SigHash.ALL]);
}

describe('BitcoinWatchAccount', () => {
  const info = RING.bitcoinAccount();

  it('derives the same addresses as the ring it views, without a private key', () => {
    expect(ACCOUNT.bitcoinNetwork).toBe('regtest');
    expect(ACCOUNT.scriptType).toBe('p2wpkh');
    expect(ACCOUNT.bitcoinAccount()).toEqual(info);
    for (const chain of [0, 1] as const) {
      for (const index of [0, 7])
        expect(ACCOUNT.bitcoinAddress(chain, index)).toEqual(RING.bitcoinAddress(chain, index));
    }
    expect(ACCOUNT.originKey()).toBe(`[${info.fingerprint}/84'/1'/0']${info.xpub}`);
    // The registration of wallet-api's descriptor route: the same descriptor the ring registers for itself.
    expect(ACCOUNT.descriptor()).toBe(bitcoinAccountDescriptor(RING).multipath);
    expect(ACCOUNT.descriptor()).toMatch(/^wpkh\(\[[0-9a-f]{8}\/84h\/1h\/0h\]tpub\w+\/<0;1>\/\*\)#[a-z0-9]{8}$/);
    expect(Object.values(ACCOUNT).some((value) => value instanceof Uint8Array)).toBe(false);
  });

  it('reads an xpub with its key origin; h and upper-case fingerprints are accepted', () => {
    const account = BitcoinWatchAccount.fromXpub(
      { bitcoinNetwork: 'regtest', xpub: info.xpub, fingerprint: info.fingerprint.toUpperCase(), path: 'm/84h/1h/0h' },
      { env: 'loc' },
    );
    expect(account.bitcoinAccount()).toEqual(info);
    expect(account.bitcoinAddress(1, 3).address).toBe(RING.bitcoinAddress(1, 3).address);
    const mainnet = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const main = BitcoinWatchAccount.fromXpub({
      ...mainnet.bitcoinAccount(),
      bitcoinNetwork: 'mainnet',
      scriptType: 'p2wpkh',
    });
    expect(main.bitcoinAddress(0, 0).address).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
  });

  it('refuses what is not a BIP-84 account xpub of the network', () => {
    const base = {
      bitcoinNetwork: 'regtest' as const,
      xpub: info.xpub,
      fingerprint: info.fingerprint,
      path: info.path,
    };
    const gate = { env: 'loc' as const };
    const code = (input: unknown, withGate = true) => {
      try {
        BitcoinWatchAccount.fromXpub(input as never, withGate ? gate : undefined);
      } catch (error) {
        return (error as { code: string }).code;
      }
      return 'none';
    };
    expect(code(undefined)).toBe('invalid-network');
    expect(code({ ...base, bitcoinNetwork: 'signet' })).toBe('invalid-network');
    expect(code(base, false)).toBe('network-not-allowed');
    expect(code({ ...base, scriptType: 'p2tr' })).toBe('unsupported-script-type');
    expect(code({ ...base, path: 84 })).toBe('invalid-derivation-path');
    expect(code({ ...base, path: "m/49'/1'/0'" })).toBe('invalid-derivation-path');
    expect(code({ ...base, path: "m/84'/0'/0'" })).toBe('invalid-derivation-path');
    expect(code({ ...base, path: "m/84'/1'/2147483648'" })).toBe('invalid-derivation-path');
    expect(code({ ...base, fingerprint: 12 })).toBe('invalid-fingerprint');
    expect(code({ ...base, fingerprint: 'abc' })).toBe('invalid-fingerprint');
    expect(code({ ...base, xpub: 'xpub-nonsense' })).toBe('invalid-xpub');
    // A mainnet xpub on regtest: other version bytes.
    const mainnet = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' }).bitcoinAccount().xpub;
    expect(code({ ...base, xpub: mainnet })).toBe('invalid-xpub');
    const master = HDKey.fromMasterSeed(mnemonicToSeedSync(ABANDON), { private: 0x04358394, public: 0x043587cf });
    expect(code({ ...base, xpub: master.derive(info.path).privateExtendedKey })).toBe('invalid-xpub');
    // Depth 4 (the receive chain) and another account index are not the node of the path.
    expect(code({ ...base, xpub: master.derive(`${info.path}/0`).publicExtendedKey })).toBe('invalid-xpub');
    expect(code({ ...base, path: "m/84'/1'/1'" })).toBe('invalid-xpub');
  });

  it('refuses an invalid chain or index', () => {
    expect(() => ACCOUNT.bitcoinAddress(2 as 0, 0)).toThrow(
      expect.objectContaining({ code: 'invalid-derivation-path' }),
    );
    expect(() => ACCOUNT.bitcoinAddress(0, -1)).toThrow(expect.objectContaining({ code: 'invalid-derivation-path' }));
  });
});

describe('PSBT checks against a public-only account', () => {
  it('describes a PSBT with derivations like the ring does and names its keys', () => {
    const { psbt } = prepareAnswer();
    expect(describeBitcoinPsbt(ACCOUNT, psbt)).toEqual(describeBitcoinPsbt(RING, psbt));
    const { summary, keys } = describeBitcoinPsbtKeys(ACCOUNT, psbt);
    expect(summary.outputs.map((output) => output.change)).toEqual([false, true]);
    expect(keys.inputs.map((key) => key.path)).toEqual(["m/84'/1'/0'/0/0", "m/84'/1'/0'/0/1"]);
    expect(keys.inputs[0].publicKey).toEqual(RING.bitcoinAddress(0, 0).publicKey);
    expect(keys.outputs[0]).toBeUndefined();
    expect(keys.outputs[1]).toEqual({ path: "m/84'/1'/0'/1/0", publicKey: RING.bitcoinAddress(1, 0).publicKey });
    // The ring finds its keys also without derivations (wallet-api's passkey PSBTs).
    const bare = prepareAnswer({ edit: dropDerivations }).psbt;
    expect(describeBitcoinPsbtKeys(RING, bare).keys.inputs.map((key) => key.path)).toEqual([
      "m/84'/1'/0'/0/0",
      "m/84'/1'/0'/0/1",
    ]);
  });

  it('takes a payment to an own receive address without a derivation as a payment, like wallet-api builds it', () => {
    const own = RING.bitcoinAddress(0, 5).address;
    const { psbt } = prepareAnswer({ to: own });
    const { summary, keys } = describeBitcoinPsbtKeys(ACCOUNT, psbt);
    expect(summary.outputs.map((output) => [output.address, output.change])).toEqual([
      [own, false],
      [CHANGE0, true],
    ]);
    expect(keys.outputs[0]).toBeUndefined();
    expect(keys.outputs[1]?.path).toBe("m/84'/1'/0'/1/0");
    expect(summary).toEqual(describeBitcoinPsbt(RING, psbt));
  });

  it('requires a derivation on every input and on the change', () => {
    const noInput = prepareAnswer({ edit: (tx) => tx.updateInput(1, { bip32Derivation: undefined }, true) }).psbt;
    expect(() => describeBitcoinPsbt(ACCOUNT, noInput)).toThrow(
      expect.objectContaining({ code: 'missing-derivation' }),
    );
    const noChange = prepareAnswer({ edit: (tx) => tx.updateOutput(1, { bip32Derivation: undefined }, true) }).psbt;
    expect(() => describeBitcoinPsbt(ACCOUNT, noChange)).toThrow(
      expect.objectContaining({ code: 'missing-derivation' }),
    );
    // A derivation of another fingerprint does not count.
    const otherFingerprint = prepareAnswer({
      edit: (tx) => {
        const [[publicKey, { path }]] = tx.getInput(0).bip32Derivation as [Uint8Array, { path: number[] }][];
        tx.updateInput(0, { bip32Derivation: undefined }, true);
        tx.updateInput(0, { bip32Derivation: [[publicKey, { fingerprint: 1, path }]] }, true);
      },
    }).psbt;
    expect(() => describeBitcoinPsbt(ACCOUNT, otherFingerprint)).toThrow(
      expect.objectContaining({ code: 'missing-derivation' }),
    );
  });

  it('refuses an input of another wallet', () => {
    const other = KeyRing.fromMnemonic('legal winner thank year wave sausage worth useful legal winner thank yellow', {
      bitcoinNetwork: 'regtest',
      env: 'loc',
    });
    const { psbt } = prepareAnswer();
    expect(() => describeBitcoinPsbt(BitcoinWatchAccount.fromKeyRing(other), psbt)).toThrow(
      expect.objectContaining({ code: 'foreign-input' }),
    );
  });

  it('verifies a prepare against the account and requires the change on the change chain', () => {
    const prepare = prepareAnswer();
    expect(verifyBitcoinPrepare(ACCOUNT, prepare, expectation(prepare)).fee).toBe(BigInt(prepare.fee));
    // Change to a receive address of the account: named on chain 0, not as change.
    const onReceive = prepareAnswer({
      edit: (tx) => {
        const script = bitcoinOutputScript(RECEIVE1, 'regtest');
        const change = tx.getOutput(1);
        tx.updateOutput(1, { script, bip32Derivation: undefined }, true);
        tx.updateOutput(1, {
          bip32Derivation: [
            [
              RING.bitcoinAddress(0, 1).publicKey,
              {
                fingerprint: parseInt(RING.bitcoinAccount().fingerprint, 16),
                path: [0x80000054, 0x80000001, 0x80000000, 0, 1],
              },
            ],
          ],
        });
        expect(change.amount).toBeGreaterThan(0n);
      },
    });
    const reported = {
      ...onReceive,
      changeAddress: RECEIVE1,
      outputs: onReceive.outputs.map((output) =>
        output.kind === 'change' ? { ...output, address: RECEIVE1 } : output,
      ),
    };
    expect(() =>
      verifyBitcoinPrepare(ACCOUNT, reported, { ...expectation(reported), changeAddress: RECEIVE1 }),
    ).toThrow(
      expect.objectContaining({ code: 'prepare-mismatch', message: 'Output 1 is not named as change of this account' }),
    );
    // The ring accepts the same, as before.
    expect(() =>
      verifyBitcoinPrepare(RING, reported, { ...expectation(reported), changeAddress: RECEIVE1 }),
    ).not.toThrow();
  });
});

function dropDerivations(tx: Transaction): void {
  for (let i = 0; i < tx.inputsLength; i++) tx.updateInput(i, { bip32Derivation: undefined }, true);
  for (let i = 0; i < tx.outputsLength; i++) tx.updateOutput(i, { bip32Derivation: undefined }, true);
}

describe('finalizeSignedBitcoinPsbt', () => {
  const { psbt, txid } = prepareAnswer();

  it('takes verified partial signatures and finalizes the checked PSBT', () => {
    const signed = finalizeSignedBitcoinPsbt(ACCOUNT, psbt, partiallySigned(psbt));
    const reference = signBitcoinPsbt(RING, psbt);
    expect(signed.txid).toBe(txid);
    expect(signed.hex).toBe(reference.hex);
    expect(signed.fee).toBe(reference.fee);
    // Bytes are accepted for both PSBTs; a finalized answer (witness) counts as well.
    expect(finalizeSignedBitcoinPsbt(ACCOUNT, base64.decode(psbt), base64.decode(reference.psbt)).hex).toBe(
      reference.hex,
    );
  });

  it('ignores everything of the signed PSBT but the signatures', () => {
    const answer = partiallySigned(psbt, (tx) => {
      signBoth(tx);
      tx.updateOutput(0, { bip32Derivation: undefined }, true);
      tx.updateInput(0, { sighashType: SigHash.ALL }, true);
    });
    expect(finalizeSignedBitcoinPsbt(ACCOUNT, psbt, answer).txid).toBe(txid);
  });

  it('refuses another transaction or an unreadable answer', () => {
    expect(() => finalizeSignedBitcoinPsbt(ACCOUNT, psbt, 'not a psbt')).toThrow(
      expect.objectContaining({ code: 'signed-psbt-mismatch' }),
    );
    const other = prepareAnswer({ feeRate: 3 }).psbt;
    expect(() => finalizeSignedBitcoinPsbt(ACCOUNT, psbt, partiallySigned(other))).toThrow(
      expect.objectContaining({ code: 'signed-psbt-mismatch' }),
    );
  });

  it('refuses a missing signature or one of another key', () => {
    const one = partiallySigned(psbt, (tx) => tx.signIdx(privateKey(0, 0), 0, [SigHash.ALL]));
    expect(() => finalizeSignedBitcoinPsbt(ACCOUNT, psbt, one)).toThrow(
      expect.objectContaining({ code: 'signature-missing' }),
    );
    // A witness of another public key.
    const foreignWitness = partiallySigned(psbt, (tx) => {
      signBoth(tx);
      const signature = (tx.getInput(1).partialSig as [Uint8Array, Uint8Array][])[0][1];
      tx.updateInput(1, { partialSig: undefined }, true);
      tx.updateInput(1, { finalScriptWitness: [signature, RING.bitcoinAddress(0, 5).publicKey] });
    });
    expect(() => finalizeSignedBitcoinPsbt(ACCOUNT, psbt, foreignWitness)).toThrow(
      expect.objectContaining({ code: 'signature-missing' }),
    );
  });

  it('refuses a signature that does not verify, has no SIGHASH_ALL byte, high S or no DER form', () => {
    const replace = (make: (signature: Uint8Array) => Uint8Array) =>
      partiallySigned(psbt, (tx) => {
        signBoth(tx);
        const [[publicKey, signature]] = tx.getInput(0).partialSig as [Uint8Array, Uint8Array][];
        tx.updateInput(0, { partialSig: undefined }, true);
        tx.updateInput(0, { partialSig: [[publicKey, make(signature)]] });
      });
    const invalid = expect.objectContaining({ code: 'invalid-signature' });
    // A valid signature of input 1 does not verify for input 0.
    const otherDigest = partiallySigned(psbt, (tx) => {
      signBoth(tx);
      const [[, signature]] = tx.getInput(1).partialSig as [Uint8Array, Uint8Array][];
      tx.updateInput(0, { partialSig: undefined }, true);
      tx.updateInput(0, { partialSig: [[RING.bitcoinAddress(0, 0).publicKey, signature]] });
    });
    expect(() => finalizeSignedBitcoinPsbt(ACCOUNT, psbt, otherDigest)).toThrow(invalid);
    expect(() =>
      finalizeSignedBitcoinPsbt(
        ACCOUNT,
        psbt,
        replace((signature) => Uint8Array.from([...signature.subarray(0, -1), 0x83])),
      ),
    ).toThrow(invalid);
    expect(() =>
      finalizeSignedBitcoinPsbt(
        ACCOUNT,
        psbt,
        replace(() => Uint8Array.of(0x30, 0x01)),
      ),
    ).toThrow(invalid);
    expect(() =>
      finalizeSignedBitcoinPsbt(
        ACCOUNT,
        psbt,
        replace(() => Uint8Array.from([...new Uint8Array(70).fill(0x30), 0x01])),
      ),
    ).toThrow(invalid);
    const highS = replace((signature) => {
      const parsed = secp256k1.Signature.fromDER(signature.subarray(0, -1));
      const flipped = new secp256k1.Signature(parsed.r, secp256k1.CURVE.n - parsed.s);
      return Uint8Array.from([...flipped.toDERRawBytes(), 0x01]);
    });
    expect(() => finalizeSignedBitcoinPsbt(ACCOUNT, psbt, highS)).toThrow(invalid);
  });
});

describe('BitcoinSend with an account and a signer', () => {
  it('prepares, has the signer sign, finalizes and submits the raw transaction', async () => {
    const prepare = prepareAnswer();
    const { api, bitcoinSubmit, bitcoinPrepare } = fakeApi(prepare);
    const calls: Parameters<BitcoinPsbtSigner['signPsbt']>[] = [];
    const signer: BitcoinPsbtSigner = {
      signPsbt: async (...args) => {
        calls.push(args);
        return partiallySigned(args[0]);
      },
    };
    const send = new BitcoinSend({ api, account: ACCOUNT, signer, token: 't', now: NOW });
    expect(send.blockchain).toBe('BitcoinRegtest');
    const result = await send.send(PARAMS, () => true);
    expect(result.txid).toBe(prepare.txid);
    expect(result.signed.hex).toBe(signBitcoinPsbt(RING, prepare.psbt).hex);
    expect(bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: prepare.prepareId, transactionHex: result.signed.hex },
      't',
    );
    const [psbt, context] = calls[0];
    expect(psbt).toBe(prepare.psbt);
    expect(context.network).toBe('regtest');
    expect(context.account).toEqual(RING.bitcoinAccount());
    expect(context.summary).toEqual(result.prepared.summary);
    expect(context.keys.inputs.map((key) => key.path)).toEqual(["m/84'/1'/0'/0/0", "m/84'/1'/0'/0/1"]);
    expect(context.keys.outputs[1]?.path).toBe("m/84'/1'/0'/1/0");
    // A public-only account names its wallet, no address, and asks wallet-api for the derivations.
    expect(bitcoinPrepare.mock.calls[0][1]).toEqual({
      importId: DEVICE_WALLET.id,
      bip32Derivation: true,
      destination: DESTINATION,
      amount: '50000',
      feeRateSatPerVb: 2,
    });
  });

  it('pays an own receive address (allowOwnDestination) through the signer', async () => {
    const own = RING.bitcoinAddress(0, 5).address;
    const prepare = prepareAnswer({ to: own });
    const { api, bitcoinSubmit, bitcoinPrepare } = fakeApi(prepare);
    const send = new BitcoinSend({ api, account: ACCOUNT, signer: new KeyRingPsbtSigner(RING), now: NOW });
    const result = await send.send({ ...PARAMS, destination: own, allowOwnDestination: true }, () => true);
    expect(result.txid).toBe(prepare.txid);
    expect(bitcoinSubmit).toHaveBeenCalled();
    expect(bitcoinPrepare.mock.calls[0][1]).toMatchObject({ allowOwnDestination: true, bip32Derivation: true });
  });

  it('releases the prepared payment when the signer fails, and submits nothing', async () => {
    const prepare = prepareAnswer();
    const { api, bitcoinSubmit, bitcoinCancelPrepare } = fakeApi(prepare);
    const refused = new Error('The user rejected the payment on the device');
    const send = new BitcoinSend({
      api,
      account: ACCOUNT,
      signer: { signPsbt: jest.fn().mockRejectedValue(refused) },
      token: 't',
      now: NOW,
    });
    await expect(send.send(PARAMS, () => true)).rejects.toBe(refused);
    expect(bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', prepare.prepareId, 't');
    expect(bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('signs through the key ring signer as one implementation of the interface', async () => {
    const prepare = prepareAnswer();
    const { api } = fakeApi(prepare);
    const send = new BitcoinSend({ api, account: ACCOUNT, signer: new KeyRingPsbtSigner(RING), now: NOW });
    const prepared = await send.prepare(PARAMS);
    const signed = await send.signAsync(prepared);
    expect(signed.hex).toBe(signBitcoinPsbt(RING, prepare.psbt).hex);
    expect(() => send.sign(prepared)).toThrow(expect.objectContaining({ code: 'async-signer' }));
  });

  it('refuses a prepare without derivations before anything is signed', async () => {
    const prepare = prepareAnswer({ edit: dropDerivations });
    const { api } = fakeApi(prepare);
    const signPsbt = jest.fn();
    const send = new BitcoinSend({ api, account: ACCOUNT, signer: { signPsbt }, now: NOW });
    await expect(send.send(PARAMS, () => true)).rejects.toMatchObject({ code: 'missing-derivation' });
    expect(signPsbt).not.toHaveBeenCalled();
  });

  it.each(['without', 'with'])('asks no signer for a PSBT that is not the prepared txid, %s a gate', async (gate) => {
    const prepare = { ...prepareAnswer(), txid: 'ab'.repeat(32) };
    const { api, bitcoinSubmit, bitcoinCancelPrepare } = fakeApi(prepare);
    const signPsbt = jest.fn((psbt: string) => new KeyRingPsbtSigner(RING).signPsbt(psbt));
    const confirmTransaction = gate === 'with' ? jest.fn() : undefined;
    const send = new BitcoinSend({ api, account: ACCOUNT, signer: { signPsbt }, now: NOW, confirmTransaction });
    await expect(send.send(PARAMS, () => true)).rejects.toMatchObject({ code: 'txid-mismatch' });
    expect(signPsbt).not.toHaveBeenCalled();
    expect(bitcoinSubmit).not.toHaveBeenCalled();
    expect(bitcoinCancelPrepare).toHaveBeenCalled();
  });

  it('derives the receive addresses of the account', async () => {
    const { api, bitcoinAccount } = fakeApi(prepareAnswer());
    const send = new BitcoinSend({ api, account: ACCOUNT, signer: new KeyRingPsbtSigner(RING) });
    await send.receiveAccount();
    const [, request] = bitcoinAccount.mock.calls[0];
    expect(request.receiveAddresses[1]).toBe(RECEIVE1);
  });

  it('signAsync with keys signs as sign() does', async () => {
    const prepare = prepareAnswer();
    const { api } = fakeApi(prepare);
    const send = new BitcoinSend({ api, keys: ring(), now: NOW });
    const prepared: PreparedBitcoinSend = await send.prepare(KEY_PARAMS);
    expect((await send.signAsync(prepared)).hex).toBe(send.sign(prepared).hex);
  });

  it('needs keys, or an account and a signer', () => {
    const { api } = fakeApi(prepareAnswer());
    const invalid = expect.objectContaining({ code: 'invalid-options' });
    expect(() => new BitcoinSend({ api } as never)).toThrow(invalid);
    expect(() => new BitcoinSend({ api, account: ACCOUNT } as never)).toThrow(invalid);
    expect(() => new BitcoinSend({ api, account: ACCOUNT, signer: {} } as never)).toThrow(invalid);
  });
});

// The P2PKH script code of BIP-143 that the signature check uses, computed here from the public key.
it('signs the BIP-143 digest of the P2PKH script code', () => {
  const { psbt } = prepareAnswer();
  const tx = Transaction.fromPSBT(base64.decode(psbt));
  const publicKey = RING.bitcoinAddress(0, 0).publicKey;
  const scriptCode = OutScript.encode({ type: 'pkh', hash: hash160(publicKey) });
  const digest = tx.preimageWitnessV0(0, scriptCode, SigHash.ALL, 40_000n);
  const signature = secp256k1.sign(digest, privateKey(0, 0));
  expect(secp256k1.verify(signature, digest, publicKey)).toBe(true);
});
