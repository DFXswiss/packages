import { createHash } from 'node:crypto';
import vector from '../fixtures/spark-claim-payload.json';
import {
  SPARK_CLAIM_PAYLOAD_TAG,
  SPARK_MAX_ANSWER_BYTES,
  sparkClaimSigningPayload,
} from '../../spark/device/spark-claim-payload';
import { SparkClaimRule } from '../../spark/device/spark-claim-rule';
import { bytesToHex, hexToBytes } from '../../util/bytes';

const TRANSFER_ID = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';

function uint64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

/** The SDK's `TaggedHasher`, written out a second time with Node's own primitives. */
function expectedPayload(transferId: string, packages: [identifier: string, encrypted: number[]][]): string {
  const part = (bytes: Buffer) => Buffer.concat([uint64(bytes.length), bytes]);
  const tag = createHash('sha256')
    .update(Buffer.concat(['spark', 'claim', 'signing payload'].map((word) => part(Buffer.from(word)))))
    .digest();
  const sorted = [...packages].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([
    tag,
    tag,
    part(Buffer.from(transferId.replace(/-/g, ''), 'hex')),
    part(uint64(sorted.length)),
    ...sorted.flatMap(([identifier, encrypted]) => [part(Buffer.from(identifier)), part(Buffer.from(encrypted))]),
  ]).toString('hex');
}

const identifier = (last: number) => ({ bytes: [...new Array<number>(31).fill(0), last] });
const hexIdentifier = (last: number) => `${'00'.repeat(31)}${last.toString(16).padStart(2, '0')}`;

function answer(...packages: [last: number, encrypted: number[]][]) {
  return {
    operatorPackages: packages.map(([last, encrypted]) => ({
      operatorIdentifier: identifier(last),
      encryptedPackage: encrypted,
    })),
  };
}

describe('Spark claim signing payload', () => {
  it('is what SDK 0.28.3 asked signMessage to sign for a real claim', () => {
    const payload = sparkClaimSigningPayload(
      { transferId: vector.transferId },
      {
        operatorPackages: vector.operatorPackages.map((item) => ({
          operatorIdentifier: { bytes: Array.from(hexToBytes(item.operatorIdentifier)) },
          encryptedPackage: Array.from(hexToBytes(item.encryptedPackage)),
        })),
      },
    );
    expect(bytesToHex(payload as Uint8Array)).toBe(vector.message);
  });

  it('starts with the tag twice: SHA-256 of the length-prefixed words spark, claim, signing payload', () => {
    expect(bytesToHex(SPARK_CLAIM_PAYLOAD_TAG)).toBe(vector.message.slice(0, 64));
    expect(vector.message.slice(64, 128)).toBe(vector.message.slice(0, 64));
  });

  it('carries the transfer id and the packages sorted by operator, each part with its length', () => {
    const payload = sparkClaimSigningPayload({ transferId: TRANSFER_ID }, answer([2, [9, 8]], [1, [7]], [3, []]));
    expect(bytesToHex(payload as Uint8Array)).toBe(
      expectedPayload(TRANSFER_ID, [
        [hexIdentifier(1), [7]],
        [hexIdentifier(2), [9, 8]],
        [hexIdentifier(3), []],
      ]),
    );
  });

  it('reads bytes as number arrays and as Uint8Array', () => {
    const arrays = sparkClaimSigningPayload({ transferId: TRANSFER_ID }, answer([1, [7, 8]]));
    const typed = sparkClaimSigningPayload(
      { transferId: TRANSFER_ID },
      {
        operatorPackages: [
          {
            operatorIdentifier: { bytes: Uint8Array.from(identifier(1).bytes) },
            encryptedPackage: Uint8Array.of(7, 8),
          },
        ],
      },
    );
    expect(bytesToHex(typed as Uint8Array)).toBe(bytesToHex(arrays as Uint8Array));
  });

  it('differs for another transfer, another package and another operator', () => {
    const base = bytesToHex(sparkClaimSigningPayload({ transferId: TRANSFER_ID }, answer([1, [7]])) as Uint8Array);
    const other = (request: unknown, given: unknown) =>
      bytesToHex(sparkClaimSigningPayload(request, given) as Uint8Array);
    expect(other({ transferId: TRANSFER_ID.replace(/d$/, 'e') }, answer([1, [7]]))).not.toBe(base);
    expect(other({ transferId: TRANSFER_ID }, answer([1, [8]]))).not.toBe(base);
    expect(other({ transferId: TRANSFER_ID }, answer([2, [7]]))).not.toBe(base);
  });

  it.each([
    ['no request', undefined, answer([1, [7]])],
    ['a request without a transfer id', {}, answer([1, [7]])],
    ['a transfer id that is no UUID', { transferId: 'transfer-1' }, answer([1, [7]])],
    ['a transfer id in upper case', { transferId: TRANSFER_ID.toUpperCase() }, answer([1, [7]])],
    ['a transfer id that is no string', { transferId: 7 }, answer([1, [7]])],
    ['no answer', { transferId: TRANSFER_ID }, undefined],
    ['an answer without packages', { transferId: TRANSFER_ID }, {}],
    ['packages that are no list', { transferId: TRANSFER_ID }, { operatorPackages: {} }],
    ['an empty package list', { transferId: TRANSFER_ID }, { operatorPackages: [] }],
    ['a package that is no object', { transferId: TRANSFER_ID }, { operatorPackages: [null] }],
    ['a package without an identifier', { transferId: TRANSFER_ID }, { operatorPackages: [{ encryptedPackage: [7] }] }],
    [
      'an identifier of 31 bytes',
      { transferId: TRANSFER_ID },
      { operatorPackages: [{ operatorIdentifier: { bytes: new Array<number>(31).fill(0) }, encryptedPackage: [7] }] },
    ],
    [
      'an identifier that is no bytes',
      { transferId: TRANSFER_ID },
      {
        operatorPackages: [
          { operatorIdentifier: { bytes: [...new Array<number>(31).fill(0), 256] }, encryptedPackage: [7] },
        ],
      },
    ],
    [
      'a package without its encrypted bytes',
      { transferId: TRANSFER_ID },
      { operatorPackages: [{ operatorIdentifier: identifier(1) }] },
    ],
    [
      'encrypted bytes that are text',
      { transferId: TRANSFER_ID },
      { operatorPackages: [{ operatorIdentifier: identifier(1), encryptedPackage: 'ff' }] },
    ],
    ['two packages of one operator', { transferId: TRANSFER_ID }, answer([1, [7]], [1, [8]])],
  ])('has no payload for %s', (_label, request, given) => {
    expect(sparkClaimSigningPayload(request, given)).toBeUndefined();
  });
});

describe('Spark claim signing payload: bounded by the answer limit of wallet-api', () => {
  const typed = (packages: [last: number, size: number][]) => ({
    operatorPackages: packages.map(([last, size]) => ({
      operatorIdentifier: identifier(last),
      encryptedPackage: new Uint8Array(size),
    })),
  });

  it('is 512 KiB, the limit wallet-api stores an answer up to', () => {
    expect(SPARK_MAX_ANSWER_BYTES).toBe(524_288);
  });

  it('builds a message of exactly the limit as a whole, and none for one byte more', () => {
    // The whole message counts, not only its packages: 104 bytes of tags, transfer id and count, and 80 bytes of
    // identifier and lengths per operator, are part of it.
    const head = 64 + 8 + 16 + 8 + 8;
    expect(head).toBe(104);
    const half = (SPARK_MAX_ANSWER_BYTES - head - 2 * 80) / 2;
    const atLimit = sparkClaimSigningPayload(
      { transferId: TRANSFER_ID },
      typed([
        [1, half],
        [2, half],
      ]),
    );
    expect(atLimit).toBeInstanceOf(Uint8Array);
    expect((atLimit as Uint8Array).length).toBe(SPARK_MAX_ANSWER_BYTES);
    const single = sparkClaimSigningPayload(
      { transferId: TRANSFER_ID },
      typed([[1, SPARK_MAX_ANSWER_BYTES - head - 80]]),
    );
    expect((single as Uint8Array).length).toBe(SPARK_MAX_ANSWER_BYTES);
    // One byte more as a whole: packages that are below the limit by themselves give no message.
    expect(
      sparkClaimSigningPayload({ transferId: TRANSFER_ID }, typed([[1, SPARK_MAX_ANSWER_BYTES - head - 80 + 1]])),
    ).toBeUndefined();
    expect(
      sparkClaimSigningPayload({ transferId: TRANSFER_ID }, typed([[1, SPARK_MAX_ANSWER_BYTES - 1]])),
    ).toBeUndefined();
    expect(
      sparkClaimSigningPayload(
        { transferId: TRANSFER_ID },
        typed([
          [1, SPARK_MAX_ANSWER_BYTES / 2],
          [2, SPARK_MAX_ANSWER_BYTES / 2],
        ]),
      ),
    ).toBeUndefined();
    // The operators count as well: three empty packages fit, and what three operators add to two does not.
    expect(
      sparkClaimSigningPayload(
        { transferId: TRANSFER_ID },
        typed([
          [1, half],
          [2, half - 80],
          [3, 0],
        ]),
      ),
    ).toBeInstanceOf(Uint8Array);
    expect(
      sparkClaimSigningPayload(
        { transferId: TRANSFER_ID },
        typed([
          [1, half],
          [2, half - 79],
          [3, 0],
        ]),
      ),
    ).toBeUndefined();

    expect(
      sparkClaimSigningPayload(
        { transferId: TRANSFER_ID },
        typed([
          [1, half],
          [2, half + 1],
        ]),
      ),
    ).toBeUndefined();
    expect(
      sparkClaimSigningPayload({ transferId: TRANSFER_ID }, typed([[1, SPARK_MAX_ANSWER_BYTES + 1]])),
    ).toBeUndefined();
    expect(
      sparkClaimSigningPayload(
        { transferId: TRANSFER_ID },
        typed([
          [1, half],
          [2, half],
          [3, 1],
        ]),
      ),
    ).toBeUndefined();
  });

  it('opens no claim for an answer beyond the limit, so nothing of it is ever signed', () => {
    const rule = new SparkClaimRule();
    rule.prepared('claim', null, { transferId: TRANSFER_ID }, typed([[1, SPARK_MAX_ANSWER_BYTES + 1]]));
    expect(rule.size).toBe(0);
    rule.prepared('claim', null, { transferId: TRANSFER_ID }, typed([[1, 1024]]));
    expect(rule.size).toBe(1);
    // The same transfer prepared again with an answer beyond the limit closes what was open.
    rule.prepared('claim', null, { transferId: TRANSFER_ID }, typed([[1, SPARK_MAX_ANSWER_BYTES + 1]]));
    expect(rule.size).toBe(0);
  });
});
