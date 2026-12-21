/**
 * THE CLAIM SIGNATURE RULE (README of this package, section "Claim signature rule"):
 *
 *   The device signs only the claim message it built itself, and rejects everything else.
 *
 * `signMessage` signs given bytes with the Spark identity key, so it is the one signer call that could sign anything.
 * The device therefore never reads the message of a sign request. When it has answered a `prepareClaim`, it builds the
 * signing payload of that claim package itself, from the request it answered and its own answer, and keeps it as an
 * open claim of the job it was prepared in. A `signMessage` is signed only when its bytes are exactly an open claim
 * and it comes in that same job; the claim is used up before the signer runs.
 *
 * The message, every field in order (all lengths are 8 bytes, big-endian):
 *
 *   #  field              bytes          source
 *   1  tag                32             constant: SHA-256(len|"spark" len|"claim" len|"signing payload")
 *   2  tag                32             the same constant again
 *   3  length of 4        8              16
 *   4  transfer id        16             `transferId` of the prepareClaim request the device answered (UUID as bytes)
 *   5  length of 6        8              8
 *   6  operator count     8              number of `operatorPackages` in the device's own answer
 *   then per operator, sorted by field 8:
 *   7  length of 8        8              64
 *   8  operator id        64             `operatorIdentifier` (32 bytes) of the answer, as lower-case hex text
 *   9  length of 10       8              length of the package
 *   10 encrypted package  as answered    `encryptedPackage` of the answer
 *
 * The message carries no amount and no network of its own. The amount of a claim is in its leaves; other leaves give
 * another answer, so another field 10. The network is the session's: open claims belong to one session, which has one
 * network and one signer.
 *
 * Every test here runs the real `SparkDeviceSession` with the real policy (`decideSignRequest`) and rule
 * (`SparkClaimRule`); only wallet-api and the SDK's signer are fakes. The expected message is built by `reference`
 * below with Node's own primitives, never by the code under test.
 *
 * The tests were checked against loosened versions of the rule (see the README section for the measured table): a
 * comparison of a prefix only, a field left out of the built payload, a claim that is not used up, and any job
 * accepted. Each of them turns tests of this file red.
 */
import type { WalletSparkSend, WalletSparkSignRequest } from '@dfx.swiss/core';
import { createHash } from 'node:crypto';
import fixture from '../fixtures/derivation-v1.json';
import captured from '../fixtures/spark-claim-payload.json';
import {
  decideSignRequest,
  SPARK_MAX_OPEN_CLAIMS,
  SparkClaimRule,
  SparkDeviceSession,
  SparkDeviceSessionOptions,
} from '../../index';
import {
  apiError,
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  OPERATOR_RECIPIENTS,
  claimLeaf,
  claimRequest,
  KAT_MNEMONIC,
  OTHER_IDENTITY,
  withSignContext,
  withRequestContext,
} from './fake-signers';
import { KeyRing } from '../../derivation/keyring';
import { SPARK_DEFER_MS } from '../../spark/device/spark-device-session';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

const NOW = Date.parse('2026-12-01T12:00:00.000Z');

// --- The reference: the message as the format above says, written with Node's Buffer and crypto --------------------

function uint64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

const withLength = (bytes: Buffer): Buffer => Buffer.concat([uint64(bytes.length), bytes]);

const TAG = createHash('sha256')
  .update(Buffer.concat(['spark', 'claim', 'signing payload'].map((word) => withLength(Buffer.from(word)))))
  .digest();

/** One operator's part of a claim: its identifier (32 bytes as 64 hex characters) and its encrypted package. */
type OperatorPackage = [identifierHex: string, encryptedPackage: number[]];

interface Claim {
  transferId: string;
  packages: OperatorPackage[];
}

/** The fields of the message of `claim`, one buffer per field of the table above. */
function fields(claim: Claim): Buffer[] {
  const sorted = [...claim.packages].sort(([a], [b]) => (a < b ? -1 : 1));
  const transferId = Buffer.from(claim.transferId.replace(/-/g, ''), 'hex');
  return [
    TAG,
    TAG,
    uint64(transferId.length),
    transferId,
    uint64(8),
    uint64(sorted.length),
    ...sorted.flatMap(([identifier, encrypted]) => [
      uint64(identifier.length),
      Buffer.from(identifier, 'ascii'),
      uint64(encrypted.length),
      Buffer.from(encrypted),
    ]),
  ];
}

const reference = (claim: Claim): Buffer => Buffer.concat(fields(claim));

/** The message with field `index` (0-based, table above) replaced. */
function withField(claim: Claim, index: number, replacement: Buffer): Buffer {
  return Buffer.concat(fields(claim).map((field, at) => (at === index ? replacement : field)));
}

/** `bytes` with its last byte changed. */
function lastByteChanged(bytes: Buffer): Buffer {
  const out = Buffer.from(bytes);
  out[out.length - 1] ^= 0x01;
  return out;
}

// --- Claims of the tests ---------------------------------------------------------------------------------------

const operator = (last: number): string => `${'00'.repeat(31)}${last.toString(16).padStart(2, '0')}`;

/** A claim of three operators. */
const CLAIM: Claim = {
  transferId: '01a26576-a3f9-7f03-8dc2-a1264c16aaad',
  packages: [
    [operator(1), [0x11, 0x12, 0x13]],
    [operator(2), [0x21, 0x22, 0x23]],
    [operator(3), [0x31, 0x32, 0x33]],
  ],
};
/** Another claim: another transfer, with the same packages. */
const OTHER_TRANSFER: Claim = { ...CLAIM, transferId: '01a26576-a3f9-7f03-8dc2-a1264c16aaae' };
/** The same transfer claimed with other leaves, so another amount: the signer answers other packages. */
const OTHER_AMOUNT: Claim = {
  ...CLAIM,
  packages: [
    [operator(1), [0x11, 0x12, 0x14]],
    [operator(2), [0x21, 0x22, 0x24]],
    [operator(3), [0x31, 0x32, 0x34]],
  ],
};

// --- The session under test --------------------------------------------------------------------------------------

let nextId = 0;

function signRequest(change: Partial<WalletSparkSignRequest>): WalletSparkSignRequest {
  nextId++;
  return withRequestContext({
    id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
    job: 'claim',
    jobRef: null,
    signer: 'spark',
    method: 'prepareClaim',
    request: { args: [] },
    createdAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...change,
  });
}

type Job = { job: string; jobRef: string | null };
const CLAIM_JOB: Job = { job: 'claim', jobRef: null };
const sendJob = (id: string): Job => ({ job: 'send', jobRef: id });

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

const RECEIVER = fixture.vectors[1].spark;

/** A prepared send `id` of this device, as wallet-api answers it. */
function preparedSend(id: string, clientRequestId: string): WalletSparkSend {
  const pkg = {
    type: 'transfer',
    prepareTransfer: {
      transferId: 't',
      receiverPublicKey: Array.from(Buffer.from(RECEIVER.identityPublicKey, 'hex')),
      leaves: [],
      operatorRecipients: OPERATOR_RECIPIENTS,
      threshold: 2,
    },
    amountSat: 1000,
    feeSat: 0,
    target: { type: 'spark', address: RECEIVER.address },
  };
  return withSignContext({
    id,
    destination: RECEIVER.address,
    kind: 'sparkAddress',
    invoiceExpiresAt: null,
    amountSats: 1000,
    amountFiat: null,
    rate: null,
    clientRequestId,
    status: 'prepared',
    package: pkg,
    amountSat: 1000,
    feeSat: 0,
    target: pkg.target,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(NOW).toISOString(),
    preparedAt: null,
    signedAt: null,
    publishedAt: null,
    expiresAt: new Date(NOW + 600_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  });
}

/**
 * A running session. Its fake SDK signer answers `prepareClaim` for each claim of `claims` with that claim's
 * packages (found by the transfer id of the request) and records every message `signMessage` is asked to sign.
 */
async function start(claims: Claim[] = [CLAIM], options: Partial<SparkDeviceSessionOptions> = {}) {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  signers.sparkSigner.prepareClaim.mockImplementation(async (request: { transferId: string }) => {
    const claim = claims.find((item) => item.transferId === request.transferId);
    return {
      operatorPackages: (claim?.packages ?? []).map(([identifier, encryptedPackage]) => ({
        operatorIdentifier: { bytes: Array.from(Buffer.from(identifier, 'hex')) },
        encryptedPackage,
      })),
    };
  });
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
    ...options,
  });
  await session.connect(katKeys());
  await flush();

  /** Hands the session these sign requests, as its long poll would, and lets it answer them. */
  const deliver = async (requests: WalletSparkSignRequest[]) => {
    await flush();
    (waiting.shift() as (value: { requests: WalletSparkSignRequest[] }) => void)({ requests });
    await flush();
  };
  /** The sync service asks the device to prepare the claim package of `claim` in `job`. */
  const prepareClaim = async (claim: Claim, job: Job = CLAIM_JOB) => {
    const request = signRequest({
      ...job,
      method: 'prepareClaim',
      // Every transfer brings its own leaf: a leaf the wallet holds from one claim is in no other (held leaf rule).
      request: { args: [claimRequest(claim.transferId, { leaves: [claimLeaf(`leaf-${claim.transferId}`)] })] },
    });
    await deliver([request]);
    return request;
  };
  /** The sync service asks the device to sign `message` in `job`. Answers how the device decided. */
  const signMessage = async (message: Buffer, job: Job = CLAIM_JOB): Promise<'signed' | string> => {
    const request = signRequest({
      ...job,
      method: 'signMessage',
      request: { args: [{ $bytes: message.toString('hex') }] },
    });
    await deliver([request]);
    const refusal = api.sparkRefuseSignRequest.mock.calls.find(([id]) => id === request.id);
    if (refusal) return `refused: ${(refusal[1] as { code: string }).code}`;
    expect(api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).toContain(request.id);
    return 'signed';
  };
  /** Every message the SDK's signer was asked to sign, as hex. The identity proof is not signed by this signer. */
  const signedMessages = () =>
    signers.sparkSigner.signMessage.mock.calls.map(([bytes]) => Buffer.from(bytes as Uint8Array).toString('hex'));
  /**
   * Starts a send of this device that the user confirms, so that the session is bound to send `id`: a send is bound
   * at the user's yes. The answer to its signature does not come back, so the send stays on its way.
   */
  const openSend = async (id: string, clientRequestId: string) => {
    api.sparkCreateSend.mockResolvedValueOnce(preparedSend(id, clientRequestId));
    api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    void session.send({ destination: RECEIVER.address, amountSats: 1000, clientRequestId }, () => true);
    await flush();
  };
  return { api, signers, session, deliver, prepareClaim, signMessage, signedMessages, openSend };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

const REFUSED = 'refused: policy';

describe('Claim signature rule: the message the device builds', () => {
  it('is, for a real claim, exactly what Breez SDK Spark 0.28.3 asked signMessage to sign', async () => {
    // `captured`: transfer id, operator packages and the message of a real claim, recorded from the SDK.
    const real: Claim = {
      transferId: captured.transferId,
      packages: captured.operatorPackages.map(
        (item): OperatorPackage => [item.operatorIdentifier, Array.from(Buffer.from(item.encryptedPackage, 'hex'))],
      ),
    };
    expect(reference(real).toString('hex')).toBe(captured.message);

    const { prepareClaim, signMessage, signedMessages, session } = await start([real]);
    await prepareClaim(real);
    expect(await signMessage(Buffer.from(captured.message, 'hex'))).toBe('signed');
    expect(signedMessages()).toEqual([captured.message]);
    await session.disconnect();
  });

  it('has the fields of the format, in their order and with their lengths', () => {
    const parts = fields(CLAIM);
    expect(parts.map((part) => part.length)).toEqual([32, 32, 8, 16, 8, 8, 8, 64, 8, 3, 8, 64, 8, 3, 8, 64, 8, 3]);
    expect(reference(CLAIM).length).toBe(32 + 32 + 8 + 16 + 8 + 8 + 3 * (8 + 64 + 8 + 3));
    expect(parts[0].toString('hex')).toBe('2c808446fc29e1fb632aebbf2b9c392e1c794053f2c681c19e43dc9abeb808de');
  });

  it('is signed when the sync service sends exactly it, in the job claim', async () => {
    const { prepareClaim, signMessage, signedMessages, session } = await start();
    await prepareClaim(CLAIM);
    expect(await signMessage(reference(CLAIM))).toBe('signed');
    expect(signedMessages()).toEqual([reference(CLAIM).toString('hex')]);
    await session.disconnect();
  });

  it('sorts the operators itself: the order of the packages in the answer does not matter', async () => {
    const shuffled: Claim = { ...CLAIM, packages: [CLAIM.packages[2], CLAIM.packages[0], CLAIM.packages[1]] };
    const { prepareClaim, signMessage, session } = await start([shuffled]);
    await prepareClaim(shuffled);
    expect(await signMessage(reference(CLAIM))).toBe('signed');
    await session.disconnect();
  });
});

describe('Claim signature rule: near misses are refused, and nothing but the exact message is signed', () => {
  const F = fields(CLAIM);
  const exact = reference(CLAIM);
  const dropOperator: Claim = { ...CLAIM, packages: CLAIM.packages.slice(0, 2) };
  const extraOperator: Claim = { ...CLAIM, packages: [...CLAIM.packages, [operator(4), [0x41]]] };
  const unsorted = Buffer.concat([...F.slice(0, 6), ...F.slice(10, 14), ...F.slice(6, 10), ...F.slice(14)]);

  const NEAR_MISSES: [label: string, message: Buffer][] = [
    // Each field changed in turn.
    ['field 1 (tag) changed in its last byte', withField(CLAIM, 0, lastByteChanged(F[0]))],
    ['field 2 (second tag) changed in its last byte', withField(CLAIM, 1, lastByteChanged(F[1]))],
    ['field 2 (second tag) left out', Buffer.concat([F[0], ...F.slice(2)])],
    ['field 3 (length of the transfer id) changed', withField(CLAIM, 2, uint64(17))],
    ['field 4: another transfer id', reference(OTHER_TRANSFER)],
    ['field 4 (transfer id) left out', Buffer.concat([...F.slice(0, 2), ...F.slice(4)])],
    ['field 5 (length of the count) changed', withField(CLAIM, 4, uint64(4))],
    ['field 6 (operator count) changed', withField(CLAIM, 5, uint64(2))],
    ['field 7 (length of an operator id) changed', withField(CLAIM, 6, uint64(63))],
    ['field 8: another operator', withField(CLAIM, 7, Buffer.from(operator(9), 'ascii'))],
    ['field 8: the operator id in upper case', withField(CLAIM, 7, Buffer.from(operator(0xa).toUpperCase(), 'ascii'))],
    ['field 9 (length of a package) changed', withField(CLAIM, 8, uint64(2))],
    ['field 10: one byte of the first package changed', withField(CLAIM, 9, lastByteChanged(F[9]))],
    ['field 10: one byte of the last package changed', lastByteChanged(exact)],
    ['another amount: the same transfer with the packages of other leaves', reference(OTHER_AMOUNT)],
    // The structure changed.
    ['the operators in another order', unsorted],
    ['one operator package missing', reference(dropOperator)],
    ['one operator package more', reference(extraOperator)],
    // More or less than the message.
    ['an extra field after the message', Buffer.concat([exact, uint64(1), Buffer.from([0])])],
    ['one trailing byte', Buffer.concat([exact, Buffer.from([0])])],
    ['the message twice', Buffer.concat([exact, exact])],
    ['the message without its last byte', exact.subarray(0, exact.length - 1)],
    ['only the start of the message: both tags and the transfer id', Buffer.concat(F.slice(0, 4))],
    ['only the first tag', F[0]],
    ['an empty message', Buffer.alloc(0)],
    // Something else altogether.
    ['the message as hex text', Buffer.from(exact.toString('hex'), 'ascii')],
    ['a text the user never saw', Buffer.from('I agree to pay 1 BTC')],
  ];

  it.each(NEAR_MISSES)('refuses %s', async (_label, message) => {
    expect(message.equals(exact)).toBe(false);
    const { prepareClaim, signMessage, signedMessages, session } = await start();
    await prepareClaim(CLAIM);

    expect(await signMessage(message)).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    // The near miss did not use the claim up either: the exact message is still signed afterwards, once.
    expect(await signMessage(exact)).toBe('signed');
    expect(signedMessages()).toEqual([exact.toString('hex')]);
    await session.disconnect();
  });

  it('refuses a message that only starts with the right bytes, however long the common start is', async () => {
    const { prepareClaim, signMessage, signedMessages, session } = await start();
    await prepareClaim(CLAIM);
    for (let length = 0; length < exact.length; length++) {
      expect(await signMessage(exact.subarray(0, length))).toBe(REFUSED);
    }
    for (const more of [1, 2, 8, 32]) {
      expect(await signMessage(Buffer.concat([exact, Buffer.alloc(more)]))).toBe(REFUSED);
    }
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });

  it('refuses every message before the device has prepared a claim', async () => {
    const { signMessage, signedMessages, session } = await start();
    expect(await signMessage(exact)).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });

  it('opens no claim for an answer that is no claim package', async () => {
    // The signer answers a prepareClaim for a transfer it has no packages for: nothing to build a message from.
    const { prepareClaim, signMessage, signedMessages, session } = await start([]);
    await prepareClaim(CLAIM);
    expect(await signMessage(exact)).toBe(REFUSED);
    expect(await signMessage(reference({ ...CLAIM, packages: [] }))).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });

  it('opens no claim when the device refused the prepareClaim', async () => {
    const { deliver, signMessage, signedMessages, signers, session } = await start();
    // A prepareClaim in the job session is against the policy: it is refused and never reaches the signer.
    await deliver([
      signRequest({ job: 'session', method: 'prepareClaim', request: { args: [{ transferId: CLAIM.transferId }] } }),
    ]);
    expect(signers.sparkSigner.prepareClaim).not.toHaveBeenCalled();
    expect(await signMessage(exact)).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });
});

describe('Claim signature rule: once per claim', () => {
  it('refuses the second use of a message', async () => {
    const { prepareClaim, signMessage, signedMessages, session } = await start();
    await prepareClaim(CLAIM);
    expect(await signMessage(reference(CLAIM))).toBe('signed');
    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(signedMessages()).toEqual([reference(CLAIM).toString('hex')]);
    await session.disconnect();
  });

  it('uses the claim up before the signer runs: a signature that failed is not tried a second time', async () => {
    const { prepareClaim, signMessage, signers, session } = await start();
    await prepareClaim(CLAIM);
    signers.sparkSigner.signMessage.mockRejectedValueOnce(new Error('signer failed'));
    expect(await signMessage(reference(CLAIM))).toBe('refused: invalid-request');
    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(signers.sparkSigner.signMessage).toHaveBeenCalledTimes(1);
    await session.disconnect();
  });

  it('uses the claim up even when the answer with the signature does not reach wallet-api', async () => {
    const { api, prepareClaim, deliver, signers, session } = await start();
    await prepareClaim(CLAIM);
    const sign = signRequest({
      method: 'signMessage',
      request: { args: [{ $bytes: reference(CLAIM).toString('hex') }] },
    });
    api.sparkAnswerSignRequest.mockRejectedValueOnce(apiError('InternalServerError', 500));
    await deliver([sign]);
    // The round failed and is repeated after the back-off; wallet-api hands the same request out again.
    await jest.advanceTimersByTimeAsync(120_000);
    await deliver([sign]);
    expect(signers.sparkSigner.signMessage).toHaveBeenCalledTimes(1);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(sign.id, { code: 'policy' }, 'tok');
    await session.disconnect();
  });

  it('signs once per prepared claim: two claims give two signatures, each of its own message', async () => {
    const { prepareClaim, signMessage, signedMessages, session } = await start([CLAIM, OTHER_TRANSFER]);
    await prepareClaim(CLAIM);
    await prepareClaim(OTHER_TRANSFER);
    expect(await signMessage(reference(OTHER_TRANSFER))).toBe('signed');
    expect(await signMessage(reference(CLAIM))).toBe('signed');
    expect(await signMessage(reference(OTHER_TRANSFER))).toBe(REFUSED);
    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(signedMessages()).toEqual([reference(OTHER_TRANSFER).toString('hex'), reference(CLAIM).toString('hex')]);
    await session.disconnect();
  });

  it('refuses a message built for another claim than the ones it prepared', async () => {
    const { prepareClaim, signMessage, signedMessages, session } = await start([CLAIM, OTHER_TRANSFER, OTHER_AMOUNT]);
    await prepareClaim(CLAIM);
    expect(await signMessage(reference(OTHER_TRANSFER))).toBe(REFUSED);
    expect(await signMessage(reference(OTHER_AMOUNT))).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });

  it(`keeps at most ${SPARK_MAX_OPEN_CLAIMS} open claims: the oldest is dropped and never signed`, () => {
    const rule = new SparkClaimRule();
    const claimOf = (index: number): Claim => ({
      ...CLAIM,
      transferId: `01a26576-a3f9-7f03-8dc2-${index.toString(16).padStart(12, '0')}`,
    });
    const answerOf = (claim: Claim) => ({
      operatorPackages: claim.packages.map(([identifier, encryptedPackage]) => ({
        operatorIdentifier: { bytes: Array.from(Buffer.from(identifier, 'hex')) },
        encryptedPackage,
      })),
    });
    for (let index = 0; index <= SPARK_MAX_OPEN_CLAIMS; index++) {
      rule.prepared('claim', null, { transferId: claimOf(index).transferId }, answerOf(claimOf(index)));
    }
    expect(rule.size).toBe(SPARK_MAX_OPEN_CLAIMS);
    expect(rule.allows('claim', null, reference(claimOf(0)))).toBe(false);
    expect(rule.allows('claim', null, reference(claimOf(1)))).toBe(true);
    expect(rule.allows('claim', null, reference(claimOf(SPARK_MAX_OPEN_CLAIMS)))).toBe(true);
    // Preparing the same claim again keeps one open claim of it, not two.
    rule.prepared('claim', null, { transferId: claimOf(1).transferId }, answerOf(claimOf(1)));
    expect(rule.size).toBe(SPARK_MAX_OPEN_CLAIMS);
    // A job that claims nothing opens nothing.
    const other = new SparkClaimRule();
    other.prepared('session', null, { transferId: CLAIM.transferId }, answerOf(CLAIM));
    other.prepared('receive', 'r-1', { transferId: CLAIM.transferId }, answerOf(CLAIM));
    expect(other.size).toBe(0);
  });
});

describe('Claim signature rule: only in the job the claim was prepared in', () => {
  const SEND_1 = ['s-1', '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01'] as const;
  const SEND_2 = ['s-2', '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f02'] as const;

  it('signs the claim inside its own send: prepared and signed in the job of the same send of this device', async () => {
    const { openSend, prepareClaim, signMessage, signedMessages, session } = await start();
    await openSend(...SEND_1);
    await prepareClaim(CLAIM, sendJob('s-1'));
    expect(await signMessage(reference(CLAIM), sendJob('s-1'))).toBe('signed');
    expect(await signMessage(reference(CLAIM), sendJob('s-1'))).toBe(REFUSED);
    expect(signedMessages()).toEqual([reference(CLAIM).toString('hex')]);
    await session.disconnect();
  });

  it('refuses, in a send, the message of a claim prepared in the job claim', async () => {
    const { openSend, prepareClaim, signMessage, signedMessages, session } = await start();
    await openSend(...SEND_1);
    await prepareClaim(CLAIM);
    expect(await signMessage(reference(CLAIM), sendJob('s-1'))).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    // In its own job it is still signed.
    expect(await signMessage(reference(CLAIM))).toBe('signed');
    await session.disconnect();
  });

  it('refuses, in the job claim, the message of a claim prepared inside a send', async () => {
    const { openSend, prepareClaim, signMessage, signedMessages, session } = await start();
    await openSend(...SEND_1);
    await prepareClaim(CLAIM, sendJob('s-1'));
    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });

  it('refuses, in one send of this device, the message of a claim prepared inside another', async () => {
    const { openSend, prepareClaim, signMessage, signedMessages, session } = await start();
    await openSend(...SEND_1);
    await openSend(...SEND_2);
    await prepareClaim(CLAIM, sendJob('s-1'));
    expect(await signMessage(reference(CLAIM), sendJob('s-2'))).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    expect(await signMessage(reference(CLAIM), sendJob('s-1'))).toBe('signed');
    await session.disconnect();
  });

  it('refuses the message in a send this device did not start, and prepares no claim for one', async () => {
    const { prepareClaim, signMessage, signedMessages, signers, session } = await start();
    await prepareClaim(CLAIM);
    expect(await signMessage(reference(CLAIM), sendJob('s-of-another-device'))).toBe(REFUSED);
    await prepareClaim(OTHER_TRANSFER, sendJob('s-of-another-device'));
    expect(signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(1);
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });

  it.each([
    ['session', { job: 'session', jobRef: null }, REFUSED],
    ['a receive', { job: 'receive', jobRef: 'r-1' }, REFUSED],
    ['a job this client does not know', { job: 'sweep', jobRef: null }, REFUSED],
    ['claim with a reference, which that job never has', { job: 'claim', jobRef: 'c-1' }, 'refused: invalid-request'],
  ])('refuses the exact message in the job %s', async (_label, job, refusal) => {
    const { prepareClaim, signMessage, signedMessages, session } = await start();
    await prepareClaim(CLAIM);
    expect(await signMessage(reference(CLAIM), job)).toBe(refusal);
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });
});

describe('Claim signature rule: the policy checks the job on its own, before it asks for an open claim', () => {
  // Even if the open claims said yes to everything, the policy would sign a message only in a claim job that is
  // bound to this device. (`decideSignRequest` is what the session asks for every sign request.)
  const yesToAll = { allows: () => true };
  const context = {
    receives: new Map([['r-1', { method: 'bolt11' as const }]]),
    sends: new Set(['s-1']),
    // The user confirmed these sends: only then are the signing requests of their jobs answered.
    confirmedSend: () => true,
    claims: yesToAll,
  };
  const decide = (job: string, jobRef: string | null) =>
    decideSignRequest({ job, jobRef, signer: 'spark', method: 'signMessage', args: [reference(CLAIM)] }, context);

  it('allows the jobs claim and a send of this device', () => {
    expect(decide('claim', null)).toEqual({ allow: true });
    expect(decide('send', 's-1')).toEqual({ allow: true });
  });

  it.each([
    ['session', null, 'wrong-job'],
    ['receive', 'r-1', 'wrong-job'],
    ['send', 's-of-another-device', 'unbound-job'],
    ['send', null, 'invalid-job-ref'],
    ['claim', 'c-1', 'invalid-job-ref'],
    ['sweep', null, 'unknown-job'],
  ])('refuses the job %s with reference %s (%s)', (job, jobRef, reason) => {
    expect(decide(job, jobRef)).toMatchObject({ allow: false, reason });
  });

  it('signs nothing without open claims, and nothing but one message per call', () => {
    const { claims: _none, ...without } = context;
    const request = { job: 'claim', jobRef: null, signer: 'spark', method: 'signMessage' };
    expect(decideSignRequest({ ...request, args: [reference(CLAIM)] }, without)).toMatchObject({
      allow: false,
      reason: 'unknown-claim',
    });
    expect(decideSignRequest({ ...request, args: [reference(CLAIM), reference(CLAIM)] }, context)).toMatchObject({
      allow: false,
      reason: 'invalid-args',
    });
    expect(decideSignRequest({ ...request, args: ['00'] }, context)).toMatchObject({
      allow: false,
      reason: 'not-bytes',
    });
  });
});

describe('Claim signature rule: another network, another session', () => {
  it('signs a claim only in the session that prepared it: a session of the other network refuses its message', async () => {
    const mainnet = await start();
    const regtest = await start([CLAIM], { network: 'regtest', env: 'loc' });
    expect(mainnet.session.network).toBe('mainnet');
    expect(regtest.session.network).toBe('regtest');

    await mainnet.prepareClaim(CLAIM);
    expect(await regtest.signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(regtest.signedMessages()).toEqual([]);
    expect(await mainnet.signMessage(reference(CLAIM))).toBe('signed');
    await mainnet.session.disconnect();
    await regtest.session.disconnect();
  });

  it('keeps the open claims of two sessions of one network apart as well', async () => {
    const first = await start();
    const second = await start();
    await first.prepareClaim(CLAIM);
    expect(await second.signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(second.signedMessages()).toEqual([]);
    await first.session.disconnect();
    await second.session.disconnect();
  });
});

/** The answer the signer gives for `claim`, as the SDK's `ExternalPreparedClaim`. */
function answerOf(claim: Claim) {
  return {
    operatorPackages: claim.packages.map(([identifier, encryptedPackage]) => ({
      operatorIdentifier: { bytes: Array.from(Buffer.from(identifier, 'hex')) },
      encryptedPackage,
    })),
  };
}

/** The same transfer as `CLAIM`, prepared once more: the signer splits and encrypts anew, so the packages differ. */
function again(n: number): Claim {
  return { ...CLAIM, packages: CLAIM.packages.map(([id, bytes]): OperatorPackage => [id, [...bytes, n]]) };
}

describe('Claim signature rule: one open message per transfer', () => {
  it('replaces the open message when the same transfer is prepared again: the older one is no longer signed', async () => {
    const { signers, prepareClaim, signMessage, signedMessages, session } = await start();
    await prepareClaim(CLAIM);
    signers.sparkSigner.prepareClaim.mockResolvedValueOnce(answerOf(again(1)));
    await prepareClaim(CLAIM);

    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(await signMessage(reference(again(1)))).toBe('signed');
    expect(signedMessages()).toEqual([reference(again(1)).toString('hex')]);
    await session.disconnect();
  });

  it('signs one message for a transfer, however many were prepared for it', async () => {
    const { signers, prepareClaim, signMessage, signedMessages, session } = await start();
    const prepared = [1, 2, 3, 4, 5].map(again);
    for (const claim of prepared) {
      signers.sparkSigner.prepareClaim.mockResolvedValueOnce(answerOf(claim));
      await prepareClaim(CLAIM);
    }

    const decisions = [];
    for (const claim of prepared) decisions.push(await signMessage(reference(claim)));

    // Only the message of the newest answer is open; with it signed, nothing of this transfer is.
    expect(decisions).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, 'signed']);
    expect(signedMessages()).toEqual([reference(again(5)).toString('hex')]);
    await session.disconnect();
  });

  it('replaces it across jobs as well: prepared in a send after the job claim, the claim job signs nothing', async () => {
    const { signers, openSend, prepareClaim, signMessage, signedMessages, session } = await start();
    await openSend('s-1', '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01');
    await prepareClaim(CLAIM);
    signers.sparkSigner.prepareClaim.mockResolvedValueOnce(answerOf(again(1)));
    await prepareClaim(CLAIM, sendJob('s-1'));

    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(await signMessage(reference(again(1)))).toBe(REFUSED);
    expect(await signMessage(reference(again(1)), sendJob('s-1'))).toBe('signed');
    expect(signedMessages()).toHaveLength(1);
    await session.disconnect();
  });

  it('closes the open message when the transfer is prepared again and the answer is no claim package', async () => {
    const { signers, prepareClaim, signMessage, signedMessages, session } = await start();
    await prepareClaim(CLAIM);
    signers.sparkSigner.prepareClaim.mockResolvedValueOnce({ operatorPackages: [] });
    await prepareClaim(CLAIM);

    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(signedMessages()).toEqual([]);
    await session.disconnect();
  });

  /** A `prepareClaim` for the transfer of `CLAIM` that the device does not answer with a claim package. */
  const later: [string, Partial<WalletSparkSignRequest>, string, boolean][] = [
    [
      'names another threshold than the pinned one',
      { request: { args: [claimRequest(CLAIM.transferId, { threshold: 1 })] } },
      'policy',
      false,
    ],
    [
      'comes in the job session',
      { job: 'session', request: { args: [claimRequest(CLAIM.transferId)] } },
      'policy',
      false,
    ],
    [
      'comes in a send of another device',
      { job: 'send', jobRef: 's-other', request: { args: [claimRequest(CLAIM.transferId)] } },
      'policy',
      false,
    ],
    [
      'has no leaves',
      { request: { args: [claimRequest(CLAIM.transferId, { leaves: [] })] } },
      'invalid-request',
      false,
    ],
    [
      'has no time left to be signed',
      { request: { args: [claimRequest(CLAIM.transferId)] }, expiresAt: new Date(NOW + 1_000).toISOString() },
      'invalid-request',
      false,
    ],
    ['fails in the signer', { request: { args: [claimRequest(CLAIM.transferId)] } }, 'invalid-request', true],
  ];

  it.each(later)(
    'closes the open message when a later prepareClaim of the transfer %s',
    async (_label, change, code, signerFails) => {
      const { api, signers, prepareClaim, deliver, signMessage, signedMessages, session } = await start([
        CLAIM,
        OTHER_TRANSFER,
      ]);
      await prepareClaim(CLAIM);
      await prepareClaim(OTHER_TRANSFER);
      if (signerFails) signers.sparkSigner.prepareClaim.mockRejectedValueOnce(new Error('the signer failed'));
      const request = signRequest({ method: 'prepareClaim', ...change });
      await deliver([request]);
      expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code }, 'tok');

      // The older message of that transfer is closed with the request; the claim of another transfer stays open.
      expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
      expect(await signMessage(reference(OTHER_TRANSFER))).toBe('signed');
      expect(signedMessages()).toEqual([reference(OTHER_TRANSFER).toString('hex')]);
      await session.disconnect();
    },
  );

  it('keeps the open message while a prepareClaim of the transfer is held back and not decided yet', async () => {
    const { api, session, prepareClaim, deliver, signMessage, signedMessages } = await start();
    await prepareClaim(CLAIM);
    // This device is creating a send: a request of a send it does not know yet is held back, not refused.
    api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    void session
      .send(
        { destination: RECEIVER.address, amountSats: 1000, clientRequestId: '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f09' },
        () => true,
      )
      .catch(() => undefined);
    await flush();
    const held = signRequest({
      job: 'send',
      jobRef: 's-new',
      method: 'prepareClaim',
      request: { args: [claimRequest(CLAIM.transferId)] },
    });
    await deliver([held]);
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).not.toContain(held.id);
    await jest.advanceTimersByTimeAsync(SPARK_DEFER_MS);

    expect(await signMessage(reference(CLAIM))).toBe('signed');
    expect(signedMessages()).toEqual([reference(CLAIM).toString('hex')]);
    await session.disconnect();
  });

  it('opens a new message when the SDK tries a claim again after its signature (a retry prepares anew)', async () => {
    // SDK 0.28.3 retries a failed claim up to five times, and every attempt calls prepareClaim and signMessage.
    const { signers, prepareClaim, signMessage, signedMessages, session } = await start();
    await prepareClaim(CLAIM);
    expect(await signMessage(reference(CLAIM))).toBe('signed');
    // The claim failed at the operators; the SDK prepares the same transfer again.
    signers.sparkSigner.prepareClaim.mockResolvedValueOnce(answerOf(again(1)));
    await prepareClaim(CLAIM);

    expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
    expect(await signMessage(reference(again(1)))).toBe('signed');
    expect(await signMessage(reference(again(1)))).toBe(REFUSED);
    expect(signedMessages()).toHaveLength(2);
    await session.disconnect();
  });

  it('keeps as many open claims as the proxy signer of the sync service: 16', () => {
    expect(SPARK_MAX_OPEN_CLAIMS).toBe(16);
  });

  it(`drops the transfer prepared longest ago beyond ${SPARK_MAX_OPEN_CLAIMS}: preparing one again makes it the newest`, () => {
    const rule = new SparkClaimRule();
    const transfer = (index: number): Claim => ({
      ...CLAIM,
      transferId: `01a26576-a3f9-7f03-8dc2-${index.toString(16).padStart(12, '0')}`,
    });
    const prepare = (claim: Claim) => rule.prepared('claim', null, { transferId: claim.transferId }, answerOf(claim));
    for (let index = 0; index < SPARK_MAX_OPEN_CLAIMS; index++) prepare(transfer(index));
    // Transfer 0 is prepared again, with a new answer: it is the newest now, transfer 1 the oldest.
    const renewed: Claim = { ...transfer(0), packages: again(1).packages };
    prepare(renewed);
    expect(rule.size).toBe(SPARK_MAX_OPEN_CLAIMS);
    prepare(transfer(SPARK_MAX_OPEN_CLAIMS));

    expect(rule.size).toBe(SPARK_MAX_OPEN_CLAIMS);
    expect(rule.allows('claim', null, reference(renewed))).toBe(true);
    expect(rule.allows('claim', null, reference(transfer(0)))).toBe(false);
    expect(rule.allows('claim', null, reference(transfer(1)))).toBe(false);
    expect(rule.allows('claim', null, reference(transfer(2)))).toBe(true);
  });

  it('uses up only the claim of the job that signs, and takes a claim back by its transfer', () => {
    const rule = new SparkClaimRule();
    rule.prepared('claim', null, { transferId: CLAIM.transferId }, answerOf(CLAIM));
    // Another job cannot use it up.
    rule.use('send', 's-1', reference(CLAIM));
    expect(rule.allows('claim', null, reference(CLAIM))).toBe(true);
    rule.use('claim', null, reference(CLAIM));
    expect(rule.size).toBe(0);

    rule.prepared('claim', null, { transferId: CLAIM.transferId }, answerOf(CLAIM));
    rule.withdraw({ transferId: OTHER_TRANSFER.transferId });
    rule.withdraw(null);
    expect(rule.size).toBe(1);
    rule.withdraw({ transferId: CLAIM.transferId });
    expect(rule.size).toBe(0);
    // A request without a transfer id opens nothing and closes nothing.
    rule.prepared('claim', null, {}, answerOf(CLAIM));
    expect(rule.size).toBe(0);
  });
});

describe('Claim signature rule: a prepareClaim is answered only for the pinned operators', () => {
  const recipient = (index: number) => OPERATOR_RECIPIENTS[index];
  const otherKey = Array.from(Buffer.from(fixture.vectors[2].spark.identityPublicKey, 'hex'));

  const DEVIATIONS: [label: string, change: Record<string, unknown>, refusal: string][] = [
    [
      'another public key for one operator',
      { operatorRecipients: [recipient(0), { ...recipient(1), publicKey: otherKey }, recipient(2)] },
      REFUSED,
    ],
    [
      'the same key for every operator',
      { operatorRecipients: OPERATOR_RECIPIENTS.map((item) => ({ ...item, publicKey: otherKey })) },
      REFUSED,
    ],
    [
      'another identifier for one operator',
      {
        operatorRecipients: [
          recipient(0),
          recipient(1),
          { ...recipient(2), identifier: { bytes: new Array(32).fill(9) } },
        ],
      },
      REFUSED,
    ],
    [
      'another id for one operator',
      { operatorRecipients: [{ ...recipient(0), id: 7 }, recipient(1), recipient(2)] },
      REFUSED,
    ],
    ['one operator missing', { operatorRecipients: [recipient(0), recipient(1)] }, REFUSED],
    [
      'one operator twice instead of the third',
      { operatorRecipients: [recipient(0), recipient(1), recipient(1)] },
      REFUSED,
    ],
    [
      'one operator more',
      {
        operatorRecipients: [
          ...OPERATOR_RECIPIENTS,
          { id: 3, identifier: { bytes: [...new Array(31).fill(0), 4] }, publicKey: otherKey },
        ],
      },
      REFUSED,
    ],
    ['no operator at all', { operatorRecipients: [] }, REFUSED],
    ['a threshold of 1', { threshold: 1 }, REFUSED],
    ['a threshold of 3', { threshold: 3 }, REFUSED],
    ['no recipient list', { operatorRecipients: undefined }, 'refused: invalid-request'],
    [
      'a recipient without a key',
      { operatorRecipients: [recipient(0), recipient(1), { ...recipient(2), publicKey: 'ff' }] },
      'refused: invalid-request',
    ],
    ['no leaf', { leaves: [] }, 'refused: invalid-request'],
    [
      'a leaf without its key ciphertext',
      { leaves: [{ nodeId: { id: 'l' }, senderSignature: [1] }] },
      'refused: invalid-request',
    ],
    ['no sender identity', { senderIdentityPublicKey: undefined }, 'refused: invalid-request'],
    ['a transfer id in upper case', { transferId: CLAIM.transferId.toUpperCase() }, 'refused: invalid-request'],
    ['a transfer id that is no UUID', { transferId: 'transfer-1' }, 'refused: invalid-request'],
  ];

  it.each(DEVIATIONS)(
    'refuses a prepareClaim with %s: the signer is not asked and no message is open',
    async (_label, change, refusal) => {
      const { api, signers, deliver, signMessage, signedMessages, session } = await start();
      const request = signRequest({
        method: 'prepareClaim',
        request: { args: [claimRequest(CLAIM.transferId, change)] },
      });

      await deliver([request]);

      const refused = api.sparkRefuseSignRequest.mock.calls.find(([id]) => id === request.id);
      expect(`refused: ${(refused?.[1] as { code: string } | undefined)?.code}`).toBe(refusal);
      expect(signers.sparkSigner.prepareClaim).not.toHaveBeenCalled();
      expect(await signMessage(reference(CLAIM))).toBe(REFUSED);
      expect(signedMessages()).toEqual([]);
      await session.disconnect();
    },
  );

  it('answers a prepareClaim that names exactly the pinned operators, in any order', async () => {
    const { api, signers, deliver, signMessage, session } = await start();
    const request = signRequest({
      method: 'prepareClaim',
      request: {
        args: [claimRequest(CLAIM.transferId, { operatorRecipients: [recipient(2), recipient(0), recipient(1)] })],
      },
    });

    await deliver([request]);

    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(1);
    expect(await signMessage(reference(CLAIM))).toBe('signed');
    await session.disconnect();
  });
});

describe('Claim signature rule: open claims end with the signer, the key ring and the session', () => {
  const OTHER_MNEMONIC = fixture.vectors[1].mnemonic;
  const otherKeys = () => KeyRing.fromMnemonic(OTHER_MNEMONIC, { bitcoinNetwork: 'mainnet' });

  /**
   * A session whose page can be hidden and shown and whose long poll the test feeds; the SDK hands out the signers
   * of the key ring it is asked for.
   */
  async function lifecycle() {
    const api = fakeWalletApi();
    const byMnemonic = new Map([
      [KAT_MNEMONIC, fakeSigners()],
      [OTHER_MNEMONIC, fakeSigners(OTHER_IDENTITY)],
    ]);
    for (const signers of byMnemonic.values()) signers.sparkSigner.prepareClaim.mockResolvedValue(answerOf(CLAIM));
    const module = fakeModule();
    module.defaultExternalSigners.mockImplementation((mnemonic: string) => byMnemonic.get(mnemonic));
    const waiting: { resolve: (value: unknown) => void; reject: (error: unknown) => void }[] = [];
    api.sparkSignRequests.mockImplementation(
      () => new Promise((resolve, reject) => waiting.push({ resolve: resolve as (value: unknown) => void, reject })),
    );
    let visible = true;
    let changed: () => void = () => undefined;
    const session = new SparkDeviceSession({
      enabled: true,
      api,
      loader: fakeLoader(module),
      environment: {
        visible: () => visible,
        online: () => true,
        subscribe: (listener: () => void) => {
          changed = listener;
          return () => undefined;
        },
      },
      token: 'tok',
      accountId: FAKE_ACCOUNT_ID,
      random: () => 0.5,
    });
    const deliver = async (requests: WalletSparkSignRequest[]) => {
      await flush();
      // The newest long poll is the one of the loop that runs; older ones belong to loops that have ended.
      const poll = waiting.pop() as { resolve: (value: unknown) => void };
      waiting.length = 0;
      poll.resolve({ requests });
      await flush();
    };
    const prepare = () =>
      deliver([signRequest({ method: 'prepareClaim', request: { args: [claimRequest(CLAIM.transferId)] } })]);
    /** Asks for the signature of the claim message; answers whether the device signed. */
    const sign = async () => {
      const request = signRequest({
        method: 'signMessage',
        request: { args: [{ $bytes: reference(CLAIM).toString('hex') }] },
      });
      await deliver([request]);
      if (api.sparkRefuseSignRequest.mock.calls.some(([id]) => id === request.id)) return REFUSED;
      return api.sparkAnswerSignRequest.mock.calls.some(([id]) => id === request.id) ? 'signed' : 'not answered';
    };
    const signedBy = (mnemonic: string) =>
      (byMnemonic.get(mnemonic) as ReturnType<typeof fakeSigners>).sparkSigner.signMessage.mock.calls.length;
    return {
      api,
      session,
      deliver,
      prepare,
      sign,
      signedBy,
      prepareClaimOf: (mnemonic: string) =>
        (byMnemonic.get(mnemonic) as ReturnType<typeof fakeSigners>).sparkSigner.prepareClaim,
      failRound: async (error: unknown) => {
        await flush();
        (waiting.pop() as { reject: (error: unknown) => void }).reject(error);
        await flush();
      },
      setVisible: async (value: boolean) => {
        visible = value;
        changed();
        await flush();
      },
    };
  }

  it('signs within one session, as the control of the tests below', async () => {
    const { session, prepare, sign, signedBy } = await lifecycle();
    await session.connect(katKeys());
    await flush();
    await prepare();
    expect(await sign()).toBe('signed');
    expect(signedBy(KAT_MNEMONIC)).toBe(1);
    await session.disconnect();
  });

  it('forgets an open claim at a reconnect with the same key ring', async () => {
    const { session, prepare, sign, signedBy } = await lifecycle();
    await session.connect(katKeys());
    await flush();
    await prepare();

    await session.disconnect();
    await session.connect(katKeys());
    await flush();

    expect(await sign()).toBe(REFUSED);
    expect(signedBy(KAT_MNEMONIC)).toBe(0);
    await session.disconnect();
  });

  it('opens no claim for a prepareClaim that was in flight when the signer was closed', async () => {
    // The claim is opened only after the check that the signer is still the session's: an answer that arrives after
    // a disconnect must not land in the rule of the session that was started meanwhile.
    const { session, deliver, sign, signedBy, api, prepareClaimOf } = await lifecycle();
    await session.connect(katKeys());
    await flush();
    let answer!: (value: unknown) => void;
    const inFlight = prepareClaimOf(KAT_MNEMONIC);
    inFlight.mockClear();
    inFlight.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const request = signRequest({ method: 'prepareClaim', request: { args: [claimRequest(CLAIM.transferId)] } });
    await deliver([request]);
    expect(inFlight).toHaveBeenCalledTimes(1);

    await session.disconnect();
    await session.connect(katKeys());
    await flush();
    answer(answerOf(CLAIM));
    await flush();

    // Not answered, and not open in the new session.
    expect(api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).not.toContain(request.id);
    expect(await sign()).toBe(REFUSED);
    expect(signedBy(KAT_MNEMONIC)).toBe(0);
    await session.disconnect();
  });

  it('never signs with a second key ring what was prepared with the first', async () => {
    const { session, prepare, sign, signedBy } = await lifecycle();
    await session.connect(katKeys());
    await flush();
    await prepare();

    // Another wallet is connected on the same session object, without a disconnect in between.
    await session.connect(otherKeys());
    await flush();
    expect(session.sessionState.status).toBe('running');

    expect(await sign()).toBe(REFUSED);
    expect(signedBy(OTHER_MNEMONIC)).toBe(0);
    expect(signedBy(KAT_MNEMONIC)).toBe(0);
    await session.disconnect();
  });

  it('forgets an open claim over a pause: the signer is closed and opened again', async () => {
    const { session, deliver, prepare, sign, signedBy, setVisible } = await lifecycle();
    await session.connect(katKeys());
    await flush();
    await prepare();

    await setVisible(false);
    // The round that was waiting ends; the loop pauses and frees its signer.
    await deliver([]);
    expect(session.sessionState.status).toBe('paused');
    await setVisible(true);
    expect(session.sessionState.status).toBe('running');

    expect(await sign()).toBe(REFUSED);
    expect(signedBy(KAT_MNEMONIC)).toBe(0);
    await session.disconnect();
  });

  it('forgets an open claim when a round failed and the session is announced again', async () => {
    const { api, session, prepare, sign, signedBy, failRound } = await lifecycle();
    await session.connect(katKeys());
    await flush();
    await prepare();
    expect(api.sparkStartSession).toHaveBeenCalledTimes(1);

    await failRound(apiError('InternalServerError', 500));
    expect(session.sessionState.status).toBe('retrying');
    await jest.advanceTimersByTimeAsync(120_000);
    await flush();
    expect(session.sessionState.status).toBe('running');
    expect(api.sparkStartSession).toHaveBeenCalledTimes(2);

    expect(await sign()).toBe(REFUSED);
    expect(signedBy(KAT_MNEMONIC)).toBe(0);
    await session.disconnect();
  });
});
