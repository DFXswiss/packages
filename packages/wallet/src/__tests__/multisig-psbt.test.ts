import { base64 } from '@scure/base';
import { bip32Path, SigHash, Transaction } from '@scure/btc-signer';
import { bitcoinPsbtTxid, describeMultisigPsbt, estimateMultisigVsize, KeyRing, signMultisigPsbt } from '../index';
import {
  multisigSignatures,
  signedMultisigPsbt,
  signedMultisigPsbtFault,
  signerMultisigPsbt,
} from '../signing/multisig-psbt';
import { bytesToHex } from '../util/bytes';
import { replaceBytes } from './bitcoin-funding';
import { DESTINATION, ring } from './hardware/fixtures';
import {
  derivations,
  DEVICE_A,
  DEVICE_B,
  keyOf,
  multisigParts,
  multisigPrepare,
  multisigTransaction,
  signaturesOf,
  signedBy,
  WALLET,
  WALLET_KEY,
} from './multisig-fixtures';
import type { MultisigEdit } from './multisig-fixtures';

const RING: KeyRing = ring();
const { psbt: PSBT, txid: TXID } = multisigPrepare();
const [KEY, KEY_A] = [keyOf(WALLET_KEY), keyOf(DEVICE_A)];
const edited = (edit: MultisigEdit, options = {}) => multisigPrepare(options, edit).psbt;
/** The first input with `change` in its fields. */
const first = (change: object) => edited({ input: (fields, i) => (i === 0 ? { ...fields, ...change } : fields) });
const code = (run: () => unknown) => {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code: string }).code;
  }
};
const describeCode = (psbt: string) => code(() => describeMultisigPsbt(WALLET, psbt));
const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));

describe('describeMultisigPsbt', () => {
  it('tells what a payment spends and pays', () => {
    const { inputs, change } = multisigParts();
    const summary = describeMultisigPsbt(WALLET, PSBT);
    expect(summary).toEqual({
      network: 'regtest',
      inputs: inputs.map(({ address, amount, funding }, index) => ({
        txid: funding.txid,
        vout: 1,
        amount,
        chain: 0,
        index,
        script: bytesToHex(address.script),
      })),
      outputs: [
        { address: DESTINATION, amount: 50_000n, change: false, script: expect.stringMatching(/^5120/) },
        {
          address: change?.address,
          amount: 14_388n,
          change: true,
          changeIndex: 0,
          script: bytesToHex(change?.script as Uint8Array),
        },
      ],
      fee: 612n,
    });
    expect(describeMultisigPsbt(WALLET, base64.decode(PSBT))).toEqual(summary);
    expect(describeCode(first({ sighashType: SigHash.ALL }))).toBeUndefined();
  });

  it('takes an output for change only at an address of the change chain its derivation names', () => {
    const receive = WALLET.address(0, 5);
    const change = (index: number, output: object) =>
      describeMultisigPsbt(WALLET, edited({ output: (fields, i) => (i === index ? { ...fields, ...output } : fields) }))
        .outputs[index];
    // An own receive address, a recipient the PSBT names as an address of the wallet, and change without its derivation.
    expect(change(1, { ...receive, bip32Derivation: derivations(receive) })).toMatchObject({
      address: receive.address,
      change: false,
    });
    expect(change(0, { bip32Derivation: derivations(WALLET.address(1, 0)) })).toMatchObject({ change: false });
    expect(change(1, { bip32Derivation: undefined })).not.toHaveProperty('changeIndex');
    expect(change(1, { bip32Derivation: derivations(WALLET.address(1, 1)) }).change).toBe(false);
  });

  it('refuses an input that is not the wallet at the path its derivation names', () => {
    const own = derivations(WALLET.address(0, 0));
    const [publicKey, { fingerprint, path }] = own[0];
    const at = (steps: number[], print = fingerprint, key = publicKey) => ({
      bip32Derivation: [[key, { fingerprint: print, path: steps }]],
    });
    const account = path.slice(0, 4);
    const cases: [string, object][] = [
      ['no derivation', { bip32Derivation: undefined }],
      ['another index', at([...account, 0, 1])],
      ['the change chain', at([...account, 1, 0])],
      ['a chain that is none', at([...account, 2, 0])],
      ['a hardened index', at([...account, 0, 0x80000000])],
      ['a shorter path', at(path.slice(1))],
      ['another account', at([...bip32Path("m/48'/1'/1'/2'"), 0, 0])],
      ['another device', at(path, 0xdeadbeef)],
      ['the key of another address', at(path, fingerprint, derivations(WALLET.address(0, 9))[0][0])],
      ['no spent output', { witnessUtxo: undefined }],
    ];
    for (const [name, change] of cases) expect([name, describeCode(first(change))]).toEqual([name, 'foreign-input']);
    // One right derivation among others is enough.
    const foreign = [derivations(WALLET.address(0, 9))[0][0], { fingerprint: 1, path }];
    expect(describeCode(first({ bip32Derivation: [foreign, ...own] }))).toBeUndefined();
  });

  it('refuses an amount its previous transaction does not prove', () => {
    const swap = (from: string, to: string) => base64.encode(replaceBytes(base64.decode(PSBT), bytes(from), bytes(to)));
    expect(describeCode(first({ nonWitnessUtxo: undefined }))).toBe('missing-previous-transaction');
    // The witness UTXO of the first input says 40,001 sat.
    expect(describeCode(swap('01012b409c000000000000', '01012b419c000000000000'))).toBe('previous-output-mismatch');
    expect(describeCode(swap('51'.repeat(32), '52'.repeat(32)))).toBe('previous-transaction-mismatch');
  });

  it('refuses what cannot be a payment to sign', () => {
    const { inputs } = multisigParts();
    const twice = multisigTransaction({ ...multisigParts(), inputs: [inputs[0], inputs[0]] });
    const noInputs = new Transaction();
    noInputs.addOutput({ script: inputs[0].address.script, amount: 1_000n });
    const noOutputs = new Transaction();
    noOutputs.addInput(decode(PSBT).getInput(0));
    for (const tx of [twice, noInputs, noOutputs]) {
      expect(describeCode(base64.encode(tx.toPSBT(0)))).toBe('invalid-psbt');
    }
    const more = edited({ output: (fields, i) => (i === 0 ? { ...fields, amount: 60_000n } : fields) });
    for (const psbt of ['', 'x', more, signedBy(DEVICE_A, PSBT)]) expect(describeCode(psbt)).toBe('invalid-psbt');
    expect(describeCode(first({ sighashType: SigHash.NONE }))).toBe('unsupported-sighash');
  });
});

describe('signerMultisigPsbt', () => {
  it('builds the PSBT of a signer from what was proven, whatever else the given one says', () => {
    const other = derivations(WALLET.address(1, 9));
    const hostile = edited({
      input: (fields) => ({
        ...fields,
        bip32Derivation: [other[0], ...(fields.bip32Derivation as typeof other)],
        unknown: [[{ type: 0x77, key: new Uint8Array(1) }, new Uint8Array(1)]],
      }),
      // The recipient named as an address of the device, and a second name for the change.
      output: (fields) => ({
        ...fields,
        bip32Derivation: [other[1], ...((fields.bip32Derivation as typeof other) ?? [])],
      }),
    });
    const { psbt, summary } = signerMultisigPsbt(WALLET, hostile);
    expect(summary).toEqual(describeMultisigPsbt(WALLET, PSBT));
    expect(bitcoinPsbtTxid(psbt)).toBe(TXID);
    expect(psbt).toBe(signerMultisigPsbt(WALLET, PSBT).psbt);
    const tx = decode(psbt);
    for (const i of [0, 1]) {
      const input = tx.getInput(i);
      const address = WALLET.address(0, i);
      expect(input.bip32Derivation).toEqual(derivations(address));
      expect(input.witnessScript).toEqual(address.witnessScript);
      expect(input.nonWitnessUtxo).toBeDefined();
      expect(input.unknown).toBeUndefined();
    }
    expect(Object.keys(tx.getOutput(0)).sort()).toEqual(['amount', 'script']);
    expect(tx.getOutput(1).bip32Derivation).toEqual(derivations(WALLET.address(1, 0)));
  });
});

describe('the signatures of a signer', () => {
  const taken = multisigSignatures(WALLET, KEY_A, PSBT, signedBy(DEVICE_A, PSBT));

  it('are taken for its own key only', () => {
    const answer = signedBy(DEVICE_B, signedBy(DEVICE_A, PSBT));
    expect(multisigSignatures(WALLET, KEY_A, PSBT, answer)).toEqual(taken);
    expect(taken.key).toBe(KEY_A);
    expect(taken.signatures.map(bytesToHex)).toEqual(signaturesOf(signedBy(DEVICE_A, PSBT)));
  });

  it('are refused when one is missing, is not valid, or is of another transaction', () => {
    const answered = (answer: string) => code(() => multisigSignatures(WALLET, KEY_A, PSBT, answer));
    expect(answered(PSBT)).toBe('signature-missing');
    expect(answered(signedBy(DEVICE_B, PSBT))).toBe('signature-missing');
    const other = multisigPrepare({ amount: 49_999 }).psbt;
    expect(answered(signedBy(DEVICE_A, other))).toBe('signed-psbt-mismatch');
    expect(answered('no PSBT')).toBe('signed-psbt-mismatch');
    // The signatures of another payment in the right one.
    const wrong = decode(PSBT);
    const of = decode(signedBy(DEVICE_A, other));
    for (const i of [0, 1]) wrong.updateInput(i, { partialSig: of.getInput(i).partialSig }, true);
    expect(answered(base64.encode(wrong.toPSBT(0)))).toBe('invalid-signature');
  });

  it('go into a PSBT without previous transactions, which can be submitted once it has two', () => {
    const own = multisigSignatures(WALLET, KEY, PSBT, signMultisigPsbt(RING, WALLET, PSBT));
    const one = signedMultisigPsbt(WALLET, PSBT, [taken]);
    const both = signedMultisigPsbt(WALLET, PSBT, [taken, own]);
    expect(signaturesOf(both)).toEqual(
      expect.arrayContaining([...taken.signatures, ...own.signatures].map(bytesToHex)),
    );
    expect(decode(both).getInput(0).nonWitnessUtxo).toBeUndefined();
    expect(bitcoinPsbtTxid(both)).toBe(TXID);
    expect(signedMultisigPsbtFault(WALLET, PSBT, both)).toBeUndefined();
    expect(signedMultisigPsbtFault(WALLET, PSBT, one)).toBe('input 0 has 1 signatures');
    expect(signedMultisigPsbtFault(WALLET, PSBT, PSBT)).toBe('input 0 has 0 signatures');
    expect(signedMultisigPsbtFault(WALLET, PSBT, signedBy(DEVICE_B, both))).toBe('input 0 has 3 signatures');
    expect(signedMultisigPsbtFault(WALLET, PSBT, 'x')).toBe('it is not the prepared transaction');
    const invalid = 'a signature of input 0 is not a valid one of the wallet';
    const swapped = decode(PSBT);
    const [[keyA], [keyB]] = decode(both).getInput(0).partialSig as [Uint8Array, Uint8Array][];
    const [signature] = own.signatures;
    swapped.updateInput(0, { partialSig: [keyA, keyB].map((key): [Uint8Array, Uint8Array] => [key, signature]) }, true);
    expect(signedMultisigPsbtFault(WALLET, PSBT, base64.encode(swapped.toPSBT(0)))).toBe(invalid);
    // A key that is none of the wallet.
    const foreign = decode(one);
    foreign.updateInput(0, { partialSig: [[RING.bitcoinAddress(0, 0).publicKey, signature]] }, true);
    expect(signedMultisigPsbtFault(WALLET, PSBT, base64.encode(foreign.toPSBT(0)))).toBe(invalid);
  });

  it('make a transaction of the estimated size', () => {
    for (const options of [{}, { from: [[0, 0, 90_000]] as [0, 0, number][], changeIndex: null }]) {
      const { psbt } = multisigPrepare(options);
      const tx = decode(signedBy(DEVICE_A, signMultisigPsbt(RING, WALLET, psbt)));
      tx.finalize();
      const { min, max } = estimateMultisigVsize(describeMultisigPsbt(WALLET, psbt));
      expect(tx.vsize).toBeLessThanOrEqual(max);
      // A signature is a byte or two shorter now and then.
      expect(tx.vsize).toBeGreaterThanOrEqual(min - 1);
      expect(multisigPrepare(options).vsize).toBe(max);
    }
  });
});

describe('signMultisigPsbt', () => {
  it('signs nothing that is not proven', () => {
    expect(code(() => signMultisigPsbt(RING, WALLET, first({ bip32Derivation: undefined })))).toBe('foreign-input');
    expect(code(() => signMultisigPsbt(RING, WALLET, signedBy(DEVICE_A, PSBT)))).toBe('invalid-psbt');
  });
});
