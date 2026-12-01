import { decodeSparkJson, encodeSparkJson, SPARK_CODEC_MAX_DEPTH } from '../../spark/device/spark-codec';
import { WalletError } from '../../util/errors';

function expectInvalid(run: () => unknown): void {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(WalletError);
  expect((error as WalletError).code).toBe('spark-codec-invalid');
}

function nested(depth: number, leaf: unknown): unknown {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

describe('Spark wire codec', () => {
  it('encodes bytes as lower-case hex and bigints as decimal strings', () => {
    expect(encodeSparkJson(new Uint8Array([0, 171, 255]))).toEqual({ $bytes: '00abff' });
    expect(encodeSparkJson(BigInt('18446744073709551615'))).toEqual({ $bigint: '18446744073709551615' });
    expect(encodeSparkJson(BigInt(-5))).toEqual({ $bigint: '-5' });
    expect(encodeSparkJson(new Uint8Array([]))).toEqual({ $bytes: '' });
  });

  it('keeps plain JSON and the SDK number[] byte fields as they are', () => {
    const value = { bytes: [1, 2, 255], text: 'a', flag: true, none: null, n: 1.5 };
    expect(encodeSparkJson(value)).toEqual(value);
    expect(decodeSparkJson(value)).toEqual(value);
  });

  it('round-trips nested objects and arrays', () => {
    const value = {
      args: [
        new Uint8Array([1, 2]),
        { transferId: 'x', receiverPublicKey: [2, 3], leaves: [{ nodeId: { id: 'l' }, secret: new Uint8Array([9]) }] },
        [BigInt(7), [new Uint8Array([10])]],
      ],
    };
    const wire = encodeSparkJson(value);
    expect(wire).toEqual({
      args: [
        { $bytes: '0102' },
        { transferId: 'x', receiverPublicKey: [2, 3], leaves: [{ nodeId: { id: 'l' }, secret: { $bytes: '09' } }] },
        [{ $bigint: '7' }, [{ $bytes: '0a' }]],
      ],
    });
    // Through JSON, as through a database row.
    const back = decodeSparkJson(JSON.parse(JSON.stringify(wire))) as typeof value;
    expect(back).toEqual(value);
    expect(back.args[0]).toBeInstanceOf(Uint8Array);
    expect(typeof (back.args[2] as unknown[])[0]).toBe('bigint');
  });

  it('leaves out undefined properties like JSON does', () => {
    expect(encodeSparkJson({ a: 1, b: undefined })).toEqual({ a: 1 });
  });

  it('encodes objects without a prototype', () => {
    const value = Object.assign(Object.create(null), { a: new Uint8Array([1]) });
    expect(encodeSparkJson(value)).toEqual({ a: { $bytes: '01' } });
    expect(decodeSparkJson(Object.assign(Object.create(null), { a: 1 }))).toEqual({ a: 1 });
  });

  it.each([
    ['a function', () => undefined],
    ['a symbol', Symbol('x')],
    ['undefined', undefined],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['a class instance', new Date(0)],
    ['a Map', new Map()],
  ])('refuses to encode %s', (_label, value) => {
    expectInvalid(() => encodeSparkJson(value));
  });

  it.each([
    ['upper-case hex', { $bytes: 'AB' }],
    ['odd-length hex', { $bytes: 'abc' }],
    ['non-hex', { $bytes: 'zz' }],
    ['a number as bytes', { $bytes: 12 }],
    ['an extra key next to $bytes', { $bytes: '00', other: 1 }],
    ['an extra key next to $bigint', { $bigint: '1', other: 1 }],
    ['a fraction as bigint', { $bigint: '1.5' }],
    ['a leading zero', { $bigint: '01' }],
    ['a number as bigint', { $bigint: 1 }],
    ['undefined', undefined],
    ['Infinity', Infinity],
    ['a class instance', new Date(0)],
  ])('refuses to decode %s', (_label, value) => {
    expectInvalid(() => decodeSparkJson(value));
  });

  it('decodes zero and negative bigints', () => {
    expect(decodeSparkJson({ $bigint: '0' })).toBe(BigInt(0));
    expect(decodeSparkJson({ $bigint: '-12' })).toBe(BigInt(-12));
  });

  it('refuses values that nest too deeply, both ways', () => {
    expect(() => encodeSparkJson(nested(SPARK_CODEC_MAX_DEPTH, 1))).not.toThrow();
    expect(() => decodeSparkJson(nested(SPARK_CODEC_MAX_DEPTH, 1))).not.toThrow();
    expectInvalid(() => encodeSparkJson(nested(SPARK_CODEC_MAX_DEPTH + 1, 1)));
    expectInvalid(() => decodeSparkJson(nested(SPARK_CODEC_MAX_DEPTH + 1, 1)));
  });
});
