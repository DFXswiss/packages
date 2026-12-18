/**
 * The operators a device lets its signer encrypt key shares to. The SDK's signer encrypts the shares of a claim, of
 * a transfer and of a Lightning receive to the operator keys its request names, and splits them with the threshold
 * its request names (`spark-real-sdk.test.ts` shows that with the real signer). So the device answers such a request
 * only for the operator set it pins per network, or, in a local build on regtest only, for the set wallet-api names.
 * Everything an app needs is imported through the package root.
 */
import type { WalletConfig, WalletSparkLocalOperators, WalletSparkSend, WalletSparkSignRequest } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  checkSparkClaimRequest,
  checkSparkLocalOperators,
  checkSparkOperatorRecipients,
  checkSparkSend,
  decideSignRequest,
  parseSparkDestination,
  SPARK_MAX_OPERATORS,
  SPARK_NETWORKS,
  SparkDeviceSession,
  sparkLocalOperatorsOf,
  SparkSendMismatchError,
  WALLET_ENVS,
} from '../../index';
import type { SparkNetwork, SparkOperatorSet, SparkSignContext, WalletEnv } from '../../index';
import { hexToBytes } from '../../util/bytes';
import {
  claimRequest,
  fakeWalletApi,
  OPERATOR_RECIPIENTS,
  OTHER_IDENTITY,
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  katKeys,
  withRequestContext,
} from './fake-signers';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const PINNED = SPARK_NETWORKS.mainnet.operators;
const TRANSFER_ID = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';
const SSP = Array.from(hexToBytes(SPARK_NETWORKS.mainnet.sspIdentityPublicKey));
/** A valid public key that is no operator's. */
const OTHER_KEY = Array.from(hexToBytes(OTHER_IDENTITY));
const DEPLOYED = WALLET_ENVS.filter((env) => env !== 'loc');

const recipient = (index: number) => OPERATOR_RECIPIENTS[index];
const request = (change: Record<string, unknown> = {}) => ({
  operatorRecipients: OPERATOR_RECIPIENTS,
  threshold: 2,
  ...change,
});

/** The operators of a local network: other identifiers, keys and threshold than the pinned ones. */
const LOCAL: WalletSparkLocalOperators = {
  threshold: 3,
  operators: [1, 2, 3, 4, 5].map((n) => ({
    id: n - 1,
    identifier: `${'00'.repeat(31)}a${n}`,
    identityPublicKey: fixture.vectors[n % 3].spark.identityPublicKey.replace(/..$/, `0${n}`),
  })),
};
const localRecipients = LOCAL.operators.map((operator) => ({
  id: operator.id,
  identifier: { bytes: Array.from(hexToBytes(operator.identifier)) },
  publicKey: Array.from(hexToBytes(operator.identityPublicKey)),
}));

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('the pinned operators', () => {
  it('are three operators with a threshold of two, the same for mainnet and regtest, and frozen', () => {
    expect(PINNED.threshold).toBe(2);
    expect(PINNED.operators.map((operator) => operator.id)).toEqual([0, 1, 2]);
    expect(SPARK_NETWORKS.regtest.operators).toEqual(PINNED);
    for (const operator of PINNED.operators) {
      expect(operator.identifier).toMatch(/^[0-9a-f]{64}$/);
      expect(operator.identityPublicKey).toMatch(/^0[23][0-9a-f]{64}$/);
      expect(Object.isFrozen(operator)).toBe(true);
    }
    expect(new Set(PINNED.operators.map((operator) => operator.identityPublicKey)).size).toBe(3);
    expect(Object.isFrozen(PINNED)).toBe(true);
    expect(Object.isFrozen(PINNED.operators)).toBe(true);
  });
});

describe('checkSparkOperatorRecipients', () => {
  it('accepts exactly the pinned operators with the pinned threshold, in any order and as typed bytes', () => {
    expect(checkSparkOperatorRecipients(request(), PINNED)).toBeUndefined();
    expect(
      checkSparkOperatorRecipients(request({ operatorRecipients: [recipient(2), recipient(0), recipient(1)] }), PINNED),
    ).toBeUndefined();
    const typed = OPERATOR_RECIPIENTS.map((item) => ({
      id: item.id,
      identifier: { bytes: Uint8Array.from(item.identifier.bytes) },
      publicKey: Uint8Array.from(item.publicKey),
    }));
    expect(checkSparkOperatorRecipients(request({ operatorRecipients: typed }), PINNED)).toBeUndefined();
  });

  it.each([
    ['another public key', [recipient(0), { ...recipient(1), publicKey: OTHER_KEY }, recipient(2)]],
    [
      'a public key that differs in its last byte',
      [recipient(0), recipient(1), { ...recipient(2), publicKey: [...recipient(2).publicKey.slice(0, 32), 0] }],
    ],
    [
      'a public key cut short',
      [recipient(0), recipient(1), { ...recipient(2), publicKey: recipient(2).publicKey.slice(0, 32) }],
    ],
    [
      'another identifier',
      [recipient(0), recipient(1), { ...recipient(2), identifier: { bytes: new Array(32).fill(7) } }],
    ],
    ['another id', [{ ...recipient(0), id: 1 }, recipient(1), recipient(2)]],
    ['an id that is no number', [{ ...recipient(0), id: '0' }, recipient(1), recipient(2)]],
    [
      'the keys of two operators exchanged',
      [
        { ...recipient(0), publicKey: recipient(1).publicKey },
        { ...recipient(1), publicKey: recipient(0).publicKey },
        recipient(2),
      ],
    ],
    ['an operator missing', [recipient(0), recipient(1)]],
    ['an operator twice in place of another', [recipient(0), recipient(0), recipient(2)]],
    ['an operator twice next to all three', [...OPERATOR_RECIPIENTS, recipient(0)]],
    [
      'a fourth operator',
      [...OPERATOR_RECIPIENTS, { id: 3, identifier: { bytes: [...new Array(31).fill(0), 4] }, publicKey: OTHER_KEY }],
    ],
    ['no operator', []],
  ])('refuses %s as other operators', (_label, operatorRecipients) => {
    expect(checkSparkOperatorRecipients(request({ operatorRecipients }), PINNED)).toBe('operators');
  });

  it.each([1, 3, 0, '2', null, undefined, 2.5])('refuses the threshold %p', (threshold) => {
    expect(checkSparkOperatorRecipients(request({ threshold }), PINNED)).toBe('threshold');
  });

  it.each([
    ['no request', undefined],
    ['a request that is a list', [request()]],
    ['no recipient list', { threshold: 2 }],
    ['recipients that are no list', request({ operatorRecipients: { 0: recipient(0) } })],
    ['a recipient that is no object', request({ operatorRecipients: [recipient(0), recipient(1), null] })],
    [
      'a recipient without an identifier',
      request({ operatorRecipients: [recipient(0), recipient(1), { id: 2, publicKey: recipient(2).publicKey }] }),
    ],
    [
      'an identifier that is no bytes',
      request({ operatorRecipients: [recipient(0), recipient(1), { ...recipient(2), identifier: { bytes: 'ff' } }] }),
    ],
    [
      'a key that is no bytes',
      request({ operatorRecipients: [recipient(0), recipient(1), { ...recipient(2), publicKey: [256] }] }),
    ],
    [
      'a key as hex text',
      request({
        operatorRecipients: [
          recipient(0),
          recipient(1),
          { ...recipient(2), publicKey: PINNED.operators[2].identityPublicKey },
        ],
      }),
    ],
  ])('refuses %s as malformed', (_label, value) => {
    expect(checkSparkOperatorRecipients(value, PINNED)).toBe('malformed');
  });
});

describe('checkSparkClaimRequest', () => {
  it('accepts a claim request of the SDK for the pinned operators', () => {
    expect(checkSparkClaimRequest(claimRequest(TRANSFER_ID), PINNED)).toBeUndefined();
  });

  it.each([
    ['no request', undefined],
    ['no transfer id', claimRequest(TRANSFER_ID, { transferId: undefined })],
    ['a transfer id in upper case', claimRequest(TRANSFER_ID.toUpperCase())],
    ['a transfer id that is no UUID', claimRequest('transfer-1')],
    ['no sender identity', claimRequest(TRANSFER_ID, { senderIdentityPublicKey: undefined })],
    ['a sender identity that is no bytes', claimRequest(TRANSFER_ID, { senderIdentityPublicKey: 'ff' })],
    ['no leaves', claimRequest(TRANSFER_ID, { leaves: undefined })],
    ['an empty list of leaves', claimRequest(TRANSFER_ID, { leaves: [] })],
    ['a leaf that is no object', claimRequest(TRANSFER_ID, { leaves: [null] })],
    [
      'a leaf without a node id',
      claimRequest(TRANSFER_ID, { leaves: [{ senderSignature: [1], leafKeyCiphertext: [2] }] }),
    ],
    [
      'a leaf whose node id is no text',
      claimRequest(TRANSFER_ID, { leaves: [{ nodeId: { id: 7 }, senderSignature: [1], leafKeyCiphertext: [2] }] }),
    ],
    [
      'a leaf without a sender signature',
      claimRequest(TRANSFER_ID, { leaves: [{ nodeId: { id: 'l' }, leafKeyCiphertext: [2] }] }),
    ],
    [
      'a leaf without its key ciphertext',
      claimRequest(TRANSFER_ID, { leaves: [{ nodeId: { id: 'l' }, senderSignature: [1] }] }),
    ],
  ])('refuses %s as malformed', (_label, value) => {
    expect(checkSparkClaimRequest(value, PINNED)).toBe('malformed');
  });

  it('refuses other operators and another threshold', () => {
    const others = [recipient(0), recipient(1), { ...recipient(2), publicKey: OTHER_KEY }];
    expect(checkSparkClaimRequest(claimRequest(TRANSFER_ID, { operatorRecipients: others }), PINNED)).toBe('operators');
    expect(checkSparkClaimRequest(claimRequest(TRANSFER_ID, { threshold: 1 }), PINNED)).toBe('threshold');
  });
});

describe('the sign policy pins the operators of every call that names them', () => {
  const context: SparkSignContext = {
    receives: new Map([['r-1', { method: 'bolt11' }]]),
    sends: new Set(['s-1']),
    // The user confirmed these sends: only then are the signing requests of their jobs answered.
    confirmedSend: () => true,
  };
  const transfer = (change: Record<string, unknown> = {}) => ({
    transferId: 't',
    receiverPublicKey: SSP,
    leaves: [],
    ...request(change),
  });
  const CALLS: [
    method: string,
    job: string,
    jobRef: string | null,
    args: (change?: Record<string, unknown>) => unknown,
  ][] = [
    ['prepareClaim', 'claim', null, (change) => claimRequest(TRANSFER_ID, change)],
    ['prepareClaim', 'send', 's-1', (change) => claimRequest(TRANSFER_ID, change)],
    ['prepareTransfer', 'send', 's-1', transfer],
    ['prepareLightningReceive', 'receive', 'r-1', request],
  ];
  const decide = (
    [method, job, jobRef, args]: (typeof CALLS)[number],
    change?: Record<string, unknown>,
    given: SparkSignContext = context,
  ) => decideSignRequest({ job, jobRef, signer: 'spark', method, args: [args(change)] }, given);

  it.each(CALLS)('%s in job %s (%s) is allowed for the pinned operators', (...call) => {
    expect(decide(call)).toEqual({ allow: true });
  });

  it.each(CALLS)('%s in job %s (%s) is refused for another operator key', (...call) => {
    const others = [recipient(0), recipient(1), { ...recipient(2), publicKey: OTHER_KEY }];
    expect(decide(call, { operatorRecipients: others })).toEqual({ allow: false, code: 'policy', reason: 'operators' });
  });

  it.each(CALLS)('%s in job %s (%s) is refused for a threshold of 1', (...call) => {
    expect(decide(call, { threshold: 1 })).toEqual({ allow: false, code: 'policy', reason: 'operator-threshold' });
  });

  it.each(CALLS)('%s in job %s (%s) is refused as invalid without recipients', (...call) => {
    expect(decide(call, { operatorRecipients: undefined })).toEqual({
      allow: false,
      code: 'invalid-request',
      reason: 'invalid-args',
    });
  });

  it.each(CALLS)('%s in job %s (%s) is refused on a network the device has no pins for', (...call) => {
    expect(decide(call, undefined, { ...context, network: 'signet' as SparkNetwork })).toMatchObject({ allow: false });
  });

  it('takes the operators of the context instead of the pinned ones, and then refuses the pinned ones', () => {
    const local = checkSparkLocalOperators(LOCAL, 'regtest', { env: 'loc' }) as SparkOperatorSet;
    const given: SparkSignContext = { ...context, network: 'regtest', operators: local };
    const claim = CALLS[0];
    expect(decide(claim, { operatorRecipients: localRecipients, threshold: 3 }, given)).toEqual({ allow: true });
    expect(decide(claim, undefined, given)).toMatchObject({ allow: false, code: 'policy' });
    expect(decide(claim, { operatorRecipients: localRecipients, threshold: 2 }, given)).toMatchObject({
      allow: false,
      reason: 'operator-threshold',
    });
  });
});

describe('checkSparkSend pins the operators of the transfer the device signs itself', () => {
  const RECEIVER = fixture.vectors[1].spark;
  const destination = parseSparkDestination(RECEIVER.address);

  function row(change: Record<string, unknown> = {}): Pick<
    WalletSparkSend,
    'status' | 'expiresAt' | 'amountSat' | 'feeSat'
  > & {
    package: unknown;
  } {
    return {
      status: 'prepared',
      expiresAt: new Date(NOW + 60_000).toISOString(),
      amountSat: 1000,
      feeSat: 0,
      package: {
        type: 'transfer',
        prepareTransfer: {
          transferId: 't',
          receiverPublicKey: Array.from(hexToBytes(RECEIVER.identityPublicKey)),
          leaves: [],
          ...request(change),
        },
        amountSat: 1000,
        feeSat: 0,
        target: { type: 'spark', address: RECEIVER.address },
      },
    };
  }
  const confirmation = { destination, amountSats: 1000, maxTotalSats: 1005 };
  const mismatch = (run: () => unknown): string | undefined => {
    try {
      run();
    } catch (error) {
      return error instanceof SparkSendMismatchError ? error.mismatch : `other: ${String(error)}`;
    }
    return undefined;
  };

  it('accepts a transfer to the pinned operators', () => {
    expect(checkSparkSend(row(), confirmation, { now: NOW }).transferId).toBe('t');
  });

  it.each([
    [
      'another operator key',
      { operatorRecipients: [recipient(0), recipient(1), { ...recipient(2), publicKey: OTHER_KEY }] },
    ],
    ['an operator missing', { operatorRecipients: [recipient(0), recipient(1)] }],
    ['a threshold of 1', { threshold: 1 }],
    ['no recipients', { operatorRecipients: undefined }],
  ])('signs nothing for a transfer with %s', (_label, change) => {
    expect(mismatch(() => checkSparkSend(row(change), confirmation, { now: NOW }))).toBe('operators');
  });

  it('takes the operators of a local network from the options, and then refuses the pinned ones', () => {
    const local = checkSparkLocalOperators(LOCAL, 'regtest', { env: 'loc' }) as SparkOperatorSet;
    const regtest = parseSparkDestination(RECEIVER.regtest.address, 'regtest');
    const localRow = (change: Record<string, unknown>) => {
      const prepared = row(change);
      (prepared.package as { target: { address: string } }).target.address = RECEIVER.regtest.address;
      return prepared;
    };
    const options = { now: NOW, network: 'regtest' as const, operators: local };
    const confirmed = { ...confirmation, destination: regtest };
    expect(
      checkSparkSend(localRow({ operatorRecipients: localRecipients, threshold: 3 }), confirmed, options).transferId,
    ).toBe('t');
    expect(mismatch(() => checkSparkSend(localRow({}), confirmed, options))).toBe('operators');
  });
});

describe('the operators of a local Spark network', () => {
  it('are absent without the field, in every environment and on both networks', () => {
    for (const env of [...WALLET_ENVS, undefined]) {
      for (const network of ['mainnet', 'regtest'] as SparkNetwork[]) {
        expect(checkSparkLocalOperators(undefined, network, { env })).toBeUndefined();
        expect(sparkLocalOperatorsOf({ sparkNetwork: network }, { env })).toBeUndefined();
      }
      expect(sparkLocalOperatorsOf(undefined, { env })).toBeUndefined();
    }
  });

  it('are accepted on regtest in a local build, as a frozen set', () => {
    const config: WalletConfig = { families: {}, sparkNetwork: 'regtest', sparkLocalOperators: LOCAL } as WalletConfig;
    const local = sparkLocalOperatorsOf(config, { env: 'loc' }) as SparkOperatorSet;
    expect(local).toEqual(LOCAL);
    expect(Object.isFrozen(local)).toBe(true);
    expect(Object.isFrozen(local.operators)).toBe(true);
    expect(checkSparkLocalOperators(LOCAL, 'regtest', { env: 'loc' })).toEqual(LOCAL);
  });

  it.each(DEPLOYED)('are refused in a %s build, whatever the server answers', (env: WalletEnv) => {
    const config = { sparkNetwork: 'regtest', sparkLocalOperators: LOCAL };
    expect(codeOf(() => sparkLocalOperatorsOf(config, { env }))).toBe('network-not-allowed');
    expect(codeOf(() => checkSparkLocalOperators(LOCAL, 'regtest', { env }))).toBe('network-not-allowed');
    // Also the pinned set itself, named by a server: a deployed build takes no operators from a server at all.
    expect(codeOf(() => checkSparkLocalOperators(PINNED, 'regtest', { env }))).toBe('network-not-allowed');
  });

  it('are refused on mainnet, without an environment, and where the build does not allow regtest', () => {
    expect(codeOf(() => checkSparkLocalOperators(LOCAL, 'mainnet', { env: 'loc' }))).toBe('network-not-allowed');
    expect(codeOf(() => sparkLocalOperatorsOf({ sparkLocalOperators: LOCAL }, { env: 'loc' }))).toBe(
      'network-not-allowed',
    );
    expect(codeOf(() => checkSparkLocalOperators(LOCAL, 'regtest'))).toBe('network-not-allowed');
    expect(codeOf(() => checkSparkLocalOperators(LOCAL, 'regtest', {}))).toBe('network-not-allowed');
    const config = { sparkNetwork: 'regtest', sparkLocalOperators: LOCAL };
    expect(codeOf(() => sparkLocalOperatorsOf(config, { env: 'loc', regtestEnvs: ['dev'] }))).toBe(
      'network-not-allowed',
    );
  });

  const operator = (n: number) => LOCAL.operators[n];
  it.each([
    ['null', null],
    ['a text', 'operators'],
    ['no operators', { threshold: 1 }],
    ['an empty list', { threshold: 1, operators: [] }],
    ['operators that are no list', { threshold: 1, operators: { 0: operator(0) } }],
    [
      `more than ${SPARK_MAX_OPERATORS} operators`,
      { threshold: 2, operators: new Array(SPARK_MAX_OPERATORS + 1).fill(operator(0)) },
    ],
    ['no threshold', { operators: LOCAL.operators }],
    ['a threshold of 0', { ...LOCAL, threshold: 0 }],
    ['a threshold above the number of operators', { ...LOCAL, threshold: 6 }],
    ['a threshold that is no whole number', { ...LOCAL, threshold: 2.5 }],
    ['a threshold as text', { ...LOCAL, threshold: '3' }],
    ['an operator that is no object', { threshold: 1, operators: [null] }],
    ['a negative id', { threshold: 1, operators: [{ ...operator(0), id: -1 }] }],
    ['an id that is no whole number', { threshold: 1, operators: [{ ...operator(0), id: 0.5 }] }],
    ['an id as text', { threshold: 1, operators: [{ ...operator(0), id: '0' }] }],
    ['an identifier of 31 bytes', { threshold: 1, operators: [{ ...operator(0), identifier: '00'.repeat(31) }] }],
    ['an identifier in upper case', { threshold: 1, operators: [{ ...operator(0), identifier: 'AB'.repeat(32) }] }],
    ['an identifier that is no text', { threshold: 1, operators: [{ ...operator(0), identifier: 1 }] }],
    [
      'a key that is no compressed public key',
      { threshold: 1, operators: [{ ...operator(0), identityPublicKey: '04'.repeat(33) }] },
    ],
    ['a key that is no text', { threshold: 1, operators: [{ ...operator(0), identityPublicKey: undefined }] }],
    ['an id twice', { threshold: 1, operators: [operator(0), { ...operator(1), id: 0 }] }],
    [
      'an identifier twice',
      { threshold: 1, operators: [operator(0), { ...operator(1), identifier: operator(0).identifier }] },
    ],
    [
      'a key twice',
      { threshold: 1, operators: [operator(0), { ...operator(1), identityPublicKey: operator(0).identityPublicKey }] },
    ],
  ])('are refused when malformed: %s', (_label, named) => {
    expect(codeOf(() => checkSparkLocalOperators(named, 'regtest', { env: 'loc' }))).toBe('invalid-network');
    expect(
      codeOf(() => sparkLocalOperatorsOf({ sparkNetwork: 'regtest', sparkLocalOperators: named }, { env: 'loc' })),
    ).toBe('invalid-network');
  });
});

describe('SparkDeviceSession with the operators of a local network', () => {
  const build = (options: Record<string, unknown>) =>
    new SparkDeviceSession({
      enabled: true,
      api: fakeWalletApi(),
      ...options,
    });

  it('starts with them in a local build on regtest', () => {
    const local = sparkLocalOperatorsOf({ sparkNetwork: 'regtest', sparkLocalOperators: LOCAL }, { env: 'loc' });
    expect(build({ network: 'regtest', env: 'loc', localOperators: local }).network).toBe('regtest');
  });

  it.each([
    ['a DEV build', { network: 'regtest', env: 'dev' }],
    ['a STG build', { network: 'regtest', env: 'stg' }],
    ['mainnet in a local build', { network: 'mainnet', env: 'loc' }],
    ['a PRD build', { network: 'mainnet', env: 'prd' }],
    ['no environment', {}],
  ])('does not start with operators named by a server in %s', (_label, options) => {
    expect(codeOf(() => build({ ...options, localOperators: LOCAL }))).toBe('network-not-allowed');
  });

  it('does not start with a malformed set', () => {
    expect(
      codeOf(() => build({ network: 'regtest', env: 'loc', localOperators: { threshold: 9, operators: [] } })),
    ).toBe('invalid-network');
  });
});

describe('SparkDeviceSession on a local network answers a claim only for the operators of that network', () => {
  let nextId = 0;

  function prepareClaim(operatorRecipients: unknown, threshold: number): WalletSparkSignRequest {
    nextId++;
    return withRequestContext({
      id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
      job: 'claim',
      jobRef: null,
      signer: 'spark',
      method: 'prepareClaim',
      request: { args: [claimRequest(TRANSFER_ID, { operatorRecipients, threshold })] },
      createdAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + 60_000).toISOString(),
    });
  }

  async function run(localOperators: SparkOperatorSet | undefined, requests: WalletSparkSignRequest[]) {
    const api = fakeWalletApi();
    const signers = fakeSigners();
    const queue = [requests];
    api.sparkSignRequests.mockImplementation(() => {
      const next = queue.shift();
      return next ? Promise.resolve({ requests: next }) : new Promise(() => undefined);
    });
    const session = new SparkDeviceSession({
      enabled: true,
      api,
      loader: fakeLoader(fakeModule(signers)),
      environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
      token: 'tok',
      accountId: FAKE_ACCOUNT_ID,
      network: 'regtest',
      env: 'loc',
      localOperators,
    });
    await session.connect(katKeys());
    for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
    await session.disconnect();
    return {
      prepared: signers.sparkSigner.prepareClaim.mock.calls.length,
      answered: api.sparkAnswerSignRequest.mock.calls.map(([id]) => id as string),
      refused: api.sparkRefuseSignRequest.mock.calls.map(([id, body]) => [id, (body as { code: string }).code]),
    };
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('answers the operators wallet-api named for the local network, and no longer the pinned ones', async () => {
    const local = checkSparkLocalOperators(LOCAL, 'regtest', { env: 'loc' }) as SparkOperatorSet;
    const toLocal = prepareClaim(localRecipients, 3);
    const toPinned = prepareClaim(OPERATOR_RECIPIENTS, 2);
    const localKeysPinnedThreshold = prepareClaim(localRecipients, 2);

    const outcome = await run(local, [toLocal, toPinned, localKeysPinnedThreshold]);

    expect(outcome.answered).toEqual([toLocal.id]);
    expect(outcome.refused).toEqual([
      [toPinned.id, 'policy'],
      [localKeysPinnedThreshold.id, 'policy'],
    ]);
    expect(outcome.prepared).toBe(1);
  });

  it('keeps the pinned operators without the field: a local network is then refused', async () => {
    const toLocal = prepareClaim(localRecipients, 3);
    const toPinned = prepareClaim(OPERATOR_RECIPIENTS, 2);

    const outcome = await run(undefined, [toLocal, toPinned]);

    expect(outcome.answered).toEqual([toPinned.id]);
    expect(outcome.refused).toEqual([[toLocal.id, 'policy']]);
  });
});
