import { BREEZ_SIGNER_METHODS, SPARK_SIGNER_METHODS } from '../../spark/device/spark-device-signer';
import {
  BREEZ_PATH_ALLOW_LIST,
  decideSignRequest,
  DecodedSignRequest,
  SparkSignContext,
  SPARK_SIGN_JOBS,
} from '../../spark/device/spark-sign-policy';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { SPARK_IDENTITY_PROOF_TITLE } from '../../spark/lightning-address';
import { LOGIN_TEMPLATES } from '../../signing/login-messages';
import { hexToBytes, utf8ToBytes } from '../../util/bytes';
import vectors from '../fixtures/lightning-address-v1.json';
import { OTHER_IDENTITY } from './fake-signers';

const SSP = Array.from(hexToBytes(SPARK_SSP_IDENTITY_PUBLIC_KEY));
const OTHER = Array.from(hexToBytes(OTHER_IDENTITY));
const BYTES = new Uint8Array([1, 2, 3]);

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
  lightningAddress: { id: ROW, domain: OWN.domain, name: OWN.name },
  now: NOW_S * 1000,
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
  signLeafRefundSpend: SIGNING_JOBS,
  signFrost: SIGNING_JOBS,
  prepareTransfer: SIGNING_JOBS, // receiver = pinned SSP (leaf swap)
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
  it.each(SIGNING_JOBS)('refuses a transfer to anyone but the pinned SSP in job %s', (job) => {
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

  it.each(SIGNING_JOBS)('refuses even the own register message in job %s', (job) => {
    expect(message(job, REGISTER)).toEqual({ allow: false, code: 'policy', reason: 'method-not-allowed' });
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

  it('refuses a message that is not exactly one byte string as invalid-request', () => {
    for (const args of [[], [utf8ToBytes(REGISTER), true], [REGISTER], [[256]], [{ bytes: [1] }]]) {
      expect(decideSignRequest(request('address', 'signMessage', args), context)).toEqual({
        allow: false,
        code: 'invalid-request',
        reason: 'invalid-args',
      });
    }
  });

  it('signs nothing else in the job address: public data only', () => {
    for (const method of ['signLeafRefundSpend', 'signFrost', 'prepareTransfer', 'signAuthenticationChallenge']) {
      expect(decideSignRequest(request('address', method), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'wrong-job',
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

  it('meets the method rule when a statement call carries no request object', () => {
    for (const [method] of BYPASS_CALLS.slice(1)) {
      expect(decideSignRequest(request('session', method, [utf8ToBytes(REGISTER)]), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'method-not-allowed',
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
    // A challenge is protocol data (tags and a random nonce), never one of the texts above.
    const challenge = new Uint8Array([0x08, 0x01, 0x12, 0x20, ...Array.from({ length: 32 }, (_, i) => (i * 37) % 256)]);
    expect(decideSignRequest(request('session', 'signAuthenticationChallenge', [challenge]), context)).toEqual({
      allow: true,
    });
    for (const [method, place] of BYPASS_CALLS.slice(1)) {
      // The device never signs these methods (spike 6.2); the statement passes the LNURL check and meets that rule.
      expect(decideSignRequest(request('send', method, place(challenge)), context)).toEqual({
        allow: false,
        code: 'policy',
        reason: 'method-not-allowed',
      });
    }
  });
});
