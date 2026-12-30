import type { WalletSparkReceive, WalletSparkSend, WalletSparkSignRequest } from '@dfx.swiss/core';
import { fixture } from '../spark-regtest-vectors';
import { KeyRing } from '../../derivation/keyring';
import {
  buildSparkRefunds,
  sparkClaimSequences,
  SparkDeviceSession,
  sparkHtlcScript,
  sparkKeyScript,
  sparkTransferSequences,
  SPARK_SSP_IDENTITY_PUBLIC_KEY,
} from '../../index';
import type { SparkRefundSequences, SparkRefundVariant } from '../../index';
import type { SparkDeviceSessionOptions } from '../../index';
import type { SdkExternalSigners } from '../../spark/sdk-types';
import { BOLT11_DONATION, invoiceFor } from './bolt11-vectors';
import {
  apiError,
  claimLeaf,
  claimRequest,
  contextOf,
  FAKE_ACCOUNT_ID,
  FAKE_PAYMENT_HASH,
  KAT_IDENTITY,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  leafData,
  OPERATOR_RECIPIENTS,
  OPERATOR_THRESHOLD,
  ownLeafKey,
  withSignContext,
} from './fake-signers';

/**
 * A running `SparkDeviceSession` for tests in which wallet-api is the party under suspicion: the session, its policy
 * and its rules are the real ones, wallet-api is a fake the test scripts, and the SDK's signer is a fake that records
 * what it was asked to sign (or the real one, when the test passes a loader).
 */

export const NOW = Date.parse('2026-12-01T12:00:00.000Z');
/** The wallet of another vector: the receiver of the sends, and the second key ring. */
export const OTHER = fixture.vectors[1];
export const RECEIVER = OTHER.spark;
export const SSP = Array.from(Buffer.from(SPARK_SSP_IDENTITY_PUBLIC_KEY, 'hex'));
export const RECEIVER_KEY = Array.from(Buffer.from(RECEIVER.identityPublicKey, 'hex'));
export const TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';

export type Job = { job: string; jobRef: string | null };
export const SESSION: Job = { job: 'session', jobRef: null };
export const CLAIM: Job = { job: 'claim', jobRef: null };
export const sendJob = (id: string): Job => ({ job: 'send', jobRef: id });
export const receiveJob = (id: string): Job => ({ job: 'receive', jobRef: id });

export const REFUSED = 'refused: policy';

/** The ring of {@link OTHER}, derived once per test file like `katKeys`; never handed out, never wiped. */
let otherBase: KeyRing | undefined;

/** The second key ring: another wallet on the same device (a fresh ring of its own each time, as `katKeys`). */
export function otherKeys(): KeyRing {
  otherBase ??= KeyRing.fromMnemonic(OTHER.mnemonic, { bitcoinNetwork: 'mainnet' });
  return otherBase.forBitcoinNetwork('mainnet');
}

let nextId = 0;

export function signRequest(change: Partial<WalletSparkSignRequest>): WalletSparkSignRequest {
  nextId++;
  return {
    id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
    job: 'claim',
    jobRef: null,
    signer: 'spark',
    method: 'signFrost',
    request: { args: [] },
    createdAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...change,
  };
}

/** The event loop's own `setImmediate`, taken before a test replaces the timers. */
const realSetImmediate = setImmediate;

/**
 * Lets everything that is due run: the fake timers, and one turn of the real event loop for a signer that computes
 * outside of them (the SDK's own signer).
 */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await jest.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => realSetImmediate(resolve));
  }
}

export interface SendShape {
  id: string;
  clientRequestId: string;
  amountSat?: number;
  feeSat?: number;
  /** The receiver of the transfer; default the identity inside the confirmed address. */
  receiverPublicKey?: number[];
  transferId?: string;
  /** The Spark address the send goes to; default the mainnet address of {@link RECEIVER}. */
  address?: string;
}

/**
 * A prepared Spark-address send to {@link RECEIVER} whose package gives away `leaves`: by default 1005 sats without a
 * fee, as SDK 0.28.3 builds every package to a Spark address (`build_spark_package`).
 */
export function preparedSend(
  send: SendShape,
  leaves: unknown[],
  change: Partial<WalletSparkSend> = {},
): WalletSparkSend {
  const amountSat = send.amountSat ?? 1005;
  const feeSat = send.feeSat ?? 0;
  const pkg = {
    type: 'transfer',
    prepareTransfer: {
      transferId: send.transferId ?? 't',
      receiverPublicKey: send.receiverPublicKey ?? RECEIVER_KEY,
      leaves,
      operatorRecipients: OPERATOR_RECIPIENTS,
      threshold: OPERATOR_THRESHOLD,
    },
    amountSat,
    feeSat,
    target: { type: 'spark', address: send.address ?? RECEIVER.address },
  };
  const row: WalletSparkSend = {
    id: send.id,
    destination: send.address ?? RECEIVER.address,
    kind: 'sparkAddress',
    invoiceExpiresAt: null,
    amountSats: amountSat,
    amountFiat: null,
    rate: null,
    clientRequestId: send.clientRequestId,
    status: 'prepared',
    package: pkg,
    amountSat,
    feeSat,
    target: pkg.target,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(NOW).toISOString(),
    preparedAt: null,
    signedAt: null,
    publishedAt: null,
    expiresAt: new Date(NOW + 600_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    dfxSwap: null,
  };
  // The sync service hands the sign context of the package over with it: the leaves and their values.
  return { ...withSignContext(row), ...change };
}

/**
 * `row` ({@link preparedSend} or {@link swapSend}) as a payment of the amount-less invoice {@link BOLT11_DONATION}: a
 * Lightning payment, whose fee the service provider takes. Give the send `receiverPublicKey: SSP`.
 */
export function asLightning(row: WalletSparkSend): WalletSparkSend {
  const invoice = { destination: BOLT11_DONATION, kind: 'bolt11' as const };
  if (!row.package) return { ...row, ...invoice };
  const target = { type: 'lightning', bolt11: BOLT11_DONATION };
  return { ...row, ...invoice, target, package: { ...(row.package as object), target } };
}

/**
 * A prepared send to {@link RECEIVER} that waits for its leaf swap, as wallet-api answers it: no package, no sign
 * context, the amount and the fee of the payment, and `swap.sats`, the value of the leaves the swap gives to the
 * service provider. `confirmedAt` is set once the device told wallet-api that the user confirmed it.
 */
export function swapSend(
  send: SendShape,
  swapSats: number,
  change: Partial<WalletSparkSend> = {},
  confirmedAt: string | null = null,
): WalletSparkSend {
  const row = preparedSend(send, []);
  return {
    ...row,
    package: null,
    signContext: null,
    target: null,
    swap: { sats: swapSats, confirmedAt },
    ...change,
  };
}

/** The time wallet-api stores for the confirmation of a leaf swap in these tests. */
export const SWAP_CONFIRMED_AT = new Date(NOW + 1_000).toISOString();

/**
 * The FROST job the sync service asks for one refund of the made-up leaf `leafId` (`leafData`), with the hash of the
 * refund that pays what the `purpose` says: a `send` the receiver {@link RECEIVER}, a `swap` the pinned service
 * provider of mainnet, a `claim` the wallet's own key of the leaf; `receiver` names another key. `leaf` replaces the
 * data of the leaf, `change` fields of the job.
 */
export function refundJob(
  purpose: 'send' | 'swap' | 'claim',
  leafId: string,
  options: {
    variant?: SparkRefundVariant;
    value?: number;
    receiver?: string;
    /** The payment hash of a Lightning send (hex): the refund is the HTLC of it, between the SSP and this wallet. */
    paymentHash?: string;
    leaf?: Record<string, unknown>;
    change?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  const leaf = (options.leaf ?? leafData(leafId, options.value)) as {
    nodeTx: string;
    directTx?: string;
    refundSequence: number;
    verifyingKey: string;
  };
  const paid =
    options.receiver ??
    { send: RECEIVER.identityPublicKey, swap: SPARK_SSP_IDENTITY_PUBLIC_KEY, claim: ownLeafKey(leafId) }[purpose];
  const htlc = options.paymentHash !== undefined;
  const sequences =
    purpose === 'claim' ? sparkClaimSequences(leaf.refundSequence) : sparkTransferSequences(leaf.refundSequence, htlc);
  const script =
    options.paymentHash === undefined
      ? sparkKeyScript(Buffer.from(paid, 'hex'))
      : sparkHtlcScript(
          Buffer.from(options.paymentHash, 'hex'),
          Buffer.from(options.receiver ?? SPARK_SSP_IDENTITY_PUBLIC_KEY, 'hex'),
          Buffer.from(KAT_IDENTITY, 'hex'),
        );
  const refunds = buildSparkRefunds({
    nodeTx: Buffer.from(leaf.nodeTx, 'hex'),
    ...(leaf.directTx === undefined ? {} : { directTx: Buffer.from(leaf.directTx, 'hex') }),
    sequences: sequences as SparkRefundSequences,
    script,
  });
  const refund = refunds.find((item) => item.variant === (options.variant ?? 'cpfp'));
  return {
    derivation: { type: 'signingLeaf', leafId: { id: leafId } },
    sighash: Array.from((refund as { sighash: Uint8Array }).sighash),
    verifyingKey: Array.from(Buffer.from(leaf.verifyingKey, 'hex')),
    operatorCommitments: [],
    adaptorV2: false,
    ...options.change,
  };
}

export const SEND_1: SendShape = { id: 's-1', clientRequestId: '0193002d-0000-7000-8000-0000000000a1' };
export const SEND_2: SendShape = { id: 's-2', clientRequestId: '0193002d-0000-7000-8000-0000000000a2' };

export function receiveRow(id: string, change: Partial<WalletSparkReceive> = {}): WalletSparkReceive {
  return {
    id,
    method: 'bolt11',
    amountSats: 1000,
    description: null,
    status: 'ready',
    // The invoice of the payment hash the device's own signer made for the receive, of 1000 sats.
    paymentRequest: invoiceFor(FAKE_PAYMENT_HASH),
    feeSats: 0,
    errorCode: null,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...change,
  } as WalletSparkReceive;
}

function environment() {
  const state = { visible: true };
  const listeners = new Set<() => void>();
  return {
    visible: () => state.visible,
    online: () => true,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    show(visible: boolean) {
      state.visible = visible;
      listeners.forEach((listener) => listener());
    },
  };
}

export type FakeSigners = ReturnType<typeof fakeSigners>;

export interface HarnessOptions {
  /** Options of the session, e.g. a loader of the real SDK. */
  session?: Partial<SparkDeviceSessionOptions>;
  /** The key ring the session connects with first; default the known-answer wallet. */
  keys?: KeyRing;
}

/**
 * Starts a session for the known-answer wallet. Its fake loader hands out one set of fake signers per mnemonic:
 * `signers` for the known-answer wallet, `otherSigners` for {@link otherKeys}.
 */
export async function startSession(options: HarnessOptions = {}) {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  const otherSigners = fakeSigners(OTHER.spark.identityPublicKey);
  const env = environment();
  const loader = {
    load: jest.fn(async () => ({
      defaultExternalSigners: jest.fn(
        (mnemonic: string): SdkExternalSigners => (mnemonic === OTHER.mnemonic ? otherSigners : signers),
      ),
    })),
  };
  let waiting: ((value: { requests: WalletSparkSignRequest[] }) => void)[] = [];
  let failing: ((error: unknown) => void)[] = [];
  api.sparkSignRequests.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        waiting.push(resolve);
        failing.push(reject);
      }),
  );
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader,
    environment: env,
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    random: () => 0,
    ...options.session,
  });
  await session.connect(options.keys ?? katKeys());
  await flush();

  /** Hands the session sign requests, as its long poll would, and lets it answer them. */
  const deliver = async (requests: WalletSparkSignRequest[]): Promise<void> => {
    await flush();
    const resolve = waiting[waiting.length - 1];
    waiting = [];
    failing = [];
    resolve({ requests });
    await flush();
  };
  /** What the device did with `request`: `signed`, or `refused: <code>`. */
  const outcome = (request: WalletSparkSignRequest): string => {
    const refused = api.sparkRefuseSignRequest.mock.calls.find(([id]) => id === request.id);
    if (refused) return `refused: ${(refused[1] as { code: string }).code}`;
    expect(api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).toContain(request.id);
    return 'signed';
  };
  /** The answer the device posted for `request` (still in the wire format), or `undefined` when it refused. */
  const answerOf = (request: WalletSparkSignRequest): unknown =>
    (api.sparkAnswerSignRequest.mock.calls.find(([id]) => id === request.id)?.[1] as { answer: unknown } | undefined)
      ?.answer;
  /** Hands the session one sign request and answers how the device decided: `signed` or `refused: <code>`. */
  const ask = async (job: Job, method: string, args: unknown[], context?: unknown): Promise<string> => {
    const request = signRequest({ ...job, method, request: { args, ...(context === undefined ? {} : { context }) } });
    await deliver([request]);
    return outcome(request);
  };
  /** The round of the long poll fails: the session is announced again, with the signer kept. */
  const failRound = async () => {
    await flush();
    const reject = failing[failing.length - 1];
    waiting = [];
    failing = [];
    reject(apiError('SparkSessionRequired', 409));
    await flush();
  };
  const frost = (job: Job, ...jobs: unknown[]) => ask(job, 'signFrost', [jobs]);
  /**
   * The sync service asks for the FROST shares of a renewal in `job`: the FROST jobs `jobs`, with the context of the
   * leaves `leaves` it renews (`request.context`, purpose `renew`).
   */
  const renew = (job: Job, leaves: unknown[], ...jobs: unknown[]) =>
    ask(job, 'signFrost', [jobs], { purpose: 'renew', leaves });
  const refund = (job: Job, leafId: string) => ask(job, 'signLeafRefundSpend', [{ id: leafId }, { $bytes: '0101' }]);
  /**
   * The sync service asks the device to prepare the claim of `leaves` in `job`. `context` is the sign context it
   * hands over; the default names these leaves, `null` leaves it out.
   */
  const claim = (
    job: Job,
    leaves: string[],
    transferId = TRANSFER,
    change: Record<string, unknown> = {},
    context?: unknown,
  ) => {
    const request = claimRequest(transferId, { leaves: leaves.map(claimLeaf), ...change });
    const own = contextOf('claim', request.leaves as unknown[]);
    return ask(job, 'prepareClaim', [request], context === null ? undefined : (context ?? own));
  };
  /**
   * The sync service asks the device to sign a transfer that gives `leaves` away in `job`, by default to the SSP: a
   * leaf swap. `context` is the sign context it hands over; the default names these leaves, `null` leaves it out.
   */
  const transfer = (job: Job, leaves: unknown[], change: Record<string, unknown> = {}, context?: unknown) =>
    ask(
      job,
      'prepareTransfer',
      [
        {
          transferId: 't',
          receiverPublicKey: SSP,
          leaves,
          operatorRecipients: OPERATOR_RECIPIENTS,
          threshold: OPERATOR_THRESHOLD,
          ...change,
        },
      ],
      context === null ? undefined : (context ?? contextOf('swap', leaves)),
    );
  /** The sync service asks for the preimage shares of the receive of `job`. */
  const lightningReceive = (job: Job) =>
    ask(job, 'prepareLightningReceive', [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: OPERATOR_THRESHOLD }]);
  /** Every call of a signer that signs, encrypts key shares or prepares a claim: `[method, first argument]`. */
  const signerCalls = (of: FakeSigners = signers): [string, unknown][] =>
    ['prepareTransfer', 'prepareClaim', 'signFrost', 'signLeafRefundSpend', 'signMessage', 'prepareLightningReceive']
      .flatMap((method) => of.sparkSigner[method].mock.calls.map((call): [string, unknown] => [method, call[0]]))
      .concat(
        of.sparkSigner.signSparkInvoice.mock.calls.map((call): [string, unknown] => ['signSparkInvoice', call[0]]),
      );
  /**
   * Starts a send of this device with `rows` as the answers of wallet-api: the first to `POST send`, the following to
   * each renewal. `decide` answers the user each time the device asks; the default never answers. Returns the calls
   * of `confirm` and the promise of the send, whose rejection is caught (read it with `ended`).
   */
  const openSend = async (
    rows: WalletSparkSend[],
    decide: (asked: number) => boolean | 'renew' | Promise<boolean | 'renew'> = () => new Promise(() => undefined),
  ) => {
    const [first, ...renewed] = rows;
    api.sparkCreateSend.mockResolvedValueOnce(first);
    for (const row of renewed) api.sparkRenewSend.mockResolvedValueOnce(row);
    const confirm = jest.fn((_prepared: unknown) => decide(confirm.mock.calls.length));
    const state: { error?: unknown; result?: unknown } = {};
    void session
      .send(
        {
          destination: first.destination,
          // The text the user scanned: the device pays only what it reads there (README "Scanned destination").
          scanned: first.destination,
          amountSats: first.amountSats as number,
          clientRequestId: first.clientRequestId as string,
        },
        confirm,
      )
      .then(
        (result) => (state.result = result),
        (error: unknown) => (state.error = error),
      );
    await flush();
    return { confirm, ended: state };
  };
  /** The sends whose leaf swap the user confirmed, as wallet-api answers them while the swap runs, by id. */
  const swapping = new Map<string, WalletSparkSend>();
  /**
   * Starts a send of this device that needs a leaf swap: `row` is what wallet-api answers to `POST send`
   * ({@link swapSend}). `decide` answers the user; the default says yes. After the yes the device calls the confirm
   * route, which answers the row as confirmed, and then waits for the package: a read of the send answers that the
   * swap still runs, until the test stores a package ({@link packageAfterSwap}).
   */
  const openSwap = async (
    row: WalletSparkSend,
    decide: (asked: number) => boolean | 'renew' | Promise<boolean | 'renew'> = () => true,
  ) => {
    swapping.set(row.id, { ...row, swap: { ...(row.swap as { sats: number }), confirmedAt: SWAP_CONFIRMED_AT } });
    api.sparkConfirmSend.mockImplementation(async (id: string) => swapping.get(id));
    api.sparkSend.mockImplementation(async (id: string) => swapping.get(id));
    return openSend([row], decide);
  };
  /** The sync service has stored `row` for a send whose swap ran: the device's next read of the send answers it. */
  const packageAfterSwap = async (row: WalletSparkSend): Promise<void> => {
    api.sparkSend.mockResolvedValueOnce(row);
    await jest.advanceTimersByTimeAsync(1_000);
    await flush();
  };
  /**
   * Runs a BOLT11 receive of this device to its invoice: `POST receive` answers a row `id` that is not ready, the
   * sync service asks the device for the preimage shares, and the next read answers the ready row (changed by
   * `change`). Returns the promise of `receive`; its rejection is caught, so read it with `await`.
   */
  const openReceive = async (id: string, change: Partial<WalletSparkReceive> = {}) => {
    api.sparkCreateReceive.mockResolvedValueOnce(receiveRow(id, { status: 'requested', paymentRequest: null }));
    const receiving = session.receive({ method: 'bolt11', amountSats: 1000 }).then(
      (row) => row,
      (error: unknown) => error as WalletSparkReceive,
    );
    await flush();
    await lightningReceive(receiveJob(id));
    api.sparkReceive.mockResolvedValueOnce(receiveRow(id, change));
    await jest.advanceTimersByTimeAsync(1_000);
    return receiving;
  };
  /** The long poll comes back without a request: the loop goes round once. */
  const idle = () => deliver([]);
  /** Ends the session and starts it again with `keys`. */
  const reconnect = async (keys: KeyRing) => {
    await session.disconnect();
    await session.connect(keys);
    await flush();
  };
  return {
    api,
    signers,
    otherSigners,
    session,
    env,
    loader,
    deliver,
    outcome,
    answerOf,
    ask,
    frost,
    renew,
    refund,
    claim,
    transfer,
    lightningReceive,
    signerCalls,
    openSend,
    openSwap,
    packageAfterSwap,
    openReceive,
    failRound,
    idle,
    reconnect,
  };
}

export function useFakeClock(): void {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    jest.useRealTimers();
  });
}
