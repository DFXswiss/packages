import { BREEZ_SIGNER_METHODS, SPARK_SIGNER_METHODS } from '../../spark/device/spark-device-signer';
import {
  BREEZ_PATH_ALLOW_LIST,
  decideSignRequest,
  DecodedSignRequest,
  SparkSignContext,
  SPARK_SIGN_JOBS,
} from '../../spark/device/spark-sign-policy';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../../util/bytes';
import {
  KAT_IDENTITY,
  OTHER_IDENTITY,
  OPERATOR_RECIPIENTS,
  claimRequest,
  operatorLoginChallenge,
} from './fake-signers';
import { SparkSighashRule } from '../../spark/device/spark-sighash-rule';
import { SPARK_IDENTITY_PROOF_TITLE } from '../../spark/lightning-address';
import { LOGIN_TEMPLATES } from '../../signing/login-messages';
import vectors from '../fixtures/lightning-address-v1.json';
import { OTHER_IDENTITY } from './fake-signers';

const SSP = Array.from(hexToBytes(SPARK_SSP_IDENTITY_PUBLIC_KEY));
const OTHER = Array.from(hexToBytes(OTHER_IDENTITY));
const BYTES = new Uint8Array([1, 2, 3]);
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
/** A login challenge of an operator for the identity of the context, of now. */
const CHALLENGE = Uint8Array.from(operatorLoginChallenge({ timestamp: NOW / 1000 }));

/** The hash `01` of the leaf `leaf`, verifying key `02`: what the FROST jobs below ask to sign. */
const EXPECTED = { leafId: 'leaf', sighash: '01', verifyingKey: '02' };
const SIGHASHES = new SparkSighashRule();
SIGHASHES.expect('claim', null, [{ ...EXPECTED, adaptor: false }]);
SIGHASHES.expect('send', 's-1', [{ ...EXPECTED, adaptor: true }]);

/** 2026-12-01T12:00:00Z. */
const NOW_S = 1796126400;
const OWN = vectors.vectors[0];
const ROW = '0193002d-0000-7000-8000-0000000000a1';

const context: SparkSignContext = {
  receives: new Map([
    ['r-bolt11', { method: 'bolt11' }],
    ['r-spark', { method: 'sparkAddress' }],
  ]),
  sends: new Set(['s-1']),
  // The user confirmed these sends: only then are the signing requests of their jobs answered.
  confirmedSend: () => true,
  identityPublicKey: KAT_IDENTITY,
  now: NOW,
  // The device computed that hash for a claim it answered in the job `claim`, and for the cpfp refund of a leaf swap
  // it answered in its send `s-1` (`spark-sighash-rule.test.ts` has the rule itself).
  sighashes: SIGHASHES,
  lightningAddress: { id: ROW, domain: OWN.domain, name: OWN.name },
};

/** The jobs as the sync service names them, each bound to a request or row of this device where it needs one. */
const JOBS = {
  session: { job: 'session', jobRef: null },
  claim: { job: 'claim', jobRef: null },
  'receive bolt11': { job: 'receive', jobRef: 'r-bolt11' },
  'receive sparkAddress': { job: 'receive', jobRef: 'r-spark' },
  send: { job: 'send', jobRef: 's-1' },
  address: { job: 'address', jobRef: ROW },
} as const;
type JobName = keyof typeof JOBS;
const ALL_JOBS = Object.keys(JOBS) as JobName[];
/** The jobs that sign within their bound work; the job `address` signs nothing but its register message. */
const SIGNING_JOBS = ALL_JOBS.filter((job) => job !== 'address');

/** The only key a FROST job of this stage signs with: the signing key of a leaf. */
const LEAF_KEY = { derivation: { type: 'signingLeaf', leafId: { id: 'leaf' } } };

/** Well-formed arguments of every Spark signer method. */
const ARGS: Record<string, unknown[]> = {
  getIdentityPublicKey: [],
  getPublicKeyForLeaf: [{ id: 'leaf' }],
  getStaticDepositPublicKey: [0],
  signAuthenticationChallenge: [CHALLENGE],
  signMessage: [BYTES],
  signLeafRefundSpend: [{ id: 'leaf' }, BYTES],
  signFrost: [[{ ...LEAF_KEY, sighash: [1], verifyingKey: [2], adaptorV2: false }]],
  prepareTransfer: [
    { transferId: 't', receiverPublicKey: SSP, leaves: [], operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 },
  ],
  prepareClaim: [claimRequest('01a26576-a3f9-7f03-8dc2-a1264c16aaad')],
  prepareLightningReceive: [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 }],
  prepareStaticDeposit: [{ index: 0 }],
  startStaticDepositRefund: [{ index: 0 }],
  signStaticDepositRefund: [{ index: 0 }],
  startWatchtowerExitRecovery: [{ leafId: { id: 'leaf' } }],
  signWatchtowerExitRecovery: [{ leafId: { id: 'leaf' } }],
  signSparkInvoice: [{ kind: 'sats', invoiceHash: [1] }],
  prepareTokenTransaction: [{ kind: 'transfer', digest: [] }],
  prepareStaticDepositClaim: [{ index: 0 }],
};

/** Jobs in which each method is signed (spike 6.2); every other job refuses with `policy`. */
const ALLOWED_IN: Record<string, JobName[]> = {
  getIdentityPublicKey: ALL_JOBS,
  getPublicKeyForLeaf: ALL_JOBS,
  getStaticDepositPublicKey: [],
  signAuthenticationChallenge: ['session'],
  signMessage: [], // only a claim signing payload of this device, which this context has none of
  signLeafRefundSpend: [], // a full signature of a leaf key over given bytes: never
  signFrost: ['claim', 'send'], // only a hash the device computed itself in the job
  prepareTransfer: ['send'], // a leaf swap with the pinned SSP, inside a send the user confirmed
  prepareClaim: ['claim', 'send'], // a send of this device claims what its leaf swap brings back
  prepareLightningReceive: ['receive bolt11'],
  prepareStaticDeposit: [],
  startStaticDepositRefund: [],
  signStaticDepositRefund: [],
  startWatchtowerExitRecovery: [],
  signWatchtowerExitRecovery: [],
  signSparkInvoice: [], // an identity-key signature over 32 given bytes: never, not even for a receive of this device
  prepareTokenTransaction: [],
  prepareStaticDepositClaim: [],
};

function request(job: JobName, method: string, args: unknown = ARGS[method], signer = 'spark'): DecodedSignRequest {
  return { ...JOBS[job], signer, method, args };
}

describe('Spark sign policy: every Spark signer method in every job', () => {
  it('has a rule and arguments for every method of the SDK signer', () => {
    expect(Object.keys(ALLOWED_IN).sort()).toEqual([...SPARK_SIGNER_METHODS].sort());
    expect(Object.keys(ARGS).sort()).toEqual([...SPARK_SIGNER_METHODS].sort());
    expect([...SPARK_SIGN_JOBS]).toEqual(['session', 'claim', 'receive', 'send', 'address']);
  });

  const table = SPARK_SIGNER_METHODS.flatMap((method) =>
    ALL_JOBS.map((job) => [method, job, ALLOWED_IN[method].includes(job)] as const),
  );

  it.each(table)('%s in job %s: allowed %s', (method, job, allowed) => {
    const decision = decideSignRequest(request(job, method), context);
    expect(decision.allow).toBe(allowed);
    if (!decision.allow) expect(decision.code).toBe('policy');
  });
});

describe('Spark sign policy: details', () => {
  it('refuses a transfer to anyone but the pinned SSP, and any transfer outside a send', () => {
    const args = [{ ...(ARGS.prepareTransfer[0] as object), receiverPublicKey: OTHER }];
    expect(decideSignRequest(request('send', 'prepareTransfer', args), context)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'receiver-not-ssp',
    });
    // No other job moves leaves away: not the session, not a claim, not a receive, also to the pinned SSP.
    for (const job of ALL_JOBS.filter((name) => name !== 'send')) {
      for (const transfer of [ARGS.prepareTransfer, args]) {
        expect(decideSignRequest(request(job, 'prepareTransfer', transfer), context)).toEqual({
          allow: false,
          code: 'policy',
          reason: 'wrong-job',
        });
      }
    }
  });

  it('answers a send the user has not confirmed only its public keys and a renewal, and a renewal only in a send of this device', () => {
    const unconfirmed = { ...context, confirmedSend: () => false };
    const renewal = (change: Partial<DecodedSignRequest> = {}) => ({
      ...request('send', 'signFrost'),
      renewal: true,
      ...change,
    });
    // The renewal is not held to the confirmation; the hashes are the renewal rule's to judge (the session's).
    const renewing = { ...unconfirmed, sighashes: { allows: () => true } };
    expect(decideSignRequest(renewal(), renewing)).toEqual({ allow: true });
    const refused = { allow: false, code: 'policy', reason: 'unconfirmed-send' };
    // Without the flag, or with it on any other method, the send waits for the user's yes.
    const others: Partial<DecodedSignRequest>[] = [
      { renewal: false },
      { renewal: undefined },
      { method: 'prepareTransfer', args: ARGS.prepareTransfer },
      { method: 'prepareClaim', args: ARGS.prepareClaim },
    ];
    for (const change of others) {
      expect(decideSignRequest(renewal(change), renewing)).toEqual(refused);
      // The same request in a confirmed send is decided by its own rule.
      expect(decideSignRequest(renewal(change), { ...renewing, confirmedSend: () => true })).not.toEqual(refused);
    }
    // A send this device does not know gets nothing, a renewal neither.
    expect(decideSignRequest(renewal({ jobRef: 's-made-up' }), renewing)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'unbound-job',
    });
  });

  it('compares the SSP identity in any case and takes another pinned key from the context', () => {
    const upper = { ...context, sspIdentityPublicKey: SPARK_SSP_IDENTITY_PUBLIC_KEY.toUpperCase() };
    expect(decideSignRequest(request('send', 'prepareTransfer'), upper).allow).toBe(true);
    const other = { ...context, sspIdentityPublicKey: OTHER_IDENTITY };
    expect(decideSignRequest(request('send', 'prepareTransfer'), other).allow).toBe(false);
  });

  // `signSparkInvoice` is a BIP340 signature of the identity key over 32 bytes of the request. The device cannot tell
  // the hash of a sats invoice from the hash of a token transaction or allowance, so it signs none of them.
  it.each([
    ['a sats invoice', { kind: 'sats', invoiceHash: Array.from({ length: 32 }, () => 7) }],
    ['a token invoice', { kind: 'tokens', invoiceHash: Array.from({ length: 32 }, () => 7) }],
    ['a request without kind', { invoiceHash: [1] }],
    ['a request that is no object', 'sats'],
  ])('refuses signSparkInvoice for %s in every job, also for a Spark-address receive of this device', (_label, arg) => {
    for (const job of ALL_JOBS) {
      expect(decideSignRequest(request(job, 'signSparkInvoice', [arg]), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'method-not-allowed',
      });
    }
  });

  it('names the reason of a receive signature for the wrong kind of receive or job', () => {
    expect(decideSignRequest(request('receive sparkAddress', 'prepareLightningReceive'), context)).toMatchObject({
      reason: 'wrong-receive',
    });
    expect(decideSignRequest(request('send', 'prepareLightningReceive'), context)).toMatchObject({
      reason: 'wrong-job',
    });
    expect(decideSignRequest(request('claim', 'signAuthenticationChallenge'), context)).toMatchObject({
      reason: 'wrong-job',
    });
  });

  it.each([
    ['without an adaptor', [{ ...LEAF_KEY, sighash: [1], verifyingKey: [2], adaptorV2: false }]],
    [
      'with a version 1 adaptor',
      [{ ...LEAF_KEY, sighash: [1], verifyingKey: [2], adaptorPublicKey: [2], adaptorV2: false }],
    ],
    ['in an empty list', []],
  ])('signs FROST jobs of SDK 0.28.3 %s for a hash of the job, and never in the job session', (label, jobs) => {
    // An adaptor signature belongs to the cpfp refund of a leaf swap: the hash of the claim gets none.
    const signedIn: JobName[] =
      label === 'with a version 1 adaptor'
        ? ['send']
        : label === 'in an empty list'
          ? ['claim', 'receive bolt11', 'receive sparkAddress', 'send']
          : ['claim', 'send'];
    for (const job of ALL_JOBS) {
      expect(decideSignRequest(request(job, 'signFrost', [jobs]), context).allow).toBe(signedIn.includes(job));
    }
    expect(decideSignRequest(request('session', 'signFrost', [jobs]), context)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'wrong-job',
    });
  });

  // Deny by default: what no flow of this stage needs is refused, in every job.
  it.each([
    ['a version 2 adaptor signature', { ...LEAF_KEY, adaptorPublicKey: [2], adaptorV2: true }, 'adaptor-v2'],
    ['adaptorV2 without an adaptor key', { ...LEAF_KEY, adaptorV2: true }, 'adaptor-v2'],
    [
      'the static-deposit key',
      { derivation: { type: 'staticDeposit', index: 0 }, adaptorV2: false },
      'frost-derivation',
    ],
    ['the identity key', { derivation: { type: 'identity' }, adaptorV2: false }, 'frost-derivation'],
    ['the HTLC preimage key', { derivation: { type: 'htlcPreimage' }, adaptorV2: false }, 'frost-derivation'],
    ['a key this client does not know', { derivation: { type: 'recovery' }, adaptorV2: false }, 'frost-derivation'],
    [
      'another spelling of the leaf key',
      { derivation: { type: 'SigningLeaf', leafId: { id: 'l' } }, adaptorV2: false },
      'frost-derivation',
    ],
    ['a leaf key without a leaf', { derivation: { type: 'signingLeaf' }, adaptorV2: false }, 'frost-derivation'],
    [
      'a leaf key whose leaf is no id',
      { derivation: { type: 'signingLeaf', leafId: 'leaf' }, adaptorV2: false },
      'frost-derivation',
    ],
  ])('refuses a FROST job with %s, also next to a job that would be signed', (_label, job, reason) => {
    const good = { ...LEAF_KEY, sighash: [1], adaptorV2: false };
    // The job `address` signs no FROST job at all: it is refused before its jobs are read.
    for (const name of ALL_JOBS.filter((item) => item !== 'session' && item !== 'address')) {
      for (const jobs of [[job], [good, job], [job, good]]) {
        expect(decideSignRequest(request(name, 'signFrost', [jobs]), context)).toEqual({
          allow: false,
          code: 'policy',
          reason,
        });
      }
    }
    expect(decideSignRequest(request('address', 'signFrost', [[job]]), context)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'wrong-job',
    });
  });

  it.each([
    ['a receive this device did not start', { job: 'receive', jobRef: 'r-unknown' }, 'policy', 'unbound-job'],
    ['a send this device did not confirm', { job: 'send', jobRef: 's-unknown' }, 'policy', 'unbound-job'],
    ['a receive without reference', { job: 'receive', jobRef: null }, 'invalid-request', 'invalid-job-ref'],
    ['a send without reference', { job: 'send', jobRef: null }, 'invalid-request', 'invalid-job-ref'],
    ['a session with a reference', { job: 'session', jobRef: 's-1' }, 'invalid-request', 'invalid-job-ref'],
    ['a claim with a reference', { job: 'claim', jobRef: 'r-bolt11' }, 'invalid-request', 'invalid-job-ref'],
    ['an unknown job', { job: 'deposit', jobRef: null }, 'policy', 'unknown-job'],
    ['the send job written as in the spike text', { job: 'send:s-1', jobRef: null }, 'policy', 'unknown-job'],
  ])('refuses %s, even for public data', (_label, job, code, reason) => {
    for (const method of ['getIdentityPublicKey', 'signFrost']) {
      expect(decideSignRequest({ ...job, signer: 'spark', method, args: ARGS[method] }, context)).toEqual({
        allow: false,
        code,
        reason,
      });
    }
  });

  it.each([
    ['an unknown method', 'stealKeys', [], 'unknown-method', 'unknown-method'],
    ['isRemote (no signer call)', 'isRemote', [], 'unknown-method', 'unknown-method'],
    ['supportsAdaptorV2 (SDK 0.28.3, no signer call)', 'supportsAdaptorV2', [], 'unknown-method', 'unknown-method'],
    ['a prototype name', 'constructor', [], 'unknown-method', 'unknown-method'],
  ])('refuses %s', (_label, method, args, code, reason) => {
    expect(decideSignRequest(request('session', method, args), context)).toEqual({ allow: false, code, reason });
  });

  it.each([
    ['an unknown signer', { ...request('session', 'getIdentityPublicKey'), signer: 'turnkey' }],
    ['arguments that are not a list', request('session', 'getIdentityPublicKey', { 0: 1 })],
    ['getIdentityPublicKey with arguments', request('session', 'getIdentityPublicKey', [1])],
    ['getPublicKeyForLeaf without a leaf', request('session', 'getPublicKeyForLeaf', [])],
    ['getPublicKeyForLeaf with a string', request('session', 'getPublicKeyForLeaf', ['leaf'])],
    ['getPublicKeyForLeaf with a numeric id', request('session', 'getPublicKeyForLeaf', [{ id: 1 }])],
    ['a challenge that is not bytes', request('session', 'signAuthenticationChallenge', [[1, 2]])],
    ['FROST jobs that are not objects', request('claim', 'signFrost', [[1]])],
    ['FROST jobs that are not a list', request('claim', 'signFrost', [{ adaptorV2: false }])],
    ['a FROST job without adaptorV2 (SDK 0.27 form)', request('claim', 'signFrost', [[{ ...LEAF_KEY, sighash: [1] }]])],
    [
      'a FROST job whose adaptorV2 is no boolean',
      request('claim', 'signFrost', [[{ ...LEAF_KEY, adaptorV2: 'false' }]]),
    ],
    [
      'FROST jobs of which one lacks adaptorV2',
      request('send', 'signFrost', [
        [
          { ...LEAF_KEY, adaptorV2: false },
          { ...LEAF_KEY, adaptorPublicKey: [2] },
        ],
      ]),
    ],
    ['a FROST job that names no key', request('claim', 'signFrost', [[{ sighash: [1], adaptorV2: false }]])],
    [
      'a FROST job whose key is a text',
      request('claim', 'signFrost', [[{ derivation: 'signingLeaf', adaptorV2: false }]]),
    ],
    [
      'a FROST job whose key has no type',
      request('claim', 'signFrost', [[{ derivation: { leafId: { id: 'l' } }, adaptorV2: false }]]),
    ],
    ['a transfer without receiver', request('send', 'prepareTransfer', [{ transferId: 't' }])],
    ['a transfer with a non-byte receiver', request('send', 'prepareTransfer', [{ receiverPublicKey: [256] }])],
    ['a claim given bytes', request('claim', 'prepareClaim', [BYTES])],
    ['a claim given a list', request('claim', 'prepareClaim', [[]])],
    ['a Lightning receive given null', request('receive bolt11', 'prepareLightningReceive', [null])],
  ])('refuses %s as invalid-request', (_label, decoded) => {
    expect(decideSignRequest(decoded, context)).toMatchObject({ allow: false, code: 'invalid-request' });
  });
});

describe('Spark sign policy: no sign request yields an identity proof', () => {
  const TITLE = utf8ToBytes('DFX wallet: prove Spark identity');
  const PROOF = utf8ToBytes(
    `DFX wallet: prove Spark identity\npurpose: session\naccount: other-account\nidentity: ${OTHER_IDENTITY}\nchallenge: ${'ab'.repeat(32)}`,
  );
  const EMBEDDED = Uint8Array.from([0, 255, ...TITLE, 10, 1]);

  /** The five methods that sign given bytes with the identity key in the proof's scheme, and where the bytes are. */
  const METHODS: [string, JobName, (bytes: unknown) => unknown[]][] = [
    ['signMessage', 'session', (bytes) => [bytes]],
    ['signAuthenticationChallenge', 'session', (bytes) => [bytes]],
    ['prepareStaticDepositClaim', 'claim', (bytes) => [{ index: 0, userStatement: bytes }]],
    ['startStaticDepositRefund', 'claim', (bytes) => [{ index: 0, userStatement: bytes }]],
    ['startWatchtowerExitRecovery', 'claim', (bytes) => [{ leafId: { id: 'leaf' }, userStatement: bytes }]],
  ];

  const titled: [string, unknown][] = [
    ['a whole proof message', PROOF],
    ['the title alone', TITLE],
    ['the title inside other bytes', EMBEDDED],
    ['the title as an array of integers', Array.from(TITLE)],
    ['a proof message as an array of integers', Array.from(PROOF)],
  ];

  it.each(
    METHODS.flatMap(([method, job, args]) =>
      titled.map(([label, bytes]) => [method, label, job, args(bytes)] as const),
    ),
  )('refuses %s with %s in every job', (method, _label, _job, args) => {
    for (const job of ALL_JOBS) {
      expect(decideSignRequest(request(job, method, args), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'identity-proof',
      });
    }
  });

  const unreadable: [string, unknown][] = [
    ['an array-like object', { 0: 68, 1: 70, length: 2 }],
    ['text', 'DFX wallet: prove Spark identity'],
    ['an array with a value above 255', [68, 256]],
    ['an array with a fraction', [1.5]],
    ['an array of digits as text', ['68']],
    ['nothing', undefined],
    ['null', null],
    ['a number', 7],
    ['an ArrayBuffer', TITLE.buffer],
  ];

  it.each(
    METHODS.flatMap(([method, job, args]) =>
      unreadable.map(([label, bytes]) => [method, label, job, args(bytes)] as const),
    ),
  )('refuses %s with bytes it cannot check: %s', (method, _label, job, args) => {
    expect(decideSignRequest(request(job, method, args), context)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'not-bytes',
    });
  });

  it('refuses the three request methods without a request object as bytes it cannot check', () => {
    for (const method of ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery']) {
      for (const args of [[], [null], [[]], ['text']]) {
        expect(decideSignRequest(request('claim', method, args), context)).toMatchObject({ reason: 'not-bytes' });
      }
    }
  });

  it('decides bytes without the title as before', () => {
    // A login challenge of this wallet is signed in the session job only; other bytes never
    // (`spark-login-challenge.test.ts`).
    expect(decideSignRequest(request('session', 'signAuthenticationChallenge', [CHALLENGE]), context)).toEqual({
      allow: true,
    });
    expect(decideSignRequest(request('claim', 'signAuthenticationChallenge', [CHALLENGE]), context)).toMatchObject({
      reason: 'wrong-job',
    });
    expect(decideSignRequest(request('session', 'signAuthenticationChallenge', [BYTES]), context)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'login-challenge',
    });
    // An array of integers is checked for the title, then refused as before: a challenge travels as bytes.
    expect(decideSignRequest(request('session', 'signAuthenticationChallenge', [[1, 2]]), context)).toMatchObject({
      code: 'invalid-request',
      reason: 'invalid-args',
    });
    // A message is signed only as a claim signing payload (below); the other three stay refused whatever the bytes are.
    expect(decideSignRequest(request('session', 'signMessage', [BYTES]), context)).toMatchObject({
      code: 'policy',
      reason: 'wrong-job',
    });
    for (const method of ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery']) {
      expect(decideSignRequest(request('claim', method, [{ userStatement: BYTES }]), context)).toMatchObject({
        code: 'policy',
        reason: 'method-not-allowed',
      });
    }
  });

  it('checks the title before the job, so a request of an unknown job gets the same refusal', () => {
    const decoded = {
      job: 'deposit',
      jobRef: null,
      signer: 'spark',
      method: 'signAuthenticationChallenge',
      args: [PROOF],
    };
    expect(decideSignRequest(decoded, context)).toMatchObject({ code: 'policy', reason: 'identity-proof' });
  });
});

describe('Spark sign policy: signMessage signs only a claim signing payload of this device', () => {
  const PAYLOAD = new Uint8Array([9, 8, 7, 6]);
  // The policy's own part of the rule, with open claims that match by bytes alone. The rule as a whole, with the job
  // a claim was prepared in, is tested in `spark-claim-rule.test.ts`.
  const claims = {
    allows: (_job: string, _ref: string | null, message: Uint8Array) => bytesToHex(message) === '09080706',
  };
  const withClaims: SparkSignContext = { ...context, claims };

  it.each(['claim', 'send'] as const)('signs a payload the device built itself in job %s', (job) => {
    expect(decideSignRequest(request(job, 'signMessage', [PAYLOAD]), withClaims)).toEqual({ allow: true });
    // The same bytes as an array of integers, as a sign request may carry them.
    expect(decideSignRequest(request(job, 'signMessage', [[9, 8, 7, 6]]), withClaims)).toEqual({ allow: true });
  });

  it.each(['session', 'receive bolt11', 'receive sparkAddress'] as const)('refuses it in job %s', (job) => {
    expect(decideSignRequest(request(job, 'signMessage', [PAYLOAD]), withClaims)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'wrong-job',
    });
  });

  it('refuses every other message, also one that differs in one byte, and everything without the set', () => {
    const unknown = { allow: false, code: 'policy', reason: 'unknown-claim' };
    expect(decideSignRequest(request('claim', 'signMessage', [BYTES]), withClaims)).toEqual(unknown);
    expect(decideSignRequest(request('claim', 'signMessage', [new Uint8Array([9, 8, 7, 7])]), withClaims)).toEqual(
      unknown,
    );
    expect(decideSignRequest(request('claim', 'signMessage', [new Uint8Array([9, 8, 7])]), withClaims)).toEqual(
      unknown,
    );
    expect(decideSignRequest(request('claim', 'signMessage', [new Uint8Array()]), withClaims)).toEqual(unknown);
    expect(decideSignRequest(request('claim', 'signMessage', [PAYLOAD]), context)).toEqual(unknown);
    expect(
      decideSignRequest(request('send', 'signMessage', [PAYLOAD]), { ...context, claims: { allows: () => false } }),
    ).toEqual(unknown);
  });

  it('refuses a DFX login text and an identity proof even in the claim job', () => {
    const login = utf8ToBytes(
      'By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address.',
    );
    // Refused before the claim rule is asked: a DFX login text is never signed by any call (the LNURL rule of the
    // caller bytes, wallet-api docs/lightning-address.md, section 4).
    expect(decideSignRequest(request('claim', 'signMessage', [login]), withClaims)).toMatchObject({
      allow: false,
      reason: 'login-text',
    });
    const proof = utf8ToBytes('DFX wallet: prove Spark identity\npurpose: session');
    expect(
      decideSignRequest(request('claim', 'signMessage', [proof]), { ...context, claims: { allows: () => true } }),
    ).toMatchObject({
      allow: false,
      reason: 'identity-proof',
    });
  });

  it('refuses a call with more than the message, a send of another device and an unknown job', () => {
    expect(decideSignRequest(request('claim', 'signMessage', [PAYLOAD, 'm']), withClaims)).toEqual({
      allow: false,
      code: 'invalid-request',
      reason: 'invalid-args',
    });
    expect(
      decideSignRequest(
        { job: 'send', jobRef: 's-other', signer: 'spark', method: 'signMessage', args: [PAYLOAD] },
        withClaims,
      ),
    ).toMatchObject({ allow: false, reason: 'unbound-job' });
    expect(
      decideSignRequest(
        { job: 'sweep', jobRef: null, signer: 'spark', method: 'signMessage', args: [PAYLOAD] },
        withClaims,
      ),
    ).toMatchObject({ allow: false, reason: 'unknown-job' });
    expect(
      decideSignRequest(
        { job: 'claim', jobRef: 'c-1', signer: 'spark', method: 'signMessage', args: [PAYLOAD] },
        withClaims,
      ),
    ).toMatchObject({ allow: false, code: 'invalid-request', reason: 'invalid-job-ref' });
  });

  it('refuses a claim in a send of another device', () => {
    expect(
      decideSignRequest(
        { job: 'send', jobRef: 's-other', signer: 'spark', method: 'prepareClaim', args: ARGS.prepareClaim },
        context,
      ),
    ).toMatchObject({ allow: false, reason: 'unbound-job' });
  });
});

describe('Spark sign policy: Breez signer', () => {
  it('starts with an empty allow-list of derivation paths that never names m', () => {
    expect(BREEZ_PATH_ALLOW_LIST).toEqual([]);
    expect(BREEZ_PATH_ALLOW_LIST).not.toContain('m');
  });

  const paths = ['m', "m/138'/0", "m/1220588449'/0'/0'", ''];
  it.each(BREEZ_SIGNER_METHODS.flatMap((method) => paths.map((path) => [method, path] as const)))(
    'refuses %s on path "%s"',
    (method, path) => {
      for (const job of ALL_JOBS) {
        const args = method === 'derivePublicKey' ? [path] : [BYTES, path];
        expect(decideSignRequest(request(job, method, args, 'breez'), context)).toEqual({
          allow: false,
          code: 'policy',
          reason: 'breez-path',
        });
      }
    },
  );

  it('refuses an unknown Breez method and a call without path', () => {
    expect(decideSignRequest(request('session', 'exportSeed', ['m'], 'breez'), context)).toMatchObject({
      code: 'unknown-method',
    });
    expect(decideSignRequest(request('session', 'signEcdsa', [BYTES], 'breez'), context)).toMatchObject({
      code: 'invalid-request',
    });
    expect(decideSignRequest(request('session', 'derivePublicKey', [], 'breez'), context)).toMatchObject({
      code: 'invalid-request',
    });
  });

  it('would sign a listed path in a bound job only, and never m even if listed', () => {
    const list = BREEZ_PATH_ALLOW_LIST as string[];
    list.push("m/138'/0", 'm');
    try {
      expect(decideSignRequest(request('session', 'signEcdsa', [BYTES, "m/138'/0"], 'breez'), context)).toEqual({
        allow: true,
      });
      expect(
        decideSignRequest(
          { job: 'send', jobRef: 's-x', signer: 'breez', method: 'derivePublicKey', args: ["m/138'/0"] },
          context,
        ),
      ).toMatchObject({ allow: false, reason: 'unbound-job' });
      expect(decideSignRequest(request('session', 'signEcdsa', [BYTES, 'm'], 'breez'), context)).toMatchObject({
        allow: false,
        reason: 'breez-path',
      });
    } finally {
      list.length = 0;
    }
  });
});

// --- Lightning address (wallet-api docs/lightning-address.md, section 4) ------------------------------------------

const IDENTITY = OWN.identityPublicKey;
/** The Lightning-address vector of another wallet (`OTHER` above is that identity as bytes). */
const PEER = vectors.vectors[1];
const OTHER_DOMAIN = vectors.vectors[4];
const text = (...fields: string[]) => fields.join('\n');
/** The byte order mark U+FEFF (EF BB BF in UTF-8). */
const BOM = String.fromCharCode(0xfeff);
/** The register message of the device's own name, domain and description with a fresh timestamp. */
const REGISTER = text('breez-lnurl:v2', 'register', OWN.domain, OWN.name, OWN.descriptionHash, String(NOW_S));
/** A register that is right in itself for another domain: its name and description belong to that domain. */
const OTHER_DOMAIN_REGISTER = text(
  'breez-lnurl:v2',
  'register',
  OTHER_DOMAIN.domain,
  OTHER_DOMAIN.name,
  OTHER_DOMAIN.descriptionHash,
  String(NOW_S),
);
const LOGIN_TEXT = `${LOGIN_TEMPLATES.general}bc1qexample`;
const PROOF_TEXT = text(SPARK_IDENTITY_PROOF_TITLE, 'purpose: session', 'account: a', `identity: ${IDENTITY}`, 'x');

/** Every message form of the LNURL server's signed API other than the register, and the forms from before `v2`. */
const OTHER_LNURL_MESSAGES: [string, string][] = [
  ['unregister', text('breez-lnurl:v2', 'unregister', OWN.domain, OWN.name, String(NOW_S))],
  ['recover', text('breez-lnurl:v2', 'recover', OWN.domain, IDENTITY, String(NOW_S))],
  ['available', text('breez-lnurl:v2', 'available', OWN.domain, IDENTITY, OWN.name, String(NOW_S))],
  ['metadata', text('breez-lnurl:v2', 'metadata', OWN.domain, IDENTITY, String(NOW_S))],
  [
    'transfer-from',
    text('breez-lnurl:v2', 'transfer-from', OWN.domain, OWN.name, IDENTITY, PEER.identityPublicKey, String(NOW_S)),
  ],
  [
    'transfer-to',
    text(
      'breez-lnurl:v2',
      'transfer-to',
      OWN.domain,
      OWN.name,
      PEER.identityPublicKey,
      IDENTITY,
      OWN.descriptionHash,
      String(NOW_S),
    ),
  ],
  ['another breez-lnurl text', text('breez-lnurl:v3', 'register', OWN.domain, OWN.name, String(NOW_S))],
  ['a register from before v2', `${OWN.name}-${NOW_S}`],
  ['an unregister from before v2', `unregister:${OWN.name}-${NOW_S}`],
  ['a recover or metadata read from before v2', `${IDENTITY}-${NOW_S}`],
  ['a transfer from before v2', `transfer:${OWN.name}-${PEER.identityPublicKey}`],
  ['a register from before v2 after a BOM', `${BOM}${OWN.name}-${NOW_S}`],
  ['an unregister from before v2 after a BOM', `${BOM}unregister:${OWN.name}-${NOW_S}`],
  ['a recover or metadata read from before v2 after a BOM', `${BOM}${IDENTITY}-${NOW_S}`],
  ['a transfer from before v2 after a BOM', `${BOM}transfer:${OWN.name}-${PEER.identityPublicKey}`],
  ['the register after two BOMs', `${BOM}${BOM}${REGISTER}`],
  ['a transfer from before v2 after two BOMs', `${BOM}${BOM}transfer:${OWN.name}-${PEER.identityPublicKey}`],
];

/** Every LNURL message form, the register included. */
const ALL_LNURL_MESSAGES: [string, string][] = [['register', REGISTER], ...OTHER_LNURL_MESSAGES];

function message(job: JobName, value: string | Uint8Array | number[], ctx: SparkSignContext = context) {
  const bytes = typeof value === 'string' ? utf8ToBytes(value) : value;
  return decideSignRequest(request(job, 'signMessage', [bytes]), ctx);
}

describe('Spark sign policy: the register message of the job address', () => {
  it('signs the register message of its own name, domain and description with a fresh timestamp', () => {
    expect(message('address', REGISTER)).toEqual({ allow: true });
    expect(message('address', Array.from(utf8ToBytes(REGISTER)))).toEqual({ allow: true });
    const at = (seconds: number) => REGISTER.replace(String(NOW_S), String(seconds));
    expect(message('address', at(NOW_S - 600))).toEqual({ allow: true });
    expect(message('address', at(NOW_S + 600))).toEqual({ allow: true });
  });

  it('reads the device clock when the context names none', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(NOW_S * 1000);
    try {
      expect(message('address', REGISTER, { ...context, now: undefined })).toEqual({ allow: true });
      now.mockReturnValue((NOW_S + 601) * 1000);
      expect(message('address', REGISTER, { ...context, now: undefined })).toMatchObject({
        reason: 'message-timestamp',
      });
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    ['another domain', REGISTER.replace(`\n${OWN.domain}\n`, `\n${OTHER_DOMAIN.domain}\n`), 'message-domain'],
    ['another domain with the name and description of that domain', OTHER_DOMAIN_REGISTER, 'message-domain'],
    [
      'the name of another identity',
      text('breez-lnurl:v2', 'register', OWN.domain, PEER.name, PEER.descriptionHash, String(NOW_S)),
      'message-name',
    ],
    ['another description', REGISTER.replace(OWN.descriptionHash, PEER.descriptionHash), 'message-description'],
    ['a stale timestamp', REGISTER.replace(String(NOW_S), String(NOW_S - 601)), 'message-timestamp'],
    ['a future timestamp', REGISTER.replace(String(NOW_S), String(NOW_S + 601)), 'message-timestamp'],
    ['a final line end', `${REGISTER}\n`, 'message-format'],
    ['a further field', `${REGISTER}\nextra`, 'message-format'],
    ['a BOM', `${String.fromCharCode(0xfeff)}${REGISTER}`, 'message-format'],
    ['free text', 'hello', 'message-format'],
  ])('refuses a register with %s', (_label, value, reason) => {
    expect(message('address', value)).toEqual({ allow: false, code: 'policy', reason });
  });

  it.each(OTHER_LNURL_MESSAGES)('refuses %s in the job address', (_label, value) => {
    expect(message('address', value)).toEqual({ allow: false, code: 'policy', reason: 'message-format' });
  });

  it('refuses a DFX login text and the proof title in every job, the job address included', () => {
    for (const job of ALL_JOBS) {
      expect(message(job, LOGIN_TEXT)).toEqual({ allow: false, code: 'policy', reason: 'login-text' });
      expect(message(job, PROOF_TEXT)).toEqual({ allow: false, code: 'policy', reason: 'identity-proof' });
      expect(message(job, `${REGISTER}\n${SPARK_IDENTITY_PROOF_TITLE}`)).toMatchObject({ reason: 'identity-proof' });
    }
  });

  // Outside the job `address` the claim rule of this line decides `signMessage`: the register message is no claim
  // signing payload of this device (`unknown-claim`), or the job signs no message at all (`wrong-job`).
  it.each(SIGNING_JOBS)('refuses even the own register message in job %s', (job) => {
    expect(message(job, REGISTER)).toEqual({
      allow: false,
      code: 'policy',
      reason: ['claim', 'send'].includes(job) ? 'unknown-claim' : 'wrong-job',
    });
  });

  it('refuses the job address without its row, for another row, or without a reference', () => {
    const unbound = { allow: false, code: 'policy', reason: 'unbound-address' };
    expect(message('address', REGISTER, { ...context, lightningAddress: undefined })).toEqual(unbound);
    const otherRow = { job: 'address', jobRef: 'row-other', signer: 'spark', method: 'signMessage' };
    expect(decideSignRequest({ ...otherRow, args: [utf8ToBytes(REGISTER)] }, context)).toEqual(unbound);
    expect(decideSignRequest({ ...otherRow, jobRef: null, args: [utf8ToBytes(REGISTER)] }, context)).toEqual({
      allow: false,
      code: 'invalid-request',
      reason: 'invalid-job-ref',
    });
    for (const method of ['getIdentityPublicKey', 'signFrost']) {
      expect(decideSignRequest({ ...otherRow, method, args: ARGS[method] }, context)).toEqual(unbound);
    }
  });

  // Bytes that cannot be checked are refused first (`not-bytes`, the domain separation of this line); a byte string
  // with a second argument is refused as an invalid request.
  it('refuses a message that is not exactly one byte string', () => {
    for (const args of [[], [REGISTER], [[256]], [{ bytes: [1] }]]) {
      expect(decideSignRequest(request('address', 'signMessage', args), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'not-bytes',
      });
    }
    expect(decideSignRequest(request('address', 'signMessage', [utf8ToBytes(REGISTER), true]), context)).toEqual({
      allow: false,
      code: 'invalid-request',
      reason: 'invalid-args',
    });
  });

  it('signs nothing else in the job address: public data only', () => {
    for (const method of ['signLeafRefundSpend', 'signFrost', 'prepareTransfer', 'signAuthenticationChallenge']) {
      // `signLeafRefundSpend` is never signed in any job on this line (`method-not-allowed`).
      expect(decideSignRequest(request('address', method), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: method === 'signLeafRefundSpend' ? 'method-not-allowed' : 'wrong-job',
      });
    }
    expect(decideSignRequest(request('address', 'getIdentityPublicKey'), context)).toEqual({ allow: true });
  });
});

/** The calls that sign caller-chosen bytes with the identity key besides `signMessage`, with the bytes placed. */
const BYPASS_CALLS: [string, (bytes: Uint8Array) => unknown[]][] = [
  ['signAuthenticationChallenge', (bytes) => [bytes]],
  ['prepareStaticDepositClaim', (bytes) => [{ index: 0, userStatement: Array.from(bytes) }]],
  ['startStaticDepositRefund', (bytes) => [{ index: 0, userStatement: Array.from(bytes) }]],
  ['startWatchtowerExitRecovery', (bytes) => [{ leafId: { id: 'leaf' }, userStatement: Array.from(bytes) }]],
];

describe('Spark sign policy: no LNURL message through another call (bypass)', () => {
  const jobs = [...ALL_JOBS.map((job) => JOBS[job]), { job: 'deposit', jobRef: null }];
  const cases = BYPASS_CALLS.flatMap(([method, place]) =>
    ALL_LNURL_MESSAGES.map(([label, value]) => [method, label, place(utf8ToBytes(value))] as const),
  );

  it.each(cases)('%s refuses %s under every job', (method, _label, args) => {
    for (const job of jobs) {
      expect(decideSignRequest({ ...job, signer: 'spark', method, args }, context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'lnurl-message',
      });
    }
  });

  // On this line a statement call without a request object has no bytes that could be checked: refused first.
  it('refuses a statement call that carries no request object', () => {
    for (const [method] of BYPASS_CALLS.slice(1)) {
      expect(decideSignRequest(request('session', method, [utf8ToBytes(REGISTER)]), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'not-bytes',
      });
    }
  });

  it('refuses an LNURL message given as a list of byte values to signAuthenticationChallenge', () => {
    const args = [Array.from(utf8ToBytes(REGISTER))];
    expect(decideSignRequest(request('session', 'signAuthenticationChallenge', args), context)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'lnurl-message',
    });
  });

  it.each(BYPASS_CALLS)('%s refuses the proof title and a DFX login text under every job', (method, place) => {
    for (const job of jobs) {
      const proof = { ...job, signer: 'spark', method, args: place(utf8ToBytes(PROOF_TEXT)) };
      expect(decideSignRequest(proof, context)).toMatchObject({ allow: false, reason: 'identity-proof' });
      const login = { ...job, signer: 'spark', method, args: place(utf8ToBytes(LOGIN_TEXT)) };
      expect(decideSignRequest(login, context)).toMatchObject({ allow: false, reason: 'login-text' });
    }
  });

  it('still signs an operator challenge and lets a deposit statement reach the method rule', () => {
    // A challenge is protocol data (tags and a random nonce), never one of the texts above. On this line only a real
    // login challenge of this identity and of now is signed (the login challenge rule).
    expect(decideSignRequest(request('session', 'signAuthenticationChallenge', [CHALLENGE]), context)).toEqual({
      allow: true,
    });
    for (const [method, place] of BYPASS_CALLS.slice(1)) {
      // The device never signs these methods (spike 6.2); the statement passes the LNURL check and meets that rule.
      expect(decideSignRequest(request('send', method, place(CHALLENGE)), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'method-not-allowed',
      });
    }
  });
});
