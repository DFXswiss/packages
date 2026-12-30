import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { evmAddressFromPublicKey } from '../derivation/evm-keys';
import { bytesInteger, integerBytes } from '../evm/evm-fields';
import {
  decodeEvmTransaction,
  evmSigningHash,
  EvmTransactionFields,
  evmTransactionHash,
  recoverEvmSender,
  signEvmFields,
} from '../evm/evm-transaction';
import { decodeRlp, encodeRlp, RlpItem } from '../evm/rlp';
import { WalletError } from '../index';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '../util/bytes';
import fixture from './fixtures/evm-transactions.json';

const { eip155, simulated, vectors } = fixture;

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

describe('RLP', () => {
  // The examples of the RLP page of ethereum.org, and the edges of the length encoding.
  it.each<[string, RlpItem, string]>([
    ['a short text', utf8ToBytes('dog'), '83646f67'],
    ['a list', [utf8ToBytes('cat'), utf8ToBytes('dog')], 'c88363617483646f67'],
    ['the empty text', new Uint8Array(), '80'],
    ['the empty list', [], 'c0'],
    ['the byte 0x00', Uint8Array.of(0), '00'],
    ['the byte 0x7f', Uint8Array.of(0x7f), '7f'],
    ['the byte 0x80', Uint8Array.of(0x80), '8180'],
    ['nested lists', [[], [[]], [[], [[]]]], 'c7c0c1c0c3c0c1c0'],
    ['55 bytes', new Uint8Array(55), `b7${'00'.repeat(55)}`],
    ['56 bytes', new Uint8Array(56), `b838${'00'.repeat(56)}`],
    ['1024 bytes', new Uint8Array(1024), `b90400${'00'.repeat(1024)}`],
    ['a long list', [new Uint8Array(56)], `f83ab838${'00'.repeat(56)}`],
  ])('encodes and decodes %s', (_name, item, hex) => {
    expect(bytesToHex(encodeRlp(item))).toBe(hex);
    expect(decodeRlp(hexToBytes(hex))).toEqual(item);
  });

  it.each([
    ['nothing', ''],
    ['bytes after the item', 'c0c0'],
    ['a single byte with a length', '8101'],
    ['a cut text', '83646f'],
    ['a cut text in a list', 'c28364'],
    ['a cut list', 'c3c0'],
    ['a cut length', 'b9'],
    ['the long form of a short length', `b837${'00'.repeat(55)}`],
    ['a length with a leading zero', `b90038${'00'.repeat(56)}`],
    ['a length of five bytes', `bc0100000000${'00'.repeat(8)}`],
  ])('refuses %s', (_name, hex) => {
    expectWalletError(() => decodeRlp(hexToBytes(hex)), 'invalid-rlp');
  });

  it('writes integers without leading zeros and reads padded ones', () => {
    for (const [value, hex] of [
      [0n, ''],
      [1n, '01'],
      [255n, 'ff'],
      [256n, '0100'],
      [(1n << 256n) - 1n, 'ff'.repeat(32)],
    ] as const) {
      expect(bytesToHex(integerBytes(value))).toBe(hex);
      expect(bytesInteger(concatBytes(new Uint8Array(3), hexToBytes(hex)))).toBe(value);
    }
  });
});

describe('the worked example of EIP-155', () => {
  const transaction: EvmTransactionFields = {
    type: 'legacy',
    chainId: eip155.chainId,
    nonce: BigInt(eip155.nonce),
    gasPrice: BigInt(eip155.gasPrice),
    gasLimit: BigInt(eip155.gasLimit),
    to: eip155.to as `0x${string}`,
    value: BigInt(eip155.value),
    data: new Uint8Array(),
  };

  it('gives the signing hash, the signature and the bytes of the text', () => {
    expect(bytesToHex(keccak_256(hexToBytes(eip155.signingData.slice(2))))).toBe(eip155.signingHash.slice(2));
    expect(bytesToHex(evmSigningHash(transaction))).toBe(eip155.signingHash.slice(2));
    const raw = signEvmFields(transaction, hexToBytes(eip155.privateKey.slice(2)));
    expect(`0x${bytesToHex(raw)}`).toBe(eip155.rawTransaction);
    const fields = decodeRlp(raw) as Uint8Array[];
    expect(fields.slice(-3).map((field) => bytesInteger(field).toString())).toEqual([eip155.v, eip155.r, eip155.s]);
    expect(recoverEvmSender(raw)).toBe(eip155.from);
  });
});

describe('the sender of a signed transaction', () => {
  const EMPTY = new Uint8Array();
  const eip1559 = hexToBytes(vectors[0].rawTransaction.slice(2));
  const typedFields = decodeRlp(eip1559.subarray(1)) as RlpItem[];
  const legacyFields = decodeRlp(hexToBytes(eip155.rawTransaction.slice(2))) as RlpItem[];
  /** The type 2 or the legacy transaction with other last fields (v or parity, r, s). */
  const typed = (...signature: RlpItem[]) =>
    concatBytes(Uint8Array.of(2), encodeRlp([...typedFields.slice(0, -signature.length), ...signature]));
  const legacy = (...signature: RlpItem[]) => encodeRlp([...legacyFields.slice(0, -signature.length), ...signature]);
  const [parity, r, s] = typedFields.slice(-3) as Uint8Array[];

  it.each(vectors.map((vector) => [vector.name, vector] as const))('is recovered from %s', (_name, vector) => {
    const raw = hexToBytes(vector.rawTransaction.slice(2));
    expect(recoverEvmSender(raw)).toBe(vector.intent.from);
    expect(`0x${bytesToHex(evmTransactionHash(raw))}`).toBe(vector.hash);
  });

  it('is refused for anything but a canonical signed transaction', () => {
    const highS = integerBytes(secp256k1.CURVE.n - bytesInteger(s));
    for (const raw of [
      hexToBytes('80'),
      hexToBytes('0280'),
      encodeRlp(legacyFields.slice(1)),
      concatBytes(Uint8Array.of(2), encodeRlp(typedFields.slice(1))),
      // v 27 and 28 have no replay protection; 36 would be chain id 0.
      ...[27, 28, 36].map((v) => legacy(Uint8Array.of(v), r, s)),
      typed(Uint8Array.of(2), r, s),
      typed(parity, r, highS),
      typed(parity, concatBytes(Uint8Array.of(0), r), s),
      typed(parity, [], s),
      typed(parity, EMPTY, s),
      // No curve point has the x coordinate 5.
      typed(parity, Uint8Array.of(5), s),
      typed(parity, integerBytes(secp256k1.CURVE.n), s),
    ]) {
      expectWalletError(() => recoverEvmSender(raw), 'invalid-evm-transaction');
    }
    expectWalletError(() => recoverEvmSender(new Uint8Array()), 'invalid-rlp');
    expectWalletError(() => recoverEvmSender(concatBytes(eip1559, Uint8Array.of(0))), 'invalid-rlp');
  });

  it('changes with every field that changes', () => {
    const from = recoverEvmSender(eip1559);
    for (let i = 0; i < 8; i++) {
      const fields = typedFields.slice();
      fields[i] = i === 5 ? new Uint8Array(20).fill(9) : Uint8Array.of(9);
      const raw = concatBytes(Uint8Array.of(2), encodeRlp(fields));
      let sender: string | undefined;
      try {
        sender = recoverEvmSender(raw);
      } catch {
        // No key has this signature for the changed transaction.
      }
      expect(sender).not.toBe(from);
    }
  });

  it.each([...vectors, ...simulated].map((vector) => [vector.name, vector] as const))(
    'and every field are read back from %s',
    (_name, { intent, prepared, rawTransaction, signingHash }) => {
      const { sender, transaction } = decodeEvmTransaction(hexToBytes(rawTransaction.slice(2)));
      expect(sender).toBe(intent.from);
      expect(transaction).toMatchObject({
        type: prepared.type === '0x0' ? 'legacy' : 'eip1559',
        chainId: intent.chainId,
        nonce: BigInt(prepared.nonce),
        gasLimit: BigInt(prepared.gasLimit),
        to: prepared.to,
        value: BigInt(prepared.value),
      });
      expect(`0x${bytesToHex(transaction.data)}`).toBe(prepared.data);
      // The same fields give the same hash, fees and chain id included.
      expect(`0x${bytesToHex(evmSigningHash(transaction))}`).toBe(signingHash);
    },
  );

  it('are refused for fields this package never signs, though the signature is valid', () => {
    const key = new Uint8Array(32).fill(7);
    /** Signs any list of fields, as only another program would. */
    const signed = (items: RlpItem[]) => {
      const { r: sr, s: ss, recovery } = secp256k1.sign(
        keccak_256(concatBytes(Uint8Array.of(2), encodeRlp(items))),
        key,
      );
      const signature = [BigInt(recovery), sr, ss].map(integerBytes);
      return concatBytes(Uint8Array.of(2), encodeRlp([...items, ...signature]));
    };
    const unsigned = typedFields.slice(0, -3);
    const changed = (index: number, item: RlpItem) => unsigned.map((field, i) => (i === index ? item : field));
    expect(decodeEvmTransaction(signed(unsigned)).transaction.type).toBe('eip1559');
    for (const [index, item] of [
      [0, []],
      [1, Uint8Array.of(0)],
      [5, new Uint8Array()],
      [5, new Uint8Array(21)],
      [5, []],
      [7, []],
      [8, new Uint8Array()],
      [8, [[new Uint8Array(20), []]]],
    ] as [number, RlpItem][]) {
      const raw = signed(changed(index, item));
      expect(recoverEvmSender(raw)).toBe(evmAddressFromPublicKey(secp256k1.getPublicKey(key)));
      expectWalletError(() => decodeEvmTransaction(raw), 'invalid-evm-transaction');
    }
  });

  it('is the address of the signing key', () => {
    const privateKey = new Uint8Array(32).fill(7);
    const transaction: EvmTransactionFields = {
      type: 'eip1559',
      chainId: 8453,
      nonce: 0n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
      gasLimit: 21_000n,
      to: eip155.to as `0x${string}`,
      value: 0n,
      data: new Uint8Array(),
    };
    const raw = signEvmFields(transaction, privateKey);
    expect(recoverEvmSender(raw)).toBe(evmAddressFromPublicKey(secp256k1.getPublicKey(privateKey)));
  });
});
