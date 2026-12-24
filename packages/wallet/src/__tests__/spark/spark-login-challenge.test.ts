/**
 * THE LOGIN CHALLENGE RULE (README of this package, section "Login challenge rule"):
 *
 *   `signAuthenticationChallenge` signs only a login challenge of a Spark operator or of the SSP, in its one
 *   encoding, issued to the identity key of this session, with a timestamp of now. Everything else is refused.
 *
 * The call signs the bytes it is given with the identity key (ECDSA over SHA-256), the scheme of `signMessage` and of
 * the identity proof, so without the rule it signs anything a server sends.
 *
 * The two forms (numbers are protobuf varints in their shortest form, `T` the timestamp):
 *
 *   operator, spark_authn.Challenge, 72 + T bytes:
 *     08 01            version 1
 *     10 T             timestamp, Unix seconds
 *     1a 20 + 32       nonce
 *     22 21 + 33       public key, compressed
 *
 *   SSP, ssp_authn.ProtectedChallenge, 113 + T bytes:
 *     08 01            version 1
 *     52 L             challenge, L = 74 + T in one byte
 *       08 01          version 1
 *       50 T           timestamp, Unix seconds
 *       a2 01 20 + 32  nonce
 *       f2 01 21 + 33  public key, compressed
 *     a2 01 20 + 32    server HMAC
 *
 * The vectors of `fixtures/spark-login-challenge.json` are what Breez SDK Spark 0.28.3 really asked its signer to
 * sign at one login on the hosted Spark regtest (three operators and the SSP), and the two SSP challenges the SDK
 * pins in its own source. The challenges of the tests are written out by `operatorLoginChallenge` and
 * `sspLoginChallenge` of `fake-signers.ts` with Node's Buffer, never by the code under test; the first test ties
 * those two writers to the real vectors.
 */
import type { WalletSparkSignRequest } from '@dfx.swiss/core';
import { createHash } from 'node:crypto';
import derivation from '../fixtures/derivation-v1.json';
import fixture from '../fixtures/spark-login-challenge.json';
import {
  decideSignRequest,
  isDfxLoginText,
  parseSparkLoginChallenge,
  SPARK_LOGIN_CHALLENGE_MAX_SKEW_SECONDS,
  SparkDeviceSession,
  sparkLoginChallengeRefusal,
} from '../../index';
import type { SparkSignContext } from '../../index';
import { KeyRing } from '../../derivation/keyring';
import {
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  KAT_IDENTITY,
  katKeys,
  operatorLoginChallenge,
  OTHER_IDENTITY,
  sspLoginChallenge,
  varint,
  withRequestContext,
} from './fake-signers';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const NOW_SECONDS = NOW / 1000;
const WINDOW = SPARK_LOGIN_CHALLENGE_MAX_SKEW_SECONDS;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const bytesOfHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

/** The challenges of the tests: issued to the known-answer wallet, of now. Each timestamp is 5 bytes. */
const OPERATOR = operatorLoginChallenge({ timestamp: NOW_SECONDS });
const SSP = sspLoginChallenge({ timestamp: NOW_SECONDS });
const T = varint(NOW_SECONDS).length;

/** Where the fields of the two forms lie, by the layout above. */
const OPERATOR_LAYOUT = { timestamp: 3, nonce: 3 + T + 2, key: 3 + T + 2 + 32 + 2 };
const SSP_LAYOUT = { timestamp: 7, nonce: 7 + T + 3, key: 7 + T + 3 + 32 + 3, hmac: 7 + T + 3 + 32 + 3 + 33 + 3 };

/** `bytes` with `count` bytes at `at` replaced by `replacement`. */
function splice(bytes: Buffer, at: number, count: number, ...replacement: (Buffer | number[])[]): Buffer {
  return Buffer.concat([
    bytes.subarray(0, at),
    ...replacement.map((part) => Buffer.from(part)),
    bytes.subarray(at + count),
  ]);
}

const context: SparkSignContext = {
  receives: new Map([['r-1', { method: 'bolt11' }]]),
  sends: new Set(['s-1']),
  // The user confirmed these sends: only then are the signing requests of their jobs answered.
  confirmedSend: () => true,
  identityPublicKey: KAT_IDENTITY,
  now: NOW,
};

/** How the policy decides `bytes` as a `signAuthenticationChallenge` of the job `session`. */
function decide(
  bytes: Uint8Array,
  change: Partial<SparkSignContext> = {},
  job = 'session',
  jobRef: string | null = null,
) {
  return decideSignRequest(
    { job, jobRef, signer: 'spark', method: 'signAuthenticationChallenge', args: [Uint8Array.from(bytes)] },
    { ...context, ...change },
  );
}

const refusal = (reason: string) => ({ allow: false, code: 'policy', reason });
const NO_CHALLENGE = refusal('login-challenge');

describe('Login challenge rule: the two forms', () => {
  it('are, written out field by field, exactly what Breez SDK Spark 0.28.3 asked its signer to sign', () => {
    const key = fixture.identityPublicKey;
    const captured = fixture.challenges.map((item) => item.bytes);
    // Timestamp, nonce and HMAC as they stand in the captured bytes; everything else is the layout above.
    expect(
      operatorLoginChallenge({
        timestamp: 1797274398,
        nonce: 'e4cb8479fe84e7a07089060b7cbd3245b284425ad9790acb75e4f5fcf3ec9ebc',
        publicKey: key,
      }).toString('hex'),
    ).toBe(captured[0]);
    expect(
      operatorLoginChallenge({
        timestamp: 1797274400,
        nonce: 'd23390d439c1021c2219949a9463f596f5f7c0aff724ffa4b8eaaff3b88cf36e',
        publicKey: key,
      }).toString('hex'),
    ).toBe(captured[1]);
    expect(
      operatorLoginChallenge({
        timestamp: 1797274400,
        nonce: 'e5936a7e91151b4f91b5db5d5532041e376b810af8abda260f748de4027b7089',
        publicKey: key,
      }).toString('hex'),
    ).toBe(captured[2]);
    expect(
      sspLoginChallenge({
        timestamp: 1797274404,
        nonce: '8a508a2adc451c189d9a672eb0b2211a898569744f76aaa387168ba616774c81',
        publicKey: key,
        hmac: 'eda55597145bb5b89c8aee7a397e1f426314730a6456b468daca67f920967da9',
      }).toString('hex'),
    ).toBe(captured[3]);
    expect(
      sspLoginChallenge({
        timestamp: 1786974052,
        nonce: '3cc9ed127c551fb4ea5fb97233115307c4fa9233ece3e6087aad7d95e01f9d7e',
        publicKey: fixture.sspSourceVectors[0].publicKey,
        hmac: '543f1936b8b6422fa7fdd92b8bb5aa8b0a31f0c7989675a2fec3a8c6487f42b7',
      }).toString('hex'),
    ).toBe(fixture.sspSourceVectors[0].bytes);
    expect(
      sspLoginChallenge({
        timestamp: 1786978622,
        nonce: '562fb45d2f8388acae10b882c86a08c6f4e4a93742f7f8568f83dd18a8024a32',
        publicKey: fixture.sspSourceVectors[1].publicKey,
        hmac: '14b947efeab6d6a3d34c2e19ee3bc94fbfd8893cf0b09c4d16df9d6d4549ebed',
      }).toString('hex'),
    ).toBe(fixture.sspSourceVectors[1].bytes);
    // The timestamps are the seconds of the capture, within the two seconds the login took.
    for (const [index, timestamp] of [1797274398, 1797274400, 1797274400, 1797274404].entries()) {
      const capturedAt = Date.parse(fixture.challenges[index].capturedAt) / 1000;
      expect(Math.abs(capturedAt - timestamp)).toBeLessThan(25);
      // And the device reads exactly that second out of the captured bytes.
      expect(parseSparkLoginChallenge(bytesOfHex(captured[index]))?.timestamp).toBe(timestamp);
    }
  });

  it('have the lengths 72 + T and 113 + T, and begin with 08 01', () => {
    // One byte less or more is no challenge.
    expect(decide(OPERATOR.subarray(0, 71 + T))).toEqual(NO_CHALLENGE);
    expect(decide(SSP.subarray(0, 112 + T))).toEqual(NO_CHALLENGE);
    expect(decide(splice(OPERATOR, 0, 2, [0x08, 0x02]))).toEqual(NO_CHALLENGE);
    expect(T).toBe(5);
    expect(OPERATOR.length).toBe(72 + T);
    expect(SSP.length).toBe(113 + T);
    expect(SSP[3]).toBe(74 + T);
    for (const bytes of [OPERATOR, SSP, ...fixture.challenges.map((item) => bytesOfHex(item.bytes))]) {
      expect([bytes[0], bytes[1]]).toEqual([0x08, 0x01]);
    }
    expect(fixture.challenges.map((item) => item.bytes.length / 2)).toEqual([77, 77, 77, 118]);
  });

  it.each(fixture.challenges.map((item, index) => [index, item.issuer, item] as const))(
    'reads captured challenge %i (%s): issuer, timestamp, nonce and the key it was issued to',
    (_index, issuer, item) => {
      const parsed = parseSparkLoginChallenge(bytesOfHex(item.bytes));
      expect(parsed?.issuer).toBe(issuer);
      expect(hex(parsed?.publicKey as Uint8Array)).toBe(fixture.identityPublicKey);
      expect(parsed?.nonce.length).toBe(32);
      expect(item.bytes).toContain(hex(parsed?.nonce as Uint8Array));
      expect(Math.abs((parsed?.timestamp as number) - Date.parse(item.capturedAt) / 1000)).toBeLessThan(25);
    },
  );

  it.each(fixture.sspSourceVectors.map((item, index) => [index, item] as const))(
    'reads SSP challenge %i of the SDK source',
    (_index, item) => {
      const parsed = parseSparkLoginChallenge(bytesOfHex(item.bytes));
      expect(parsed?.issuer).toBe('ssp');
      expect(hex(parsed?.publicKey as Uint8Array)).toBe(item.publicKey);
    },
  );
});

describe('Login challenge rule: real challenges', () => {
  const real = [
    ...fixture.challenges.map((item) => ({
      bytes: bytesOfHex(item.bytes),
      identity: fixture.identityPublicKey,
      now: Date.parse(item.capturedAt),
    })),
    // The SDK's source names no time for its two vectors; the time of the test is their own timestamp.
    ...fixture.sspSourceVectors.map((item, index) => ({
      bytes: bytesOfHex(item.bytes),
      identity: item.publicKey,
      now: [1786974052, 1786978622][index] * 1000,
    })),
  ];

  it.each(real.map((item, index) => [index, item] as const))(
    'vector %i is signed for the identity it was issued to, at its time, and for no other identity',
    (_index, item) => {
      expect(decide(item.bytes, { identityPublicKey: item.identity, now: item.now })).toEqual({ allow: true });
      for (const identityPublicKey of [KAT_IDENTITY, OTHER_IDENTITY, undefined, '', item.identity.toUpperCase()]) {
        expect(decide(item.bytes, { identityPublicKey, now: item.now })).toEqual(refusal('login-identity'));
      }
      // The same key with the other parity is another key.
      const flipped = `${item.identity.startsWith('02') ? '03' : '02'}${item.identity.slice(2)}`;
      expect(decide(item.bytes, { identityPublicKey: flipped, now: item.now })).toEqual(refusal('login-identity'));
    },
  );

  it.each(real.map((item, index) => [index, item] as const))(
    'vector %i is refused when it is not of now, earlier or later',
    (_index, item) => {
      const at = (seconds: number) =>
        decide(item.bytes, { identityPublicKey: item.identity, now: item.now + seconds * 1000 });
      expect(at(WINDOW + 30)).toEqual(refusal('login-stale'));
      expect(at(-WINDOW - 30)).toEqual(refusal('login-stale'));
      expect(at(86_400)).toEqual(refusal('login-stale'));
      // At the time of the test suite itself they are long past.
      expect(decide(item.bytes, { identityPublicKey: item.identity, now: NOW })).toEqual(refusal('login-stale'));
    },
  );
});

describe('Login challenge rule: the timestamp', () => {
  const forms = [
    ['operator', operatorLoginChallenge],
    ['SSP', sspLoginChallenge],
  ] as const;

  it(`allows ${WINDOW} seconds either way: the clock of the device is the user's`, () => {
    expect(WINDOW).toBe(300);
  });

  it.each(forms)(
    'signs an %s challenge up to the window before and after now, and no second beyond',
    (_form, build) => {
      for (const offset of [0, 1, -1, 60, -60, WINDOW, -WINDOW]) {
        expect(decide(build({ timestamp: NOW_SECONDS + offset }))).toEqual({ allow: true });
      }
      for (const offset of [WINDOW + 1, -WINDOW - 1, 3600, -3600, 86_400, -86_400]) {
        expect(decide(build({ timestamp: NOW_SECONDS + offset }))).toEqual(refusal('login-stale'));
      }
    },
  );

  it.each(forms)('judges an %s challenge by whole seconds of the device clock', (_form, build) => {
    expect(decide(build({ timestamp: NOW_SECONDS + WINDOW }), { now: NOW + 999 })).toEqual({ allow: true });
    expect(decide(build({ timestamp: NOW_SECONDS + WINDOW + 1 }), { now: NOW + 999 })).toEqual(refusal('login-stale'));
    expect(decide(build({ timestamp: NOW_SECONDS - WINDOW }), { now: NOW + 999 })).toEqual({ allow: true });
    expect(decide(build({ timestamp: NOW_SECONDS - WINDOW }), { now: NOW + 1000 })).toEqual(refusal('login-stale'));
  });

  it.each(forms)(
    'refuses an %s challenge with a timestamp in milliseconds, of 1 or of the largest number',
    (_form, build) => {
      expect(decide(build({ timestamp: NOW }))).toEqual(refusal('login-stale'));
      expect(decide(build({ timestamp: 1 }))).toEqual(refusal('login-stale'));
      expect(decide(build({ timestamp: Number.MAX_SAFE_INTEGER }))).toEqual(refusal('login-stale'));
    },
  );

  it.each(forms)('refuses an %s challenge when the time of the device is not known', (_form, build) => {
    const bytes = build({ timestamp: NOW_SECONDS });
    for (const now of [undefined, NaN, Infinity, -Infinity, '1796126400000' as unknown as number]) {
      expect(decide(bytes, { now })).toEqual(refusal('login-stale'));
    }
    // A clock that stands at zero is a clock: the challenge of now is far from it.
    expect(decide(bytes, { now: 0 })).toEqual(refusal('login-stale'));
    expect(decide(build({ timestamp: 1 }), { now: 0 })).toEqual({ allow: true });
  });

  it('answers through sparkLoginChallengeRefusal what the policy answers', () => {
    expect(sparkLoginChallengeRefusal(OPERATOR, KAT_IDENTITY, NOW)).toBeUndefined();
    expect(sparkLoginChallengeRefusal(SSP, KAT_IDENTITY, NOW)).toBeUndefined();
    expect(sparkLoginChallengeRefusal(SSP, OTHER_IDENTITY, NOW)).toBe('login-identity');
    expect(sparkLoginChallengeRefusal(SSP, KAT_IDENTITY, NOW + (WINDOW + 1) * 1000)).toBe('login-stale');
    expect(sparkLoginChallengeRefusal(SSP.subarray(1), KAT_IDENTITY, NOW)).toBe('login-challenge');
    // The first failing check names the refusal: form, then identity, then time.
    expect(sparkLoginChallengeRefusal(SSP.subarray(1), OTHER_IDENTITY, 0)).toBe('login-challenge');
    expect(sparkLoginChallengeRefusal(SSP, OTHER_IDENTITY, 0)).toBe('login-identity');
  });
});

describe('Login challenge rule: the identity', () => {
  it.each([
    ['operator', operatorLoginChallenge],
    ['SSP', sspLoginChallenge],
  ] as const)('refuses an %s challenge issued to another key, whatever else is right', (_form, build) => {
    expect(decide(build({ timestamp: NOW_SECONDS, publicKey: OTHER_IDENTITY }))).toEqual(refusal('login-identity'));
    const otherParity = `${KAT_IDENTITY.startsWith('02') ? '03' : '02'}${KAT_IDENTITY.slice(2)}`;
    expect(decide(build({ timestamp: NOW_SECONDS, publicKey: otherParity }))).toEqual(refusal('login-identity'));
    // Without the identity of the session nothing is signed.
    expect(decide(build({ timestamp: NOW_SECONDS }), { identityPublicKey: undefined })).toEqual(
      refusal('login-identity'),
    );
  });
});

describe('Login challenge rule: only the job session', () => {
  it('signs a challenge of this wallet, of now, in the job session and in no other, and there nothing else', () => {
    for (const bytes of [OPERATOR, SSP]) {
      expect(decide(bytes)).toEqual({ allow: true });
      for (const [job, jobRef] of [
        ['claim', null],
        ['receive', 'r-1'],
        ['send', 's-1'],
      ] as const) {
        expect(decide(bytes, {}, job, jobRef)).toEqual(refusal('wrong-job'));
      }
      // The job alone signs nothing: the same bytes with their last byte gone are refused in `session`.
      expect(decide(bytes.subarray(0, bytes.length - 1))).toEqual(NO_CHALLENGE);
    }
  });
});

describe('Login challenge rule: one encoding', () => {
  const nonce = Buffer.alloc(32, 0xa5);
  const key = Buffer.from(KAT_IDENTITY, 'hex');
  const hmac = Buffer.alloc(32, 0x5a);
  const time = varint(NOW_SECONDS);
  const { timestamp: opT, nonce: opNonce, key: opKey } = OPERATOR_LAYOUT;
  const { timestamp: sspT, nonce: sspNonce, key: sspKey, hmac: sspHmac } = SSP_LAYOUT;
  /** The uncompressed form of a public key has 65 bytes and begins with 04. */
  const uncompressed = Buffer.concat([Buffer.from([0x04]), key.subarray(1), Buffer.alloc(32, 0x11)]);
  /** The timestamp of now with a zero group added: the same number, not in its shortest form. */
  const longTime = Buffer.concat([time.subarray(0, T - 1), Buffer.from([time[T - 1] | 0x80, 0x00])]);

  it('lays the fields out where the tests below cut them', () => {
    expect(OPERATOR.subarray(opT, opT + T)).toEqual(time);
    expect(OPERATOR.subarray(opNonce, opNonce + 32)).toEqual(nonce);
    expect(OPERATOR.subarray(opKey)).toEqual(key);
    expect(SSP.subarray(sspT, sspT + T)).toEqual(time);
    expect(SSP.subarray(sspNonce, sspNonce + 32)).toEqual(nonce);
    expect(SSP.subarray(sspKey, sspKey + 33)).toEqual(key);
    expect(SSP.subarray(sspHmac)).toEqual(hmac);
    // The device reads the same fields out of them.
    for (const bytes of [OPERATOR, SSP]) {
      const parsed = parseSparkLoginChallenge(bytes);
      expect(parsed?.timestamp).toBe(NOW_SECONDS);
      expect(Buffer.from(parsed?.nonce as Uint8Array)).toEqual(nonce);
      expect(Buffer.from(parsed?.publicKey as Uint8Array)).toEqual(key);
    }
  });

  const operator: [string, Buffer][] = [
    ['version 2', splice(OPERATOR, 1, 1, [0x02])],
    ['version 0', splice(OPERATOR, 1, 1, [0x00])],
    ['the version not in its shortest form', splice(OPERATOR, 1, 1, [0x81, 0x00])],
    ['no version', OPERATOR.subarray(2)],
    ['the version twice', Buffer.concat([Buffer.from([0x08, 0x01]), OPERATOR])],
    ['the version as another wire type', splice(OPERATOR, 0, 1, [0x0a])],
    ['no timestamp', splice(OPERATOR, 2, 1 + T)],
    ['the timestamp twice', splice(OPERATOR, 2, 0, [0x10], time)],
    ['a timestamp of zero', splice(OPERATOR, opT, T, [0x00])],
    ['the timestamp not in its shortest form', splice(OPERATOR, opT, T, longTime)],
    ['a timestamp of nine bytes', splice(OPERATOR, opT, T, Buffer.alloc(8, 0x80), [0x01])],
    ['a negative timestamp (ten bytes)', splice(OPERATOR, opT, T, Buffer.alloc(9, 0xff), [0x01])],
    ['a timestamp beyond 2^53', splice(OPERATOR, opT, T, Buffer.alloc(7, 0xff), [0x7f])],
    ['the timestamp as a fixed 64-bit number', splice(OPERATOR, 2, 1 + T, [0x11], Buffer.alloc(8, 1))],
    ['a timestamp that does not end', splice(OPERATOR, opT, T, Buffer.alloc(T, 0x80))],
    ['no nonce', splice(OPERATOR, opNonce - 2, 34)],
    ['the nonce twice', splice(OPERATOR, opNonce - 2, 0, [0x1a, 0x20], nonce)],
    ['a nonce of 31 bytes', splice(OPERATOR, opNonce - 1, 33, [0x1f], nonce.subarray(1))],
    ['a nonce of 33 bytes', splice(OPERATOR, opNonce - 1, 33, [0x21], nonce, [0xa5])],
    ['an empty nonce', splice(OPERATOR, opNonce - 1, 33, [0x00])],
    ['the nonce length not in its shortest form', splice(OPERATOR, opNonce - 1, 1, [0xa0, 0x00])],
    ['no public key', OPERATOR.subarray(0, opKey - 2)],
    ['the public key twice', Buffer.concat([OPERATOR, Buffer.from([0x22, 0x21]), key])],
    ['an uncompressed public key', splice(OPERATOR, opKey - 1, 34, [0x41], uncompressed)],
    ['a public key of 33 bytes that begins with 04', splice(OPERATOR, opKey, 1, [0x04])],
    ['a public key of 33 bytes that begins with 00', splice(OPERATOR, opKey, 1, [0x00])],
    ['a public key of 34 bytes that begins like this one', splice(OPERATOR, opKey - 1, 34, [0x22], key, [0x00])],
    ['a public key of 32 bytes that begins with 02', splice(OPERATOR, opKey - 1, 34, [0x20, 0x02], key.subarray(2))],
    [
      'a public key of 65 bytes that begins with 02',
      splice(OPERATOR, opKey - 1, 34, [0x41, 0x02], key, key.subarray(2)),
    ],
    ['an x-only public key', splice(OPERATOR, opKey - 1, 34, [0x20], key.subarray(1))],
    ['a public key of 32 bytes', OPERATOR.subarray(0, OPERATOR.length - 1)],
    ['the key length not in its shortest form', splice(OPERATOR, opKey - 1, 1, [0xa1, 0x00])],
    [
      'the nonce before the timestamp',
      Buffer.concat([
        OPERATOR.subarray(0, 2),
        OPERATOR.subarray(opNonce - 2, opKey - 2),
        OPERATOR.subarray(2, opNonce - 2),
        OPERATOR.subarray(opKey - 2),
      ]),
    ],
    [
      'the public key before the nonce',
      Buffer.concat([
        OPERATOR.subarray(0, opNonce - 2),
        OPERATOR.subarray(opKey - 2),
        OPERATOR.subarray(opNonce - 2, opKey - 2),
      ]),
    ],
    ['the version at the end', Buffer.concat([OPERATOR.subarray(2), OPERATOR.subarray(0, 2)])],
    ['a field 5 after the key', Buffer.concat([OPERATOR, Buffer.from([0x28, 0x01])])],
    ['a field 5 before the key', splice(OPERATOR, opKey - 2, 0, [0x28, 0x01])],
    ['an unknown bytes field between timestamp and nonce', splice(OPERATOR, opNonce - 2, 0, [0x7a, 0x01, 0x00])],
    ['a byte after it', Buffer.concat([OPERATOR, Buffer.from([0x00])])],
    ['a byte before it', Buffer.concat([Buffer.from([0x00]), OPERATOR])],
    ['the challenge twice', Buffer.concat([OPERATOR, OPERATOR])],
    ['nothing', Buffer.alloc(0)],
    ['the fields of the SSP form without their frame', SSP.subarray(4, sspHmac - 3)],
    [
      'the protected challenge of an operator (the SDK signs only the challenge inside)',
      Buffer.concat([Buffer.from([0x08, 0x01, 0x12, OPERATOR.length]), OPERATOR, Buffer.from([0x1a, 0x20]), hmac]),
    ],
  ];

  it.each(operator)('refuses an operator challenge with %s', (_label, bytes) => {
    expect(parseSparkLoginChallenge(bytes)).toBeUndefined();
    expect(decide(bytes)).toEqual(NO_CHALLENGE);
  });

  const inner = SSP.subarray(4, sspHmac - 3);
  /** An SSP challenge around `challenge`, with the length byte that fits it. */
  const framed = (challenge: Buffer, tail: Buffer = SSP.subarray(sspHmac - 3)) =>
    Buffer.concat([Buffer.from([0x08, 0x01, 0x52, challenge.length]), challenge, tail]);
  const innerT = sspT - 4;
  const innerNonce = sspNonce - 4;
  const innerKey = sspKey - 4;

  const ssp: [string, Buffer][] = [
    ['version 2', splice(SSP, 1, 1, [0x02])],
    ['version 0', splice(SSP, 1, 1, [0x00])],
    ['no version', SSP.subarray(2)],
    ['the version twice', Buffer.concat([Buffer.from([0x08, 0x01]), SSP])],
    ['the version not in its shortest form', splice(SSP, 1, 1, [0x81, 0x00])],
    ['no challenge', Buffer.concat([SSP.subarray(0, 2), SSP.subarray(sspHmac - 3)])],
    ['an empty challenge', framed(Buffer.alloc(0))],
    ['the challenge twice', Buffer.concat([SSP.subarray(0, sspHmac - 3), SSP.subarray(2)])],
    ['a length one too large', splice(SSP, 3, 1, [inner.length + 1])],
    ['a length one too small', splice(SSP, 3, 1, [inner.length - 1])],
    ['a length that takes the HMAC in', splice(SSP, 3, 1, [inner.length + 35])],
    ['the length not in its shortest form', splice(SSP, 3, 1, [inner.length | 0x80, 0x00])],
    ['the challenge under the field number of an operator', splice(SSP, 2, 1, [0x12])],
    ['version 2 of the challenge', framed(splice(inner, 1, 1, [0x02]))],
    ['no version of the challenge', framed(inner.subarray(2))],
    ['the version of the challenge twice', framed(Buffer.concat([Buffer.from([0x08, 0x01]), inner]))],
    ['no timestamp', framed(splice(inner, 2, 1 + T))],
    ['the timestamp twice', framed(splice(inner, 2, 0, [0x50], time))],
    ['a timestamp of zero', framed(splice(inner, innerT, T, [0x00]))],
    ['the timestamp not in its shortest form', framed(splice(inner, innerT, T, longTime))],
    ['a timestamp of nine bytes', framed(splice(inner, innerT, T, Buffer.alloc(8, 0x80), [0x01]))],
    ['a negative timestamp (ten bytes)', framed(splice(inner, innerT, T, Buffer.alloc(9, 0xff), [0x01]))],
    ['the timestamp under the field number of an operator', framed(splice(inner, 2, 1, [0x10]))],
    ['no nonce', framed(splice(inner, innerNonce - 3, 35))],
    ['the nonce twice', framed(splice(inner, innerNonce - 3, 0, [0xa2, 0x01, 0x20], nonce))],
    ['a nonce of 31 bytes', framed(splice(inner, innerNonce - 1, 33, [0x1f], nonce.subarray(1)))],
    ['a nonce of 33 bytes', framed(splice(inner, innerNonce - 1, 33, [0x21], nonce, [0xa5]))],
    ['the nonce tag not in its shortest form', framed(splice(inner, innerNonce - 3, 2, [0xa2, 0x81, 0x00]))],
    ['the nonce under the field number of an operator', framed(splice(inner, innerNonce - 3, 2, [0x1a]))],
    ['no public key', framed(inner.subarray(0, innerKey - 3))],
    ['the public key twice', framed(Buffer.concat([inner, Buffer.from([0xf2, 0x01, 0x21]), key]))],
    ['an uncompressed public key', framed(splice(inner, innerKey - 1, 34, [0x41], uncompressed))],
    ['a public key of 33 bytes that begins with 04', framed(splice(inner, innerKey, 1, [0x04]))],
    ['an x-only public key', framed(splice(inner, innerKey - 1, 34, [0x20], key.subarray(1)))],
    [
      'a public key of 34 bytes that begins like this one',
      framed(splice(inner, innerKey - 1, 34, [0x22], key, [0x00])),
    ],
    [
      'a public key of 32 bytes that begins with 02',
      framed(splice(inner, innerKey - 1, 34, [0x20, 0x02], key.subarray(2))),
    ],
    [
      'the public key before the nonce',
      framed(
        Buffer.concat([
          inner.subarray(0, innerNonce - 3),
          inner.subarray(innerKey - 3),
          inner.subarray(innerNonce - 3, innerKey - 3),
        ]),
      ),
    ],
    [
      'the nonce before the timestamp',
      framed(
        Buffer.concat([
          inner.subarray(0, 2),
          inner.subarray(innerNonce - 3, innerKey - 3),
          inner.subarray(2, innerNonce - 3),
          inner.subarray(innerKey - 3),
        ]),
      ),
    ],
    ['a further field inside the challenge', framed(Buffer.concat([inner, Buffer.from([0xc0, 0x02, 0x01])]))],
    ['no HMAC', SSP.subarray(0, sspHmac - 3)],
    ['the HMAC twice', Buffer.concat([SSP, SSP.subarray(sspHmac - 3)])],
    ['an HMAC of 31 bytes', splice(SSP, sspHmac - 1, 33, [0x1f], hmac.subarray(1))],
    ['an HMAC of 33 bytes', splice(SSP, sspHmac - 1, 33, [0x21], hmac, [0x5a])],
    ['an empty HMAC', splice(SSP, sspHmac - 1, 33, [0x00])],
    ['the HMAC length not in its shortest form', splice(SSP, sspHmac - 1, 1, [0xa0, 0x00])],
    [
      'the HMAC before the challenge',
      Buffer.concat([SSP.subarray(0, 2), SSP.subarray(sspHmac - 3), SSP.subarray(2, sspHmac - 3)]),
    ],
    ['the HMAC under the field number of an operator', splice(SSP, sspHmac - 3, 2, [0x1a])],
    ['a further field after the HMAC', Buffer.concat([SSP, Buffer.from([0xf0, 0x01, 0x01])])],
    ['a further field before the HMAC', splice(SSP, sspHmac - 3, 0, [0x58, 0x01])],
    ['a byte after it', Buffer.concat([SSP, Buffer.from([0x00])])],
    ['a byte before it', Buffer.concat([Buffer.from([0x00]), SSP])],
    ['the challenge of an operator in the frame of the SSP', framed(OPERATOR)],
    ['an operator challenge after it', Buffer.concat([SSP, OPERATOR])],
  ];

  it.each(ssp)('refuses an SSP challenge with %s', (_label, bytes) => {
    expect(parseSparkLoginChallenge(bytes)).toBeUndefined();
    expect(decide(bytes)).toEqual(NO_CHALLENGE);
  });

  it.each([
    ['operator', OPERATOR],
    ['SSP', SSP],
  ] as const)('refuses every proper prefix of an %s challenge and every longer byte string', (_form, bytes) => {
    for (let length = 0; length < bytes.length; length++) {
      expect(decide(bytes.subarray(0, length))).toEqual(NO_CHALLENGE);
    }
    for (const more of [[0x00], [0x08, 0x01], Array.from(bytes)]) {
      expect(decide(Buffer.concat([bytes, Buffer.from(more)]))).toEqual(NO_CHALLENGE);
    }
  });

  /**
   * What a server chooses in a challenge the device signs: 32 bytes of nonce, in the SSP form 32 more of HMAC, and
   * the seconds of the window. Every other bit is fixed: changing it is refused.
   */
  it.each([
    ['operator', OPERATOR, [[opNonce, opNonce + 32]], [opT, opT + T]],
    [
      'SSP',
      SSP,
      [
        [sspNonce, sspNonce + 32],
        [sspHmac, sspHmac + 32],
      ],
      [sspT, sspT + T],
    ],
  ] as const)(
    'signs an %s challenge with any bit changed only in the nonce, the HMAC or the seconds',
    (_form, bytes, free, timeRange) => {
      const inRange = (index: number, [from, to]: readonly [number, number]) => index >= from && index < to;
      const signed: number[] = [];
      for (let index = 0; index < bytes.length; index++) {
        for (let bit = 0; bit < 8; bit++) {
          const changed = Buffer.from(bytes);
          changed[index] ^= 1 << bit;
          const decision = decide(changed);
          if (free.some((range) => inRange(index, range))) {
            expect(decision).toEqual({ allow: true });
          } else if (inRange(index, timeRange)) {
            // A changed timestamp is another time: signed only when it is still a time within the window.
            if (decision.allow) signed.push(index * 8 + bit);
            else expect(['login-stale', 'login-challenge']).toContain(decision.reason);
          } else {
            expect(decision.allow).toBe(false);
            expect(decision).toMatchObject({ code: 'policy' });
          }
        }
      }
      // Of the timestamp only its lowest bits stay within the window: at most 512 seconds, bits 0 to 8.
      const first = timeRange[0] * 8;
      expect(signed.every((position) => [0, 1, 2, 3, 4, 5, 6, 8, 9].includes(position - first))).toBe(true);
      expect(signed.length).toBeGreaterThan(0);
    },
  );

  it('reads the bytes whether they come as a Uint8Array view or a Buffer', () => {
    const padded = Buffer.concat([Buffer.from([0xff, 0xff]), OPERATOR, Buffer.from([0xff])]);
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 2, OPERATOR.length);
    expect(parseSparkLoginChallenge(view)).toMatchObject({ issuer: 'operator', timestamp: NOW_SECONDS });
    expect(parseSparkLoginChallenge(SSP)).toMatchObject({ issuer: 'ssp', timestamp: NOW_SECONDS });
  });
});

// --- Through the real session: what the review's probes got signed ---------------------------------------------

let nextId = 0;

function signRequest(change: Partial<WalletSparkSignRequest>): WalletSparkSignRequest {
  nextId++;
  return withRequestContext({
    id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
    job: 'session',
    jobRef: null,
    signer: 'spark',
    method: 'signAuthenticationChallenge',
    request: { args: [] },
    createdAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...change,
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

/** A running session of the known-answer wallet; `ask` hands it one `signAuthenticationChallenge` request. */
async function start() {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  const waiting: ((value: { requests: WalletSparkSignRequest[] }) => void)[] = [];
  api.sparkSignRequests.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader: fakeLoader(fakeModule(signers)),
    environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    random: () => 0.5,
  });
  await session.connect(katKeys());
  await flush();
  signers.sparkSigner.signMessage.mockClear();

  /** Answers how the device decided: `signed`, or `refused: <code>`. */
  const ask = async (bytes: Uint8Array, change: Partial<WalletSparkSignRequest> = {}): Promise<string> => {
    const request = signRequest({ request: { args: [{ $bytes: hex(bytes) }] }, ...change });
    await flush();
    (waiting.shift() as (value: { requests: WalletSparkSignRequest[] }) => void)({ requests: [request] });
    await flush();
    const refused = api.sparkRefuseSignRequest.mock.calls.find(([id]) => id === request.id);
    if (refused) return `refused: ${(refused[1] as { code: string }).code}`;
    expect(api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).toContain(request.id);
    return 'signed';
  };
  /** Everything the SDK's signer was asked to sign with the identity key, as hex. */
  const signedBytes = () =>
    [...signers.sparkSigner.signAuthenticationChallenge.mock.calls, ...signers.sparkSigner.signMessage.mock.calls].map(
      ([bytes]) => hex(bytes as Uint8Array),
    );
  return { api, signers, session, ask, signedBytes };
}

const text = (value: string): Buffer => Buffer.from(value, 'utf8');

function uint64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

/** A claim message (README "Claim signature rule") for a made-up transfer, operator and package. */
function forgedClaimMessage(): Buffer {
  const withLength = (bytes: Buffer) => Buffer.concat([uint64(bytes.length), bytes]);
  const tag = createHash('sha256')
    .update(Buffer.concat(['spark', 'claim', 'signing payload'].map((word) => withLength(text(word)))))
    .digest();
  return Buffer.concat([
    tag,
    tag,
    withLength(Buffer.from('01a26576a3f97f038dc2a1264c16aaad', 'hex')),
    withLength(uint64(1)),
    withLength(text('66'.repeat(32))),
    withLength(Buffer.from('attacker package')),
  ]);
}

const SPARK_ADDRESS = derivation.vectors[0].spark.address;
const DFX_LOGIN = `By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address_${SPARK_ADDRESS}`;

/** The inputs the review got signed through `signAuthenticationChallenge` in the job `session`, and some more. */
const PROBES: [string, Buffer][] = [
  ['a claim message forged for a made-up transfer, operator and package', forgedClaimMessage()],
  ['an LNURL registration', text(`breez-lnurl:v2:register:attacker-${KAT_IDENTITY}-1796126400`)],
  ['a DFX login text', text(DFX_LOGIN)],
  ['a DFX login text of an environment', text(`[dev]_${DFX_LOGIN}`)],
  ['a legacy LNURL transfer text', text(`transfer:alice-${OTHER_IDENTITY}`)],
  [
    'bytes shaped like leaf id, transfer id and ciphertext',
    Buffer.concat([
      text('019a8d1c-5b7e-7c3a-9f10-6d2e4b8a1c55'),
      text('01a26576-a3f9-7f03-8dc2-a1264c16aaad'),
      Buffer.alloc(113, 0xc1),
    ]),
  ],
  ['32 bytes', Buffer.alloc(32, 7)],
  ['two bytes', Buffer.from([7, 7])],
  ['no bytes', Buffer.alloc(0)],
  [
    'a challenge of now for another wallet',
    operatorLoginChallenge({ timestamp: NOW_SECONDS, publicKey: OTHER_IDENTITY }),
  ],
  [
    'an SSP challenge of now for another wallet',
    sspLoginChallenge({ timestamp: NOW_SECONDS, publicKey: OTHER_IDENTITY }),
  ],
  ['a challenge of this wallet of an hour ago', operatorLoginChallenge({ timestamp: NOW_SECONDS - 3600 })],
  ['an SSP challenge of this wallet of an hour ago', sspLoginChallenge({ timestamp: NOW_SECONDS - 3600 })],
  ['a challenge of this wallet of in an hour', operatorLoginChallenge({ timestamp: NOW_SECONDS + 3600 })],
  ['a challenge of this wallet with a byte after it', Buffer.concat([OPERATOR, Buffer.from([0])])],
  ['a real operator challenge of another wallet', Buffer.from(fixture.challenges[0].bytes, 'hex')],
  ['a real SSP challenge of another wallet', Buffer.from(fixture.challenges[3].bytes, 'hex')],
];

describe('Login challenge rule: through the device session', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(PROBES)('refuses %s and signs nothing', async (_label, bytes) => {
    const { ask, signedBytes, signers, session } = await start();
    expect(await ask(bytes)).toBe('refused: policy');
    expect(signedBytes()).toEqual([]);
    expect(signers.sparkSigner.signAuthenticationChallenge).not.toHaveBeenCalled();
    await session.disconnect();
  });

  it.each(PROBES)('refuses %s by the policy in every job', (_label, bytes) => {
    for (const [job, jobRef] of [
      ['session', null],
      ['claim', null],
      ['receive', 'r-1'],
      ['send', 's-1'],
    ] as const) {
      const decision = decide(bytes, {}, job, jobRef);
      expect(decision).toMatchObject({ allow: false, code: 'policy' });
    }
  });

  it.each([
    ['an operator', OPERATOR],
    ['the SSP', SSP],
  ] as const)('signs a login challenge of %s for this wallet, of now: exactly its bytes', async (_issuer, bytes) => {
    const { ask, signedBytes, session } = await start();
    // Not in the job claim, and not with one bit of its fixed part changed.
    expect(await ask(bytes, { job: 'claim' })).toBe('refused: policy');
    const changed = Buffer.from(bytes);
    changed[1] ^= 0x02;
    expect(await ask(changed)).toBe('refused: policy');
    expect(signedBytes()).toEqual([]);
    expect(await ask(bytes)).toBe('signed');
    expect(signedBytes()).toEqual([bytes.toString('hex')]);
    await session.disconnect();
  });

  it('judges the time when the request is decided, not when the session started', async () => {
    const { ask, signedBytes, session } = await start();
    // The time is the device's, not the request's: a challenge of an hour ago stays stale when the request says it
    // was created then.
    const old = operatorLoginChallenge({ timestamp: NOW_SECONDS - 3600 });
    expect(await ask(old, { createdAt: new Date(NOW - 3_600_000).toISOString() })).toBe('refused: policy');
    // The clock moves on by ten minutes: the challenge of the session start is past, one of now is signed.
    jest.setSystemTime(NOW + 600_000);
    expect(await ask(OPERATOR)).toBe('refused: policy');
    const fresh = operatorLoginChallenge({ timestamp: NOW_SECONDS + 600 });
    expect(await ask(fresh)).toBe('signed');
    expect(signedBytes()).toEqual([fresh.toString('hex')]);
    await session.disconnect();
  });

  it('signs for the identity of its own signer: a challenge for the key of another key ring is refused', async () => {
    // The same bytes that the session of the known-answer wallet signs are refused once the signer is another's.
    const api = fakeWalletApi();
    const other = derivation.vectors[1];
    const signers = fakeSigners(other.spark.identityPublicKey);
    const waiting: ((value: { requests: WalletSparkSignRequest[] }) => void)[] = [];
    api.sparkSignRequests.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
    const session = new SparkDeviceSession({
      enabled: true,
      api,
      loader: fakeLoader(fakeModule(signers)),
      environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
      token: 'tok',
      accountId: FAKE_ACCOUNT_ID,
      random: () => 0.5,
    });
    await session.connect(KeyRing.fromMnemonic(other.mnemonic, { bitcoinNetwork: 'mainnet' }));
    await flush();
    const mine = signRequest({ request: { args: [{ $bytes: hex(OPERATOR) }] } });
    const theirs = signRequest({
      request: {
        args: [
          { $bytes: hex(operatorLoginChallenge({ timestamp: NOW_SECONDS, publicKey: other.spark.identityPublicKey })) },
        ],
      },
    });
    await flush();
    (waiting.shift() as (value: { requests: WalletSparkSignRequest[] }) => void)({ requests: [mine, theirs] });
    await flush();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(mine.id, { code: 'policy' }, 'tok');
    expect(api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).toEqual([theirs.id]);
    expect(signers.sparkSigner.signAuthenticationChallenge).toHaveBeenCalledTimes(1);
    await session.disconnect();
  });
});

describe('Login challenge rule: a signed challenge is nothing else', () => {
  it('begins with bytes no other signed message begins with, and has a length of its own', () => {
    const others: Buffer[] = PROBES.slice(0, 6).map(([, bytes]) => bytes);
    others.push(text('DFX wallet: prove Spark identity\npurpose: session'));
    for (const other of others) {
      expect([other[0], other[1]]).not.toEqual([0x08, 0x01]);
      // So none of them is a challenge, also not with the two first bytes of one put before it.
      expect(decide(other)).toMatchObject({ allow: false, code: 'policy' });
      expect(decide(Buffer.concat([Buffer.from([0x08, 0x01]), other]))).toMatchObject({ allow: false, code: 'policy' });
    }
    // The DFX login probes are texts the login guard knows.
    expect(isDfxLoginText(DFX_LOGIN)).toBe(true);
    expect(isDfxLoginText(`[dev]_${DFX_LOGIN}`)).toBe(true);
    // A claim message has at least 104 + 80 bytes and two 32-byte tags first; a challenge is 77 or 118 bytes today.
    expect(forgedClaimMessage().length).toBeGreaterThan(104 + 80);
    expect([OPERATOR.length, SSP.length]).toEqual([77, 118]);
    // Texts are printable; 08 and 01 are control characters.
    for (const byte of [0x08, 0x01]) expect(byte).toBeLessThan(0x20);
  });
});
