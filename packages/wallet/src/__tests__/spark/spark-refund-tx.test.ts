/**
 * The device builds the refund transactions of a leaf itself and signs only their hashes. These tests compare its
 * builders, byte for byte, with what Breez SDK Spark 0.28.3 builds: `fixtures/spark-refund-vectors.json` is the output
 * of the SDK's own functions at tag 0.28.3 (commit a2732768), recorded with a test module of the SDK (its provenance
 * names how it ran; the module is not part of this package). The device's code never produced a byte of the fixture.
 */
import fixture from '../fixtures/spark-refund-vectors.json';
import {
  buildSparkRefunds,
  buildSparkTx,
  parseSparkTx,
  SPARK_DIRECT_FEE_SATS,
  sparkClaimSequences,
  sparkHtlcScript,
  sparkKeyScript,
  sparkPrevout,
  sparkTransferSequences,
} from '../../index';
import type { SparkRefundSequences, SparkRefundVariant } from '../../index';
import { WalletError } from '../../util/errors';

type Signed = { tx: string; sighash: string };
type Refunds = { cpfp: Signed; direct: Signed | null; directFromCpfp: Signed };
type Vector = (typeof fixture.vectors)[number];

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');

/** What the device builds, in the shape of the fixture. */
function built(leaf: Parameters<typeof buildSparkRefunds>[0]): Refunds {
  const refunds = buildSparkRefunds(leaf);
  const of = (variant: SparkRefundVariant): Signed | null => {
    const refund = refunds.find((item) => item.variant === variant);
    return refund ? { tx: hex(refund.tx), sighash: hex(refund.sighash) } : null;
  };
  return { cpfp: of('cpfp') as Signed, direct: of('direct'), directFromCpfp: of('directFromCpfp') as Signed };
}

/** The output script of the refunds of `vector`: an HTLC of its payment hash, or the receiver's key. */
function scriptOf(vector: Vector): Uint8Array {
  return vector.paymentHash === null
    ? sparkKeyScript(bytes(vector.receiverKey))
    : sparkHtlcScript(bytes(vector.paymentHash), bytes(vector.receiverKey), bytes(vector.identityKey));
}

function invalid(run: () => unknown): void {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(WalletError);
  expect((error as WalletError).code).toBe('spark-tx-invalid');
}

/** The sequences of a refund that starts a timelock anew (`initial_timelock_sequence`): 2000 and 2050 blocks. */
const INITIAL: SparkRefundSequences = { cpfp: 2000, direct: 2050 };

describe('the fixture', () => {
  it('names where it comes from and covers plain and HTLC refunds in all three variants', () => {
    expect(fixture.provenance.tag).toBe('0.28.3');
    expect(fixture.provenance.commit).toBe('a273276885f94cdc52366b9c85993648cd1d7445');
    expect(fixture.vectors.map((vector) => vector.kind).sort()).toEqual([
      ...Array(4).fill('htlc'),
      ...Array(6).fill('plain'),
    ]);
    expect(fixture.vectors.filter((vector) => vector.directTx === null)).toHaveLength(2);
    expect(fixture.vectors.filter((vector) => vector.refunds.direct !== null)).toHaveLength(8);
    expect(fixture.sequences).toHaveLength(88);
  });
});

describe('refunds of a transfer: the same bytes and the same hashes as SDK 0.28.3', () => {
  it.each(fixture.vectors.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    const sequences = sparkTransferSequences(vector.oldSequence, vector.paymentHash !== null);
    const refunds = built({
      nodeTx: bytes(vector.nodeTx),
      ...(vector.directTx === null ? {} : { directTx: bytes(vector.directTx) }),
      sequences: sequences as SparkRefundSequences,
      script: scriptOf(vector),
    });
    expect(refunds).toEqual(vector.refunds);
    // Every hash is one of 32 bytes, and no two refunds of a leaf share one.
    const hashes = [refunds.cpfp.sighash, refunds.direct?.sighash, refunds.directFromCpfp.sighash].filter(Boolean);
    expect(new Set(hashes).size).toBe(hashes.length);
    for (const hash of hashes) expect(hash).toHaveLength(64);
  });

  it.each(fixture.vectors.map((vector) => [vector.name, vector] as const))(
    '%s: the refunds of the renewed node transactions, at the initial timelock',
    (_name, vector) => {
      const script = sparkKeyScript(bytes(vector.receiverKey));
      for (const [node, refunds] of [
        [vector.renewedNode, vector.renewedRefunds],
        [vector.zeroNode, vector.zeroRefunds],
      ] as const) {
        const leaf = { nodeTx: bytes(node.cpfp.tx), directTx: bytes(node.direct.tx), sequences: INITIAL, script };
        expect(built(leaf)).toEqual(refunds);
      }
    },
  );

  it('builds a node transaction of the SDK from the output it spends: the same bytes and hash', () => {
    for (const vector of fixture.vectors) {
      const parent = sparkPrevout(bytes(vector.parentTx));
      const node = parseSparkTx(bytes(vector.renewedNode.cpfp.tx));
      const direct = parseSparkTx(bytes(vector.renewedNode.direct.tx));
      const cpfp = buildSparkTx(parent, node.inputs[0].sequence, node.outputs[0], true);
      expect({ tx: hex(cpfp.tx), sighash: hex(cpfp.sighash) }).toEqual(vector.renewedNode.cpfp);
      const plain = buildSparkTx(parent, direct.inputs[0].sequence, direct.outputs[0], false);
      expect({ tx: hex(plain.tx), sighash: hex(plain.sighash) }).toEqual(vector.renewedNode.direct);
    }
  });
});

describe('what a refund hash commits to', () => {
  const vector = fixture.vectors[0];
  const leaf = () => ({
    nodeTx: bytes(vector.nodeTx),
    directTx: bytes(vector.directTx as string),
    sequences: sparkTransferSequences(vector.oldSequence, false) as SparkRefundSequences,
    script: sparkKeyScript(bytes(vector.receiverKey)),
  });
  const hashes = (change: Partial<ReturnType<typeof leaf>>) => {
    const refunds = built({ ...leaf(), ...change });
    return [refunds.cpfp.sighash, refunds.direct?.sighash, refunds.directFromCpfp.sighash];
  };
  const honest = hashes({});

  /** `tx` with one byte changed at `offset` from its end. */
  const changed = (tx: string, offsetFromEnd: number) => {
    const raw = bytes(tx);
    raw[raw.length - offsetFromEnd] ^= 1;
    return raw;
  };

  it('to the receiver: another key gives other hashes for every variant', () => {
    const other = hashes({ script: sparkKeyScript(bytes(vector.identityKey)) });
    other.forEach((hash, index) => expect(hash).not.toBe(honest[index]));
  });

  it('to the value of the leaf: a node transaction that states one sat more gives other hashes', () => {
    // Output 0 of the node transaction: 8 bytes of value in front of its script (35 bytes), the anchor and the lock time.
    const node = parseSparkTx(bytes(vector.nodeTx));
    expect(node.outputs[0].value).toBe(BigInt(100_000));
    const more = hashes({ nodeTx: changed(vector.nodeTx, 4 + 13 + 35 + 8) });
    expect(parseSparkTx(changed(vector.nodeTx, 4 + 13 + 35 + 8)).outputs[0].value).toBe(BigInt(100_001));
    expect(more[0]).not.toBe(honest[0]);
    expect(more[2]).not.toBe(honest[2]);
    // The direct refund spends the direct transaction, which is unchanged.
    expect(more[1]).toBe(honest[1]);
  });

  it('to the script and to the outpoint of the leaf, and to the sequence', () => {
    const script = hashes({ nodeTx: changed(vector.nodeTx, 4 + 13 + 1) });
    const outpoint = hashes({ nodeTx: changed(vector.nodeTx, 4 + 13 + 35 + 8 + 1 + 4 + 1 + 4 + 1) });
    const direct = hashes({ directTx: changed(vector.directTx as string, 4 + 1) });
    for (const index of [0, 2]) {
      expect(script[index]).not.toBe(honest[index]);
      expect(outpoint[index]).not.toBe(honest[index]);
      expect(direct[index]).toBe(honest[index]);
    }
    expect(direct[1]).not.toBe(honest[1]);
    const sequences = hashes({ sequences: { cpfp: 1901, direct: 1951 } });
    sequences.forEach((hash, index) => expect(hash).not.toBe(honest[index]));
  });

  it('for an HTLC: to the payment hash, to who may take it with the preimage and to who gets it back', () => {
    const htlc = fixture.vectors[6];
    const keys = { hash: htlc.paymentHash as string, lock: htlc.receiverKey, back: htlc.identityKey };
    const of = (change: Partial<typeof keys>) => {
      const { hash, lock, back } = { ...keys, ...change };
      return hex(sparkHtlcScript(bytes(hash), bytes(lock), bytes(back)));
    };
    const scripts = [
      of({}),
      of({ hash: 'ab'.repeat(32) }),
      of({ lock: htlc.identityKey, back: htlc.receiverKey }),
      of({ lock: htlc.verifyingKey }),
      of({ back: htlc.verifyingKey }),
      hex(sparkKeyScript(bytes(htlc.receiverKey))),
    ];
    expect(new Set(scripts).size).toBe(scripts.length);
    for (const script of scripts) expect(script).toMatch(/^5120[0-9a-f]{64}$/);
    // The parity byte of a key is not part of a taproot script: 02 and 03 of the same x give the same output.
    const flipped = `03${htlc.receiverKey.slice(2)}`;
    expect(of({ lock: flipped })).toBe(of({}));
  });

  it('pays a direct refund the value less 955 sats, and all of it when it is not above that fee', () => {
    expect(SPARK_DIRECT_FEE_SATS).toBe(BigInt(955));
    const paid = (name: string) => {
      const item = fixture.vectors.find((candidate) => candidate.name === name) as Vector;
      const refunds = buildSparkRefunds({
        nodeTx: bytes(item.nodeTx),
        sequences: sparkTransferSequences(item.oldSequence, false) as SparkRefundSequences,
        script: sparkKeyScript(bytes(item.receiverKey)),
      });
      return refunds.map((refund) => [refund.variant, parseSparkTx(refund.tx).outputs[0].value]);
    };
    expect(paid('plain, value at the fee')).toEqual([
      ['cpfp', BigInt(955)],
      ['directFromCpfp', BigInt(955)],
    ]);
    expect(paid('plain, value one above the fee')).toEqual([
      ['cpfp', BigInt(956)],
      ['directFromCpfp', BigInt(1)],
    ]);
  });
});

describe('sequences: the rules of core/constants.rs, compared with the SDK for 88 sequences', () => {
  const pair = (sequences: SparkRefundSequences | undefined) =>
    sequences === undefined ? null : [sequences.cpfp, sequences.direct];

  it.each(fixture.sequences.map((row) => [row.old, row] as const))('%d', (old, row) => {
    expect(pair(sparkTransferSequences(old, false))).toEqual(row.transfer);
    expect(pair(sparkTransferSequences(old, true))).toEqual(row.htlc);
    expect(pair(sparkClaimSequences(old))).toEqual(row.claim);
  });

  it('counts a transfer down by 100 blocks and keeps a claim at the step it stands on', () => {
    expect(sparkTransferSequences(2000, false)).toEqual({ cpfp: 1900, direct: 1950 });
    expect(sparkTransferSequences(2000, true)).toEqual({ cpfp: 1970, direct: 1985 });
    expect(sparkClaimSequences(1987)).toEqual({ cpfp: 1900, direct: 1950 });
    expect(sparkClaimSequences(1900)).toEqual({ cpfp: 1900, direct: 1950 });
    // No step left for a transfer; a Lightning offset does not make one.
    expect(sparkTransferSequences(99, false)).toBeUndefined();
    expect(sparkTransferSequences(99, true)).toBeUndefined();
    expect(sparkTransferSequences(30, true)).toBeUndefined();
    // No room for the direct offset.
    expect(sparkClaimSequences(65500)).toBeUndefined();
    expect(sparkClaimSequences(65499)).toEqual({ cpfp: 65400, direct: 65450 });
  });

  it.each([-1, 1.5, 0x100000000, NaN, '2000', null])('refuses %p as a sequence', (value) => {
    invalid(() => sparkTransferSequences(value as number, false));
    invalid(() => sparkClaimSequences(value as number));
  });
});

describe('reading a transaction', () => {
  const vector = fixture.vectors[0];

  it('reads the node transaction of the fixture: its inputs, outputs and id', () => {
    const node = parseSparkTx(bytes(vector.nodeTx));
    expect(node.version).toBe(3);
    expect(node.lockTime).toBe(0);
    expect(node.inputs).toHaveLength(1);
    expect(node.inputs[0].vout).toBe(0);
    expect(node.inputs[0].sequence).toBe(2000);
    expect(node.outputs.map((output) => [output.value, hex(output.script)])).toEqual([
      [BigInt(100_000), hex(sparkKeyScript(bytes(vector.verifyingKey)))],
      [BigInt(0), '51024e73'],
    ]);
    // The id of the node transaction is the outpoint its refund spends, as the SDK serialized it.
    expect(vector.refunds.cpfp.tx.slice(10, 74)).toBe(hex(node.txid));
    // And the node transaction spends the parent.
    expect(hex(node.inputs[0].txid)).toBe(hex(parseSparkTx(bytes(vector.parentTx)).txid));
  });

  it('reads a transaction with witness data and gives it the id of the same transaction without', () => {
    const plain = bytes(vector.nodeTx);
    // Marker and flag after the version, one witness stack of two items before the lock time.
    const witness = Uint8Array.from([2, 3, 9, 9, 9, 0]);
    const signed = Uint8Array.from([
      ...plain.subarray(0, 4),
      0,
      1,
      ...plain.subarray(4, plain.length - 4),
      ...witness,
      ...plain.subarray(plain.length - 4),
    ]);
    expect(parseSparkTx(signed)).toEqual(parseSparkTx(plain));
    // The same bytes with another flag than 01 are no transaction this reads.
    const flagged = Uint8Array.from(signed);
    flagged[5] = 2;
    invalid(() => parseSparkTx(flagged));
    invalid(() => parseSparkTx(Uint8Array.from([...plain.subarray(0, 4), 0, 2, ...plain.subarray(4)])));
  });

  it('reads scripts of 253 bytes and more, and refuses a length it has no use for', () => {
    const script = new Uint8Array(300).fill(0x6a);
    const tx = Uint8Array.from([
      3,
      0,
      0,
      0,
      1,
      ...new Uint8Array(36),
      0,
      7,
      0,
      0,
      0,
      1,
      ...new Uint8Array(8),
      0xfd,
      0x2c,
      0x01,
      ...script,
      0,
      0,
      0,
      0,
    ]);
    const parsed = parseSparkTx(tx);
    expect(parsed.outputs[0].script).toEqual(script);
    // The id is the hash of the same bytes: the long script is written back with its three-byte length.
    const again = Uint8Array.from(tx);
    again[again.length - 5] ^= 1;
    expect(hex(parseSparkTx(again).txid)).not.toBe(hex(parsed.txid));
    const huge = Uint8Array.from(tx);
    huge[55] = 0xfe;
    invalid(() => parseSparkTx(huge));
    // The refund of such a leaf commits to the long script as well.
    const refund = buildSparkTx(sparkPrevout(tx), 7, { value: BigInt(1), script }, false);
    expect(parseSparkTx(refund.tx).outputs[0].script).toEqual(script);
  });

  it('refuses bytes that are no complete transaction, and bytes after one', () => {
    const tx = bytes(vector.nodeTx);
    for (let length = 0; length < tx.length; length++) invalid(() => parseSparkTx(tx.subarray(0, length)));
    invalid(() => parseSparkTx(Uint8Array.from([...tx, 0])));
    expect(parseSparkTx(tx).outputs).toHaveLength(2);
  });

  it('spends only output 0 of a transaction with exactly one input', () => {
    const tx = bytes(vector.nodeTx);
    expect(sparkPrevout(tx).value).toBe(BigInt(100_000));
    const input = tx.subarray(5, 46);
    const two = Uint8Array.from([...tx.subarray(0, 4), 2, ...input, ...input, ...tx.subarray(46)]);
    expect(parseSparkTx(two).inputs).toHaveLength(2);
    invalid(() => sparkPrevout(two));
    const none = Uint8Array.from([...tx.subarray(0, 4), 0, ...tx.subarray(46)]);
    invalid(() => sparkPrevout(none));
    const noOutput = Uint8Array.from([...tx.subarray(0, 46), 0, 0, 0, 0, 0]);
    expect(parseSparkTx(noOutput).outputs).toEqual([]);
    invalid(() => sparkPrevout(noOutput));
    invalid(() => buildSparkRefunds({ nodeTx: two, sequences: INITIAL, script: new Uint8Array(34) }));
    invalid(() => buildSparkRefunds({ nodeTx: tx, directTx: two, sequences: INITIAL, script: new Uint8Array(34) }));
  });
});

describe('scripts', () => {
  const key = bytes(fixture.vectors[0].receiverKey);

  it.each([
    ['an x-only key', key.subarray(1)],
    ['an uncompressed key', Uint8Array.from([4, ...key.subarray(1), ...key.subarray(1)])],
    ['a key with another first byte', Uint8Array.from([5, ...key.subarray(1)])],
    ['33 bytes that are no point of the curve', Uint8Array.from([2, ...new Uint8Array(32)])],
    ['nothing', new Uint8Array(0)],
  ])('refuses %s as the key a refund pays', (_label, value) => {
    invalid(() => sparkKeyScript(value));
  });

  it('refuses a payment hash that has not 32 bytes and HTLC keys that are no compressed keys', () => {
    const hash = new Uint8Array(32).fill(1);
    expect(sparkHtlcScript(hash, key, key)).toHaveLength(34);
    invalid(() => sparkHtlcScript(hash.subarray(1), key, key));
    invalid(() => sparkHtlcScript(new Uint8Array(33), key, key));
    invalid(() => sparkHtlcScript(hash, key.subarray(1), key));
    invalid(() => sparkHtlcScript(hash, key, key.subarray(1)));
  });
});
