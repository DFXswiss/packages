import { BREEZ_SIGNER_METHODS, SPARK_SIGNER_METHODS } from '../../spark/device/spark-device-signer';
import {
  BREEZ_PATH_ALLOW_LIST,
  decideSignRequest,
  DecodedSignRequest,
  SparkSignContext,
  SPARK_SIGN_JOBS,
} from '../../spark/device/spark-sign-policy';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { hexToBytes } from '../../util/bytes';
import { OTHER_IDENTITY } from './fake-signers';

const SSP = Array.from(hexToBytes(SPARK_SSP_IDENTITY_PUBLIC_KEY));
const OTHER = Array.from(hexToBytes(OTHER_IDENTITY));
const BYTES = new Uint8Array([1, 2, 3]);

const context: SparkSignContext = {
  receives: new Map([
    ['r-bolt11', { method: 'bolt11' }],
    ['r-spark', { method: 'sparkAddress' }],
  ]),
  sends: new Set(['s-1']),
};

/** The jobs as the sync service names them, each bound to a request of this device where it needs one. */
const JOBS = {
  session: { job: 'session', jobRef: null },
  claim: { job: 'claim', jobRef: null },
  'receive bolt11': { job: 'receive', jobRef: 'r-bolt11' },
  'receive sparkAddress': { job: 'receive', jobRef: 'r-spark' },
  send: { job: 'send', jobRef: 's-1' },
} as const;
type JobName = keyof typeof JOBS;
const ALL_JOBS = Object.keys(JOBS) as JobName[];

/** Well-formed arguments of every Spark signer method. */
const ARGS: Record<string, unknown[]> = {
  getIdentityPublicKey: [],
  getPublicKeyForLeaf: [{ id: 'leaf' }],
  getStaticDepositPublicKey: [0],
  signAuthenticationChallenge: [BYTES],
  signMessage: [BYTES],
  signLeafRefundSpend: [{ id: 'leaf' }, BYTES],
  signFrost: [[{ sighash: [1], verifyingKey: [2] }]],
  prepareTransfer: [{ transferId: 't', receiverPublicKey: SSP, leaves: [], operatorRecipients: [], threshold: 2 }],
  prepareClaim: [{ transferId: 't', leaves: [] }],
  prepareLightningReceive: [{ operatorRecipients: [], threshold: 2 }],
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
  signMessage: [],
  signLeafRefundSpend: ALL_JOBS,
  signFrost: ALL_JOBS,
  prepareTransfer: ALL_JOBS, // receiver = pinned SSP (leaf swap)
  prepareClaim: ['claim'],
  prepareLightningReceive: ['receive bolt11'],
  prepareStaticDeposit: [],
  startStaticDepositRefund: [],
  signStaticDepositRefund: [],
  startWatchtowerExitRecovery: [],
  signWatchtowerExitRecovery: [],
  signSparkInvoice: ['receive sparkAddress'],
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
    expect([...SPARK_SIGN_JOBS]).toEqual(['session', 'claim', 'receive', 'send']);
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
  it.each(ALL_JOBS)('refuses a transfer to anyone but the pinned SSP in job %s', (job) => {
    const args = [{ ...(ARGS.prepareTransfer[0] as object), receiverPublicKey: OTHER }];
    expect(decideSignRequest(request(job, 'prepareTransfer', args), context)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'receiver-not-ssp',
    });
  });

  it('compares the SSP identity in any case and takes another pinned key from the context', () => {
    const upper = { ...context, sspIdentityPublicKey: SPARK_SSP_IDENTITY_PUBLIC_KEY.toUpperCase() };
    expect(decideSignRequest(request('send', 'prepareTransfer'), upper).allow).toBe(true);
    const other = { ...context, sspIdentityPublicKey: OTHER_IDENTITY };
    expect(decideSignRequest(request('send', 'prepareTransfer'), other).allow).toBe(false);
  });

  it('refuses a token invoice even for a Spark-address receive of this device', () => {
    const args = [{ kind: 'tokens', invoiceHash: [1] }];
    expect(decideSignRequest(request('receive sparkAddress', 'signSparkInvoice', args), context)).toEqual({
      allow: false,
      code: 'policy',
      reason: 'token-invoice',
    });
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
    ['a refund spend without sighash bytes', request('claim', 'signLeafRefundSpend', [{ id: 'l' }, 'x'])],
    ['a refund spend without leaf', request('claim', 'signLeafRefundSpend', [BYTES, BYTES])],
    ['FROST jobs that are not objects', request('claim', 'signFrost', [[1]])],
    ['FROST jobs that are not a list', request('claim', 'signFrost', [{}])],
    ['a transfer without receiver', request('send', 'prepareTransfer', [{ transferId: 't' }])],
    ['a transfer with a non-byte receiver', request('send', 'prepareTransfer', [{ receiverPublicKey: [256] }])],
    ['a claim given bytes', request('claim', 'prepareClaim', [BYTES])],
    ['a claim given a list', request('claim', 'prepareClaim', [[]])],
    ['a Lightning receive given null', request('receive bolt11', 'prepareLightningReceive', [null])],
    ['a Spark invoice without kind', request('receive sparkAddress', 'signSparkInvoice', [{ kind: 1 }])],
  ])('refuses %s as invalid-request', (_label, decoded) => {
    expect(decideSignRequest(decoded, context)).toMatchObject({ allow: false, code: 'invalid-request' });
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
