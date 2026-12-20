import { selectUTXO, Transaction } from '@scure/btc-signer';
import { base64 } from '@scure/base';

// Partial mock: everything stays the real library; selectUTXO is wrapped so that a test can make the coin
// selection throw (its error path cannot be reached with valid inputs).
jest.mock('@scure/btc-signer', () => {
  const actual = jest.requireActual('@scure/btc-signer');
  return { ...actual, selectUTXO: jest.fn(actual.selectUTXO) };
});
import { KeyRing } from '../derivation/keyring';
import {
  bitcoinOutputScript,
  bitcoinPsbtTxid,
  btcSignerNetwork,
  buildBitcoinSendPsbt,
  describeBitcoinPsbt,
  signBitcoinPsbt,
} from '../signing/bitcoin-psbt';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { FOREIGN_SCRIPT, fundingTransaction, replaceBytes } from './bitcoin-funding';

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const RECEIVE0 = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk';
const RECEIVE1 = 'bcrt1qd7spv5q28348xl4myc8zmh983w5jx32cs707jh';
const CHANGE0 = 'bcrt1q9u62588spffmq4dzjxsr5l297znf3z6jkgnhsw';
const DESTINATION = 'bcrt1p8wpt9v4frpf3tkn0srd97pksgsxc5hs52lafxwru9kgeephvs7rqjeprhg';
const RBF = 0xfffffffd;

/**
 * Built with bitcoinjs-lib 6.1.7 (regtest), the way most PSBT builders do it for segwit inputs: inputs 1111…:0
 * (50 000 sat, receive 0) and 2222…:3 (30 000 sat, receive 1) with a witness UTXO only, no previous transaction.
 */
const BITCOINJS_WITNESS_ONLY =
  'cHNidP8BAKYCAAAAAhERERERERERERERERERERERERERERERERERERERERERAAAAAAD9////IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIi' +
  'IiIiIDAAAAAP3///8CYOoAAAAAAAAiUSA7grKyqRhTFdpvgNpfBtBEDYpeFFf6kzh8LZGchuyHhjhKAAAAAAAAFgAULzSqHPAKU7BVopGgOn1F' +
  '8KaYi1IAAAAAAAEBH1DDAAAAAAAAFgAU0MSj7wnpl7bpnjl+UY/j5BoRjKEiBgLnqyU3tdSelwMJquBunknzbOHJ/rvUTsjg0cygtPnDGRhzxd' +
  'oKVAAAgAEAAIAAAACAAAAAAAAAAAAAAQEfMHUAAAAAAAAWABRvoBZQCjxqc367Jg4t3KeLqSNFWCIGA+7tIFppAi/tSmKgJFfzaZsZwGv3S/gB' +
  'rMbZroS8FqnhGHPF2gpUAACAAQAAgAAAAIAAAAAAAQAAAAAAAA==';

/**
 * The signed transaction of `ownPsbt()`, signed and finalized with bitcoinjs-lib 6 (tiny-secp256k1 2, RFC 6979), not
 * with `@scure/btc-signer`: keys m/84'/1'/0'/0/0 and m/84'/1'/0'/0/1 of ABANDON, SIGHASH_ALL (BIP-143).
 */
const OWN_PSBT_SIGNED_BY_BITCOINJS =
  '020000000001024163f0eff77245de6a69545295f465e3d31cefd52c96f84dceda409f8cd67e530100000000fdffffff3122313d77c737d6' +
  '1805a7cdfa4ed2377099a7a3241f1cd6e025447e315f98ff0000000000fdffffff0260ea0000000000002251203b82b2b2a9185315da6f80' +
  'da5f06d0440d8a5e1457fa93387c2d919c86ec8786384a0000000000001600142f34aa1cf00a53b055a291a03a7d45f0a6988b5202483045' +
  '022100ced7bc94a73e201870137b5c18bc4937e97ce51cd1dbf01ffd86bbbd66fd12e902203bedcde68c3062b54ab041f516ad7d9dd9adc6' +
  'cdc811bf08571309074a3780cd012102e7ab2537b5d49e970309aae06e9e49f36ce1c9febbd44ec8e0d1cca0b4f9c31902483045022100c7' +
  '4d7cdb83f1fe4b52efde166b58ac1d4166b4888e3812067fa6623ee01a4996022031593097497ad68bddc91dfad873dacee32872eb551a2b' +
  '955632e1ae13f2aebd012103eeed205a69022fed4a62a02457f3699b19c06bf74bf801acc6d9ae84bc16a9e100000000';
const OWN_PSBT_TXID = '8340e12e07c45e914dcad401562c41dfd77d85b912c1654c626d03475c2fe48e';

const script = (address: string) => bitcoinOutputScript(address, 'regtest');

/** Pays 50 000 sat to receive 0 in output 1 (output 0 belongs to someone else). */
const FUND_A = fundingTransaction(
  [
    { script: FOREIGN_SCRIPT, amount: 1_000n },
    { script: script(RECEIVE0), amount: 50_000n },
  ],
  { seed: 0x11 },
);
/** Pays 30 000 sat to receive 1 in output 0. */
const FUND_B = fundingTransaction([{ script: script(RECEIVE1), amount: 30_000n }], { seed: 0x22 });

function regtestRing(): KeyRing {
  return KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' });
}

function expectWalletError(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe(code);
    return;
  }
  throw new Error(`expected a WalletError with code ${code}, but nothing was thrown`);
}

interface OwnPsbtOptions {
  /** Amount the witness UTXO of input 1 claims (default the real 30 000 sat). */
  witnessAmountB?: bigint;
  /** Script the witness UTXO of input 1 claims (default receive 1, as in the previous transaction). */
  witnessScriptB?: Uint8Array;
  /** Leave out the previous transaction of input 1. */
  omitPreviousB?: boolean;
  /** Change to change 0 (default 19 000 sat: 80 000 in, 60 000 to the destination, 1 000 sat fee). */
  change?: bigint;
  /** PSBT version (default 0; 2 is BIP-370, which the wallet refuses). */
  version?: 0 | 2;
}

/**
 * The serialized PSBT_IN_WITNESS_UTXO entry of a P2WPKH output: key length 1, key type 0x01, value length 31, then
 * the value (amount as 8 bytes little-endian, script with its length).
 */
function witnessUtxoEntry(amount: bigint, outputScript: Uint8Array): Uint8Array {
  const value = Buffer.alloc(8);
  value.writeBigUInt64LE(amount);
  return Buffer.concat([
    Buffer.of(0x01, 0x01, 8 + 1 + outputScript.length),
    value,
    Buffer.of(outputScript.length),
    outputScript,
  ]);
}

/**
 * A PSBT the way wallet-api builds it with this fix: every input with witness UTXO and previous transaction.
 *
 * The PSBT is always built with the true witness UTXO of input 1; a manipulated one (`witnessAmountB`,
 * `witnessScriptB`, same script length) is patched into the serialized bytes afterwards. `@scure/btc-signer` refuses
 * a witness UTXO that differs from its previous transaction not only when decoding, but for version 2 already in
 * `toPSBT` (`validateInput: witnessUtxo different from nonWitnessUtxo`), so building the manipulated input directly
 * would throw in this helper instead of reaching the code under test.
 */
function ownPsbt(options: OwnPsbtOptions = {}): Uint8Array {
  const network = btcSignerNetwork('regtest');
  const tx = new Transaction();
  tx.addInput({
    txid: FUND_A.txid,
    index: 1,
    sequence: RBF,
    witnessUtxo: { script: script(RECEIVE0), amount: 50_000n },
    nonWitnessUtxo: FUND_A.raw,
  });
  tx.addInput({
    txid: FUND_B.txid,
    index: 0,
    sequence: RBF,
    witnessUtxo: { script: script(RECEIVE1), amount: 30_000n },
    ...(options.omitPreviousB ? {} : { nonWitnessUtxo: FUND_B.raw }),
  });
  tx.addOutputAddress(DESTINATION, 60_000n, network);
  tx.addOutputAddress(CHANGE0, options.change ?? 19_000n, network);
  const psbt = tx.toPSBT(options.version ?? 0);
  if (options.witnessAmountB === undefined && options.witnessScriptB === undefined) return psbt;
  // The entry with its key prefix is unique: the same output inside FUND_B.raw is preceded by other bytes.
  return replaceBytes(
    psbt,
    witnessUtxoEntry(30_000n, script(RECEIVE1)),
    witnessUtxoEntry(options.witnessAmountB ?? 30_000n, options.witnessScriptB ?? script(RECEIVE1)),
  );
}

/** A one-input PSBT spending output 0 of `previous`, paying 49 000 sat to the destination (1 000 sat fee). */
function singleInputPsbt(previous: { txid: string; raw: Uint8Array }, witnessAmount = 50_000n): Uint8Array {
  const tx = new Transaction();
  tx.addInput({
    txid: previous.txid,
    index: 0,
    sequence: RBF,
    witnessUtxo: { script: script(RECEIVE0), amount: witnessAmount },
    nonWitnessUtxo: previous.raw,
  });
  tx.addOutputAddress(DESTINATION, 49_000n, btcSignerNetwork('regtest'));
  return tx.toPSBT(0);
}

describe('bitcoinPsbtTxid', () => {
  it('computes the txid of the signed transaction from the unsigned PSBT (independent signer as known answer)', () => {
    expect(bitcoinPsbtTxid(ownPsbt())).toBe(OWN_PSBT_TXID);
    expect(bitcoinPsbtTxid(base64.encode(ownPsbt()))).toBe(OWN_PSBT_TXID);
    expect(bitcoinPsbtTxid(ownPsbt())).toBe(signBitcoinPsbt(regtestRing(), ownPsbt()).txid);
    expectWalletError(() => bitcoinPsbtTxid('not base64!'), 'invalid-psbt');
  });
});

describe('signBitcoinPsbt', () => {
  afterEach(() => jest.restoreAllMocks());

  it('signs a PSBT whose inputs carry their previous transactions', () => {
    const signed = signBitcoinPsbt(regtestRing(), ownPsbt());
    // Byte for byte what an independent signer produces: same sighashes, amounts, keys and signatures.
    expect(signed.hex).toBe(OWN_PSBT_SIGNED_BY_BITCOINJS);
    expect(signed.txid).toBe(OWN_PSBT_TXID);
    expect(signed.fee).toBe(1000n);
    expect(signed.inputs).toEqual([
      {
        txid: FUND_A.txid,
        vout: 1,
        amount: 50_000n,
        path: "m/84'/1'/0'/0/0",
        script: '0014d0c4a3ef09e997b6e99e397e518fe3e41a118ca1',
      },
      {
        txid: FUND_B.txid,
        vout: 0,
        amount: 30_000n,
        path: "m/84'/1'/0'/0/1",
        script: '00146fa016500a3c6a737ebb260e2ddca78ba9234558',
      },
    ]);
    expect(signed.outputs).toEqual([
      expect.objectContaining({ address: DESTINATION, amount: 60_000n, change: false }),
      expect.objectContaining({ address: CHANGE0, amount: 19_000n, change: true }),
    ]);

    const tx = Transaction.fromRaw(Buffer.from(signed.hex, 'hex'));
    expect(tx.id).toBe(signed.txid);
    expect(tx.getInput(0).finalScriptWitness).toHaveLength(2);
    expect(tx.getInput(1).finalScriptWitness).toHaveLength(2);
    // The outpoints are the previous transactions' txids, serialized little-endian.
    expect(signed.hex).toContain(Buffer.from(FUND_A.txid, 'hex').reverse().toString('hex'));
    expect(signed.hex).toContain(Buffer.from(FUND_B.txid, 'hex').reverse().toString('hex'));
  });

  it('describes before signing, with the amounts of the previous transactions', () => {
    const summary = describeBitcoinPsbt(regtestRing(), base64.encode(ownPsbt()));
    expect(summary.network).toBe('regtest');
    expect(summary.fee).toBe(1000n);
    expect(summary.inputs.map((input) => input.amount)).toEqual([50_000n, 30_000n]);
  });

  it('refuses an input without its previous transaction (nonWitnessUtxo)', () => {
    expectWalletError(
      () => signBitcoinPsbt(regtestRing(), ownPsbt({ omitPreviousB: true })),
      'missing-previous-transaction',
    );
    expectWalletError(
      () => describeBitcoinPsbt(regtestRing(), ownPsbt({ omitPreviousB: true })),
      'missing-previous-transaction',
    );
    // A witness-UTXO-only PSBT of another builder is refused before anything is signed.
    expectWalletError(() => signBitcoinPsbt(regtestRing(), BITCOINJS_WITNESS_ONLY), 'missing-previous-transaction');
    expectWalletError(
      () => describeBitcoinPsbt(regtestRing(), base64.decode(BITCOINJS_WITNESS_ONLY)),
      'missing-previous-transaction',
    );
  });

  it('refuses a previous transaction that does not hash to the input txid', () => {
    // Same outputs, other locktime: another transaction than the one the outpoint names.
    const other = fundingTransaction([{ script: script(RECEIVE1), amount: 30_000n }], { seed: 0x22, lockTime: 1 });
    const swapped = replaceBytes(ownPsbt(), FUND_B.raw, other.raw);
    // @scure/btc-signer compares the hash with the txid only for a final previous transaction (every input with a
    // scriptSig or witness); this one has an empty scriptSig and no witness, so the decoded PSBT reaches the wallet.
    expect(Transaction.fromPSBT(swapped).inputsLength).toBe(2);
    expectWalletError(() => signBitcoinPsbt(regtestRing(), swapped), 'previous-transaction-mismatch');

    // The attack: witness UTXO understated by 10 000 sat and a made-up previous transaction that agrees with it.
    const forged = fundingTransaction([{ script: script(RECEIVE1), amount: 20_000n }], { seed: 0x22 });
    const understated = ownPsbt({ witnessAmountB: 20_000n, change: 9_000n });
    const lying = replaceBytes(understated, FUND_B.raw, forged.raw);
    expectWalletError(() => signBitcoinPsbt(regtestRing(), lying), 'previous-transaction-mismatch');
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), lying), 'previous-transaction-mismatch');
  });

  it('refuses a final previous transaction of another txid, which the library refuses as well', () => {
    // A confirmed transaction is final (here: witnesses on every input). The library refuses another final one as
    // undecodable; the raw check names the refusal.
    const real = fundingTransaction([{ script: script(RECEIVE0), amount: 50_000n }], { seed: 0x77, witness: true });
    const other = fundingTransaction([{ script: script(RECEIVE0), amount: 50_000n }], {
      seed: 0x77,
      witness: true,
      lockTime: 1,
    });
    const swapped = replaceBytes(singleInputPsbt(real), real.raw, other.raw);
    expect(() => Transaction.fromPSBT(swapped)).toThrow(/wrong txid/);
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), swapped), 'previous-transaction-mismatch');
    expectWalletError(() => signBitcoinPsbt(regtestRing(), swapped), 'previous-transaction-mismatch');

    // The attack with a final made-up previous transaction that agrees with an understated witness UTXO.
    const forged = fundingTransaction([{ script: script(RECEIVE0), amount: 40_000n }], { seed: 0x77, witness: true });
    const lying = replaceBytes(singleInputPsbt(real, 40_000n), real.raw, forged.raw);
    expect(() => Transaction.fromPSBT(lying)).toThrow(/wrong txid/);
    expectWalletError(() => signBitcoinPsbt(regtestRing(), lying), 'previous-transaction-mismatch');
  });

  it('refuses a witness UTXO that understates the amount of the spent output', () => {
    // Claimed: 70 000 in, 69 000 out, 1 000 sat fee. Real: 80 000 in, 11 000 sat fee.
    const understated = ownPsbt({ witnessAmountB: 20_000n, change: 9_000n });
    // @scure/btc-signer refuses this PSBT when decoding it, but without a code of its own (it would be invalid-psbt);
    // the wallet then compares the raw PSBT, so the refusal keeps its own code.
    expect(() => Transaction.fromPSBT(understated)).toThrow();
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), understated), 'previous-output-mismatch');
    expectWalletError(() => signBitcoinPsbt(regtestRing(), understated), 'previous-output-mismatch');
    // Overstated as well: the amount must be exact.
    expectWalletError(
      () => signBitcoinPsbt(regtestRing(), ownPsbt({ witnessAmountB: 30_001n })),
      'previous-output-mismatch',
    );
  });

  it('refuses a witness UTXO whose script is not the one of the spent output', () => {
    expectWalletError(
      () => signBitcoinPsbt(regtestRing(), ownPsbt({ witnessScriptB: script(RECEIVE0) })),
      'previous-output-mismatch',
    );
  });

  it('refuses an input that spends an output its previous transaction does not have', () => {
    // FUND_B has output 0 only; the outpoint of input 1 in the unsigned transaction is patched to output 1.
    const txid = Buffer.from(FUND_B.txid, 'hex').reverse();
    const psbt = replaceBytes(
      ownPsbt(),
      Buffer.concat([txid, Buffer.of(0, 0, 0, 0)]),
      Buffer.concat([txid, Buffer.of(1, 0, 0, 0)]),
    );
    expectWalletError(() => signBitcoinPsbt(regtestRing(), psbt), 'previous-output-mismatch');
  });

  it('refuses PSBT version 2 (BIP-370)', () => {
    // @scure/btc-signer writes PSBT_IN_PREVIOUS_TXID unreversed (display order: entry key 0x0e, value length 32, then
    // the display-order txid), while BIP-370 specifies internal order; a conforming builder's PSBT would name
    // another outpoint to the library than to its builder.
    const v2 = Buffer.from(ownPsbt({ version: 2 }));
    expect(v2.includes(Buffer.concat([Buffer.of(0x01, 0x0e, 0x20), Buffer.from(FUND_B.txid, 'hex')]))).toBe(true);
    expect(Transaction.fromPSBT(v2).inputsLength).toBe(2);
    let error: unknown;
    try {
      signBitcoinPsbt(regtestRing(), v2);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('invalid-psbt');
    expect((error as WalletError).message).toBe('PSBT version 2 is not supported, only version 0');
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), v2), 'invalid-psbt');
    // A version 2 PSBT the library refuses has no unsigned transaction to compare the raw inputs with.
    const mismatch = ownPsbt({ version: 2, witnessAmountB: 20_000n, change: 9_000n });
    expect(() => Transaction.fromPSBT(mismatch)).toThrow();
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), mismatch), 'invalid-psbt');
  });

  it('keeps invalid-psbt for an undecodable PSBT whose inputs agree with their previous transactions', () => {
    // The witness UTXO of input 1 twice: the library refuses a map with a repeated key, the raw reader takes either.
    // Input 0 agrees with its previous transaction, input 1 has none: nothing to refine, so it stays invalid-psbt.
    const psbt = Buffer.from(ownPsbt({ omitPreviousB: true }));
    const entry = Buffer.from(witnessUtxoEntry(30_000n, script(RECEIVE1)));
    const at = psbt.indexOf(entry);
    expect(at).toBeGreaterThan(0);
    const repeated = Buffer.concat([psbt.subarray(0, at), entry, psbt.subarray(at)]);
    expect(() => Transaction.fromPSBT(repeated)).toThrow();
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), repeated), 'invalid-psbt');
  });

  it('reads previous transactions serialized with witness data', () => {
    const segwit = fundingTransaction([{ script: script(RECEIVE0), amount: 50_000n }], { seed: 0x66, witness: true });
    const signed = signBitcoinPsbt(regtestRing(), singleInputPsbt(segwit));
    expect(signed.fee).toBe(1000n);
    expect(signed.inputs[0]).toMatchObject({ txid: segwit.txid, amount: 50_000n });
    expectWalletError(
      () => signBitcoinPsbt(regtestRing(), singleInputPsbt(segwit, 40_000n)),
      'previous-output-mismatch',
    );
  });

  it('hashes previous transactions with long scriptSigs (3- and 5-byte CompactSize lengths)', () => {
    const long = fundingTransaction([{ script: script(RECEIVE0), amount: 50_000n }], {
      seed: 0x33,
      scriptSigs: [new Uint8Array(300).fill(0x51), new Uint8Array(70_000).fill(0x51)],
    });
    const signed = signBitcoinPsbt(regtestRing(), singleInputPsbt(long));
    expect(signed.fee).toBe(1000n);
    expect(signed.inputs[0].txid).toBe(long.txid);
    // The raw reader reads the same lengths (the PSBT value of the previous transaction has a 5-byte length as well).
    expectWalletError(() => signBitcoinPsbt(regtestRing(), singleInputPsbt(long, 40_000n)), 'previous-output-mismatch');
  });

  it('refuses an input without a witness UTXO', () => {
    const tx = new Transaction();
    tx.addInput({ txid: FUND_A.txid, index: 1, sequence: RBF, nonWitnessUtxo: FUND_A.raw });
    tx.addOutputAddress(DESTINATION, 49_000n, btcSignerNetwork('regtest'));
    expectWalletError(() => signBitcoinPsbt(regtestRing(), tx.toPSBT(0)), 'foreign-input');
  });

  it('refuses a PSBT of another wallet', () => {
    const other = KeyRing.fromMnemonic('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong', {
      bitcoinNetwork: 'regtest',
      env: 'loc',
    });
    expectWalletError(() => signBitcoinPsbt(other, ownPsbt()), 'foreign-input');
  });

  it('refuses sighash types other than ALL', () => {
    const tx = Transaction.fromPSBT(ownPsbt());
    tx.updateInput(0, { sighashType: 0x83 });
    expectWalletError(() => signBitcoinPsbt(regtestRing(), tx.toPSBT(0)), 'unsupported-sighash');
  });

  it('refuses two inputs that spend the same output', () => {
    // FUND_A:1 (50 000 sat) twice: the inputs would claim 100 000 sat and the fee 1 000 sat, while the transaction
    // spends the output once and could never be valid. Each input is proven on its own, so only this check stops it.
    const tx = new Transaction();
    for (let i = 0; i < 2; i++) {
      tx.addInput({
        txid: FUND_A.txid,
        index: 1,
        sequence: RBF,
        witnessUtxo: { script: script(RECEIVE0), amount: 50_000n },
        nonWitnessUtxo: FUND_A.raw,
      });
    }
    tx.addOutputAddress(DESTINATION, 99_000n, btcSignerNetwork('regtest'));
    const psbt = tx.toPSBT(0);
    expect(Transaction.fromPSBT(psbt).inputsLength).toBe(2);
    let error: unknown;
    try {
      describeBitcoinPsbt(regtestRing(), psbt);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('invalid-psbt');
    expect((error as WalletError).message).toBe(`Input 1 spends output ${FUND_A.txid}:1 like input 0`);
    expectWalletError(() => signBitcoinPsbt(regtestRing(), psbt), 'invalid-psbt');

    // The same txid with another vout is another output: input 1 (FUND_A:0) passes this check and is refused only
    // because it belongs to someone else.
    const other = new Transaction();
    other.addInput({
      txid: FUND_A.txid,
      index: 1,
      sequence: RBF,
      witnessUtxo: { script: script(RECEIVE0), amount: 50_000n },
      nonWitnessUtxo: FUND_A.raw,
    });
    other.addInput({
      txid: FUND_A.txid,
      index: 0,
      sequence: RBF,
      witnessUtxo: { script: FOREIGN_SCRIPT, amount: 1_000n },
      nonWitnessUtxo: FUND_A.raw,
    });
    other.addOutputAddress(DESTINATION, 49_000n, btcSignerNetwork('regtest'));
    let foreign: unknown;
    try {
      describeBitcoinPsbt(regtestRing(), other.toPSBT(0));
    } catch (thrown) {
      foreign = thrown;
    }
    expect((foreign as WalletError).code).toBe('foreign-input');
    expect((foreign as WalletError).message).toBe('Input 1 does not belong to this wallet');
  });

  it('refuses an input that already carries signature data', () => {
    // A signature of another key would end up in the witness and the wallet's own signature would be dropped.
    const ring = regtestRing();
    const signed = Transaction.fromPSBT(base64.decode(signBitcoinPsbt(ring, ownPsbt()).psbt));
    const foreignKey = KeyRing.fromMnemonic('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong', {
      bitcoinNetwork: 'regtest',
      env: 'loc',
    }).bitcoinAddress(0, 0).publicKey;
    const witness = signed.getInput(0).finalScriptWitness as Uint8Array[];
    const fields = [
      { partialSig: [[foreignKey, witness[0]]] },
      { finalScriptWitness: witness },
      { finalScriptSig: Uint8Array.of(0x00) },
    ];
    for (const field of fields) {
      const tx = Transaction.fromPSBT(ownPsbt());
      tx.updateInput(1, field as never);
      expectWalletError(() => signBitcoinPsbt(ring, tx.toPSBT(0)), 'invalid-psbt');
      expectWalletError(() => describeBitcoinPsbt(ring, tx.toPSBT(0)), 'invalid-psbt');
    }
  });

  it('reports an input the signer could not sign', () => {
    jest.spyOn(Transaction.prototype, 'signIdx').mockReturnValueOnce(false);
    expectWalletError(() => signBitcoinPsbt(regtestRing(), ownPsbt()), 'signing-failed');
  });

  it('refuses a PSBT without inputs or without outputs', () => {
    const noInputs = new Transaction();
    noInputs.addOutputAddress(DESTINATION, 49_000n, btcSignerNetwork('regtest'));
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), noInputs.toPSBT(0)), 'invalid-psbt');

    const noOutputs = new Transaction();
    noOutputs.addInput({
      txid: FUND_A.txid,
      index: 1,
      sequence: RBF,
      witnessUtxo: { script: script(RECEIVE0), amount: 50_000n },
      nonWitnessUtxo: FUND_A.raw,
    });
    expectWalletError(() => signBitcoinPsbt(regtestRing(), noOutputs.toPSBT(0)), 'invalid-psbt');
  });

  it('describes an output whose script has no valid address without one', () => {
    // A taproot output whose key is not on the curve (x = 2^256 - 1): a known script type without an address.
    const destination = script(DESTINATION);
    const invalidKey = Uint8Array.from([0x51, 0x20, ...new Array(32).fill(0xff)]);
    const psbt = replaceBytes(ownPsbt(), destination, invalidKey);
    expect(() => Transaction.fromPSBT(psbt).getOutputAddress(0, btcSignerNetwork('regtest'))).toThrow();
    const summary = describeBitcoinPsbt(regtestRing(), psbt);
    expect(summary.outputs[0]).toEqual({
      address: undefined,
      script: bytesToHex(invalidKey),
      amount: 60_000n,
      change: false,
    });
    expect(summary.outputs[1]).toMatchObject({ address: CHANGE0, change: true });
  });

  it('refuses a PSBT whose outputs exceed its proven inputs', () => {
    // 80 000 sat in, 60 000 + 20 001 out.
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), ownPsbt({ change: 20_001n })), 'invalid-psbt');
    // Exactly the inputs: no fee, but not more than the inputs.
    expect(describeBitcoinPsbt(regtestRing(), ownPsbt({ change: 20_000n })).fee).toBe(0n);
  });

  it('ignores BIP-32 derivations that do not name a key of this ring for the script', () => {
    const ring = regtestRing();
    const fingerprint = parseInt(ring.bitcoinAccount().fingerprint, 16);
    const receive0 = ring.bitcoinAddress(0, 0).publicKey;
    const receive1 = ring.bitcoinAddress(0, 1).publicKey;
    const H = 0x80000000;
    const entries: [string, Uint8Array, { fingerprint: number; path: number[] }][] = [
      ['other master', receive1, { fingerprint: fingerprint ^ 1, path: [84 + H, 1 + H, H, 0, 1] }],
      ['path too short', receive1, { fingerprint, path: [84 + H, 1 + H, H, 0] }],
      ['mainnet account', receive1, { fingerprint, path: [84 + H, H, H, 0, 1] }],
      ['other purpose', receive1, { fingerprint, path: [44 + H, 1 + H, H, 0, 1] }],
      ['chain 2', receive1, { fingerprint, path: [84 + H, 1 + H, H, 2, 1] }],
      ['hardened index', receive1, { fingerprint, path: [84 + H, 1 + H, H, 0, 1 + H] }],
      ['key of another path', receive0, { fingerprint, path: [84 + H, 1 + H, H, 0, 1] }],
      // A real key of the ring, but not the one the witness UTXO pays (receive 1).
      ['key of another output', receive0, { fingerprint, path: [84 + H, 1 + H, H, 0, 0] }],
    ];
    for (const [label, publicKey, origin] of entries) {
      const tx = Transaction.fromPSBT(ownPsbt());
      tx.updateInput(1, { bip32Derivation: [[publicKey, origin]] });
      tx.updateOutput(1, { bip32Derivation: [[publicKey, origin]] });
      // The input's key and the change output are still found by scanning the ring's addresses.
      const summary = describeBitcoinPsbt(ring, tx.toPSBT(0));
      expect([label, summary.inputs[1].path]).toEqual([label, "m/84'/1'/0'/0/1"]);
      expect([label, summary.outputs[1].change]).toEqual([label, true]);
      // A scan of index 0 alone does not reach receive 1, so the ignored derivation leaves the input foreign.
      expectWalletError(() => describeBitcoinPsbt(ring, tx.toPSBT(0), 1), 'foreign-input');
    }

    // The correct derivations find the keys outside the scan (index 1 of the receive chain).
    const tx = Transaction.fromPSBT(ownPsbt());
    for (let i = 0; i < 2; i++) {
      const publicKey = i === 0 ? receive0 : receive1;
      tx.updateInput(i, { bip32Derivation: [[publicKey, { fingerprint, path: [84 + H, 1 + H, H, 0, i] }]] });
    }
    tx.updateOutput(1, {
      bip32Derivation: [[ring.bitcoinAddress(1, 0).publicKey, { fingerprint, path: [84 + H, 1 + H, H, 1, 0] }]],
    });
    const summary = signBitcoinPsbt(ring, tx.toPSBT(0), 1);
    expect(summary.inputs.map((input) => input.path)).toEqual(["m/84'/1'/0'/0/0", "m/84'/1'/0'/0/1"]);
    expect(summary.outputs[1].change).toBe(true);
  });

  it('refuses garbage', () => {
    expectWalletError(() => signBitcoinPsbt(regtestRing(), 'bm90IGEgcHNidA=='), 'invalid-psbt');
    expectWalletError(() => signBitcoinPsbt(regtestRing(), 'not base64!'), 'invalid-psbt');
    // Starts like a PSBT and breaks off inside the unsigned transaction: unreadable for the wallet and the library.
    expectWalletError(() => describeBitcoinPsbt(regtestRing(), ownPsbt().subarray(0, 60)), 'invalid-psbt');
  });
});

describe('buildBitcoinSendPsbt', () => {
  const BUILD_A = fundingTransaction(
    [
      { script: FOREIGN_SCRIPT, amount: 1_000n },
      { script: script(RECEIVE0), amount: 40_000n },
    ],
    { seed: 0x44 },
  );
  const BUILD_B = fundingTransaction([{ script: script(RECEIVE1), amount: 25_000n }], { seed: 0x55 });
  const utxos = [
    { txid: BUILD_A.txid, vout: 1, value: 40_000, address: RECEIVE0, rawTransaction: BUILD_A.hex },
    { txid: BUILD_B.txid, vout: 0, value: 25_000, address: RECEIVE1, rawTransaction: BUILD_B.hex.toUpperCase() },
  ];

  it('builds, signs and finalizes a regtest payment with change', () => {
    const ring = regtestRing();
    const built = buildBitcoinSendPsbt(ring, {
      to: DESTINATION,
      amount: 50_000,
      feeRate: 2,
      utxos,
      changeIndex: 0,
    });

    const payment = built.outputs.find((output) => !output.change);
    const change = built.outputs.find((output) => output.change);
    expect(payment).toMatchObject({ address: DESTINATION, amount: 50_000n });
    expect(change?.address).toBe(CHANGE0);
    expect(built.inputs).toHaveLength(2);
    expect(built.fee).toBe(65_000n - 50_000n - (change?.amount ?? 0n));

    // Every input carries its previous transaction.
    const psbt = Transaction.fromPSBT(base64.decode(built.psbt));
    for (let i = 0; i < psbt.inputsLength; i++) expect(psbt.getInput(i).nonWitnessUtxo).toBeDefined();

    const signed = signBitcoinPsbt(ring, built.psbt);
    const tx = Transaction.fromRaw(Buffer.from(signed.hex, 'hex'));
    expect(tx.version).toBe(2);
    expect(tx.getInput(0).sequence).toBe(0xfffffffd);
    // txids are given in display order and serialized little-endian
    expect(signed.hex).toContain(Buffer.from(BUILD_A.txid, 'hex').reverse().toString('hex'));
    expect(signed.inputs.map((input) => input.txid).sort()).toEqual([BUILD_A.txid, BUILD_B.txid].sort());
    expect(signed.fee).toBeGreaterThanOrEqual(BigInt(Math.ceil(tx.vsize * 2)));
    expect(signed.fee).toBeLessThan(BigInt(tx.vsize * 3));
  });

  it('drops dust change into the fee', () => {
    const built = buildBitcoinSendPsbt(regtestRing(), {
      to: DESTINATION,
      amount: 39_700,
      feeRate: 1,
      utxos: [utxos[0]],
      changeIndex: 0,
    });
    expect(built.outputs).toHaveLength(1);
    expect(built.fee).toBe(300n);
  });

  it('refuses outputs without a valid raw previous transaction', () => {
    const ring = regtestRing();
    const base = { to: RECEIVE1, amount: 10_000, feeRate: 1, changeIndex: 0 };
    const build = (utxo: Record<string, unknown>) =>
      buildBitcoinSendPsbt(ring, { ...base, utxos: [{ ...utxos[0], ...utxo } as (typeof utxos)[number]] });
    expectWalletError(() => build({ rawTransaction: undefined }), 'invalid-utxo');
    expectWalletError(() => build({ rawTransaction: 'xyz' }), 'invalid-utxo');
    expectWalletError(() => build({ rawTransaction: '' }), 'invalid-utxo');
    // Hex, but not a transaction.
    expectWalletError(() => build({ rawTransaction: '00' }), 'invalid-utxo');
    // A transaction with the same outputs, but not the one the outpoint names (other inputs, so another hash).
    const lookalike = fundingTransaction(
      [
        { script: FOREIGN_SCRIPT, amount: 1_000n },
        { script: script(RECEIVE0), amount: 40_000n },
      ],
      { seed: 0x45 },
    );
    expectWalletError(() => build({ rawTransaction: lookalike.hex }), 'previous-transaction-mismatch');
    // The previous transaction pays another amount than the UTXO claims.
    expectWalletError(() => build({ value: 30_000 }), 'previous-output-mismatch');
  });

  it('reports a failing coin selection as invalid-utxo', () => {
    const cause = new Error('selection exploded');
    (selectUTXO as jest.MockedFunction<typeof selectUTXO>).mockImplementationOnce(() => {
      throw cause;
    });
    let error: unknown;
    try {
      buildBitcoinSendPsbt(regtestRing(), { to: DESTINATION, amount: 10_000, feeRate: 1, utxos, changeIndex: 0 });
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('invalid-utxo');
    expect((error as WalletError).message).toBe('Coin selection failed');
    expect((error as Error & { cause?: unknown }).cause).toBe(cause);
  });

  it('refuses addresses of other networks, unknown inputs and bad parameters', () => {
    const ring = regtestRing();
    const base = { amount: 10_000, feeRate: 1, utxos, changeIndex: 0 };
    expectWalletError(
      () => buildBitcoinSendPsbt(ring, { ...base, to: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' }),
      'invalid-address',
    );
    expectWalletError(
      () => buildBitcoinSendPsbt(ring, { ...base, to: 'tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pqcpvkl' }),
      'invalid-address',
    );
    expectWalletError(() => buildBitcoinSendPsbt(ring, { ...base, to: RECEIVE1, utxos: [] }), 'insufficient-funds');
    expectWalletError(() => buildBitcoinSendPsbt(ring, { ...base, to: CHANGE0 }), 'invalid-address');
    const farChange = ring.bitcoinAddress(1, 150).address;
    expectWalletError(
      () => buildBitcoinSendPsbt(ring, { ...base, to: farChange, changeIndex: 150 }),
      'invalid-address',
    );
    expectWalletError(
      () =>
        buildBitcoinSendPsbt(ring, {
          ...base,
          to: RECEIVE1,
          utxos: [utxos[0], { ...utxos[0], txid: utxos[0].txid.toUpperCase() }],
        }),
      'invalid-utxo',
    );
    expectWalletError(
      () => buildBitcoinSendPsbt(ring, { ...base, to: RECEIVE1, utxos: [{ ...utxos[0], txid: 'zz' }] }),
      'invalid-utxo',
    );
    expectWalletError(
      () => buildBitcoinSendPsbt(ring, { ...base, to: RECEIVE1, utxos: [{ ...utxos[0], vout: -1 }] }),
      'invalid-utxo',
    );
    expectWalletError(() => buildBitcoinSendPsbt(ring, { ...base, to: RECEIVE1, amount: 100 }), 'amount-below-dust');
    expectWalletError(
      () => buildBitcoinSendPsbt(ring, { ...base, to: RECEIVE1, amount: 1_000_000 }),
      'insufficient-funds',
    );
    expectWalletError(() => buildBitcoinSendPsbt(ring, { ...base, to: RECEIVE1, feeRate: 0 }), 'invalid-fee-rate');
    expectWalletError(() => buildBitcoinSendPsbt(ring, { ...base, to: RECEIVE1, amount: 1.5 }), 'invalid-amount');
    expectWalletError(
      () =>
        buildBitcoinSendPsbt(ring, {
          ...base,
          to: RECEIVE1,
          utxos: [{ ...utxos[0], address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080' }],
        }),
      'unknown-address',
    );
  });

  it('takes amounts as bigint', () => {
    const built = buildBitcoinSendPsbt(regtestRing(), {
      to: DESTINATION,
      amount: 30_000n,
      feeRate: 1,
      utxos: [{ ...utxos[0], value: 40_000n }],
      changeIndex: 0,
    });
    expect(built.outputs.find((output) => !output.change)?.amount).toBe(30_000n);
    expect(built.inputs[0].amount).toBe(40_000n);
  });

  it('applies the higher dust limit to outputs without a witness program', () => {
    // P2PKH: (8 + 1 + 25 + 148) * 3 = 546 sat; a segwit output of the same amount would be above its limit.
    const P2PKH = 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn';
    const base = { feeRate: 1, utxos: [utxos[0]], changeIndex: 0 };
    let error: unknown;
    try {
      buildBitcoinSendPsbt(regtestRing(), { ...base, to: P2PKH, amount: 545 });
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('amount-below-dust');
    expect((error as WalletError).message).toBe('The amount is below the dust limit of 546 sat');
    const built = buildBitcoinSendPsbt(regtestRing(), { ...base, to: P2PKH, amount: 546 });
    expect(built.outputs.find((output) => !output.change)).toMatchObject({ address: P2PKH, amount: 546n });
    expect(buildBitcoinSendPsbt(regtestRing(), { ...base, to: RECEIVE1, amount: 545 }).outputs).toContainEqual(
      expect.objectContaining({ address: RECEIVE1, amount: 545n }),
    );
  });

  it('refuses an unknown network', () => {
    expectWalletError(() => btcSignerNetwork('signet' as Parameters<typeof btcSignerNetwork>[0]), 'invalid-network');
  });

  it('encodes every standard output type of the network', () => {
    expect(bytesToHex(bitcoinOutputScript(RECEIVE0, 'regtest')).startsWith('0014')).toBe(true);
    expect(bytesToHex(bitcoinOutputScript(DESTINATION, 'regtest')).startsWith('5120')).toBe(true);
    expect(bytesToHex(bitcoinOutputScript('mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn', 'regtest')).startsWith('76a914')).toBe(
      true,
    );
    expectWalletError(() => bitcoinOutputScript('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', 'regtest'), 'invalid-address');
  });
});
