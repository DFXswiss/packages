import type {
  WalletApi,
  WalletSparkCreateReceiveRequest,
  WalletSparkLightningAddress,
  WalletSparkPayments,
  WalletSparkPaymentsQuery,
  WalletSparkReceive,
  WalletSparkRefusalCode,
  WalletSparkSend,
  WalletSparkSignRequest,
  WalletSparkState,
} from '@dfx.swiss/core';
import type { WalletEnv } from '../../config/environment';
import type { KeyRing } from '../../derivation/keyring';
import { bytesToHex } from '../../util/bytes';
import { Emitter } from '../../util/emitter';
import { WalletError } from '../../util/errors';
import { browserEnvironment, SparkEnvironment, sparkRetryDelay } from '../environment';
import { LIGHTNING_ADDRESS_DOMAINS, lightningAddressName, lightningAddressOf } from '../lightning-address';
import type { SdkUnsignedTransferPackage } from '../sdk-types';
import { decodeSparkJson, encodeSparkJson } from './spark-codec';
import { SparkDeviceSigner, SparkSdkLoaderLike, SparkSignerKind } from './spark-device-signer';
import {
  checkSparkSend,
  confirmedAmountSats,
  parseSparkDestination,
  SparkDestination,
  SparkSendConfirmation,
  SparkSendMismatchError,
} from './spark-send-check';
import { decideSignRequest, LightningAddressBinding, StartedReceive } from './spark-sign-policy';

/** Long poll of `GET sign-requests`; wallet-api's maximum. */
export const SPARK_POLL_WAIT_SECONDS = 25;
/** Pause before a request held back while this device is still creating its receive or send is read again. */
export const SPARK_DEFER_MS = 250;
/** How long one read of the Lightning address row may take. */
export const SPARK_ADDRESS_READ_TIMEOUT_MS = 10_000;
/** Longest pause before a request of the job `address` is tried again after its row could not be read. */
export const SPARK_ADDRESS_RETRY_MAX_MS = 8_000;
/** Interval at which a receive or send request is read again while the sync service works on it. */
export const SPARK_REQUEST_POLL_MS = 1_000;
/** How long `receive` waits for the payment request. */
export const SPARK_RECEIVE_TIMEOUT_MS = 60_000;
/** How long `send` waits for the prepared package. */
export const SPARK_SEND_PREPARE_TIMEOUT_MS = 120_000;
/** Receives and sends of this device the policy remembers (the oldest is dropped first). */
export const SPARK_MAX_STARTED = 50;

export type SparkDeviceStatus = 'idle' | 'starting' | 'running' | 'paused' | 'retrying' | 'stopped';

/** Why the session stopped for good; a new `connect` is needed. */
export type SparkDeviceStopReason =
  | 'disabled'
  | 'locked'
  | 'identity-mismatch'
  | 'address-missing'
  | 'family-disabled'
  | 'unauthorized';

export interface SparkDeviceState {
  status: SparkDeviceStatus;
  /** Failed rounds in a row while `retrying`. */
  attempt: number;
  error?: SparkDeviceStopReason;
}

/** One answered sign request: signed, or refused with its code. Carries no argument and no result. */
export interface SparkSignOutcome {
  id: string;
  job: string;
  method: string;
  outcome: 'signed' | 'refused';
  code?: WalletSparkRefusalCode;
}

/**
 * The wallet's own Lightning address as this device shows it (wallet-api docs/lightning-address.md, section 6):
 * - `off`: no address domain is pinned for the environment, or wallet-api answers that the feature `lightningAddress`
 *   or the spark family is off;
 * - `pending`: the address is being set up; no name is shown before wallet-api answers it `registered`;
 * - `registered`: the address, only when it equals this device's own derivation (`lightningAddressOf`);
 * - `failed`: not available right now, with wallet-api's code of the last attempt, or `address-mismatch` when the
 *   registered address is not the device's own derivation.
 */
export type SparkLightningAddressState =
  | { status: 'off' }
  | { status: 'pending' }
  | { status: 'registered'; address: string }
  | { status: 'failed'; errorCode: string };

/** The code of a registered address that is not this device's own derivation. */
export const LIGHTNING_ADDRESS_MISMATCH = 'address-mismatch';

export interface SparkDeviceSessionEvents {
  state: SparkDeviceState;
  signRequest: SparkSignOutcome;
  /** The new state; `undefined` when `disconnect` (also the one inside `connect`) forgot the address. */
  lightningAddress: SparkLightningAddressState | undefined;
}

export interface SparkDeviceSessionOptions {
  /**
   * The Spark switch; anything but `true` is off. Pass `families.spark` of wallet-api's `GET /v1/wallet/config`.
   * While it is off, `connect` stops at once with `disabled`: nothing is loaded, the mnemonic is not read and no
   * request is sent.
   */
  enabled?: boolean;
  api: WalletApi;
  /** Wallet session token; default the token stored on `api`. */
  token?: string;
  /** Default: the shared loader of the real SDK. */
  loader?: SparkSdkLoaderLike;
  /** Default: `browserEnvironment()`. */
  environment?: SparkEnvironment;
  /**
   * The environment of the app build. Its address domain in `LIGHTNING_ADDRESS_DOMAINS` is the only domain for which
   * the device signs the register message of its Lightning address (job `address`) and shows the address; without an
   * environment, or for one without a domain, it signs none and the address is `off`.
   */
  env?: WalletEnv;
  random?: () => number;
  now?: () => number;
}

/** What `send` shows the user before it signs. */
export interface SparkPreparedSend {
  id: string;
  destination: SparkDestination;
  amountSat: number;
  feeSat: number;
  totalSat: number;
}

export interface SparkSendRequest {
  /** What the user pasted or scanned, read on the device (`parseSparkDestination`). */
  destination: string;
  /** Required unless the destination is a BOLT11 invoice with its own amount. */
  amountSats?: number;
  /** Most the user agreed to pay in total (amount plus fee). */
  maxTotalSats: number;
}

const STOP_CODES: Readonly<Record<string, SparkDeviceStopReason>> = {
  'keyring-wiped': 'locked',
  'spark-identity-mismatch': 'identity-mismatch',
  SparkIdentityMismatch: 'identity-mismatch',
  SparkAddressMissing: 'address-missing',
  WalletFamilyDisabled: 'family-disabled',
  SessionRequired: 'unauthorized',
  SessionInvalid: 'unauthorized',
};

/** wallet-api's answers that the Lightning address is switched off: the feature, or the spark family before it. */
const OFF_CODES = ['WalletFeatureDisabled', 'WalletFamilyDisabled'];

/** True when `answer` is one of the three answers of `WalletSparkLightningAddress`, with its field. */
function isLightningAddressRow(answer: unknown): answer is WalletSparkLightningAddress {
  const row = (answer ?? {}) as Record<string, unknown>;
  const filled = (value: unknown) => typeof value === 'string' && value !== '';
  if (row.status === 'pending') return row.id === undefined || filled(row.id);
  if (row.status === 'registered') return filled(row.address);
  return row.status === 'failed' && filled(row.errorCode);
}

/** A sign request that was closed meanwhile (answered elsewhere, expired, unknown): nothing to do. */
const CLOSED_CODES = ['SparkRequestExpired', 'SparkRequestClosed', 'SparkRequestNotFound'];

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > SPARK_MAX_STARTED) map.delete(map.keys().next().value as K);
}

function destinationText(destination: SparkDestination): string {
  return destination.kind === 'bolt11' ? destination.invoice : destination.address;
}

/**
 * The device's Spark session (wallet-api docs/spark-spike.md, step S3). The Breez SDK runs in the sync service of
 * wallet-api; this device only signs, and talks only to wallet-api. `connect` opens the device signer, announces the
 * session (`PUT session`), then long-polls the sign requests, decides each with `decideSignRequest`, signs or
 * refuses, and answers. It stops on `disconnect()`, when the key ring is wiped (lock), and pauses while the page is
 * hidden or offline; a stop or pause ends the session (`DELETE session`) and frees the signer. Errors back off from
 * 2 s to 60 s.
 */
export class SparkDeviceSession {
  private readonly emitter = new Emitter<SparkDeviceSessionEvents>();
  private readonly environment: SparkEnvironment;
  private readonly now: () => number;
  private current: SparkDeviceState = { status: 'idle', attempt: 0 };
  private generation = 0;
  private keys?: KeyRing;
  private signer?: SparkDeviceSigner;
  private sessionOpen = false;
  private unsubscribe?: () => void;
  private wake?: () => void;
  private creating = 0;
  private readonly receives = new Map<string, StartedReceive>();
  private readonly sends = new Map<string, true>();
  private address?: SparkLightningAddressState;
  /** Counts the calls of `lightningAddress()`, so only the newest one stores its answer. */
  private addressRead = 0;
  /** Failed reads of the row in a row for the job `address`; sets the pause before the next one. */
  private addressFailures = 0;

  constructor(private readonly options: SparkDeviceSessionOptions) {
    this.environment = options.environment ?? browserEnvironment();
    this.now = options.now ?? (() => Date.now());
  }

  /** State of the device session (not of the wallet; see `state()`). */
  get sessionState(): SparkDeviceState {
    return { ...this.current };
  }

  on<E extends keyof SparkDeviceSessionEvents>(
    event: E,
    listener: (payload: SparkDeviceSessionEvents[E]) => void,
  ): () => void {
    return this.emitter.on(event, listener);
  }

  /** Starts the session for `keys`; the newest `connect`/`disconnect` call wins. Returns once the loop runs. */
  async connect(keys: KeyRing): Promise<void> {
    await this.disconnect();
    const generation = ++this.generation;
    if (this.options.enabled !== true) {
      this.setState({ status: 'stopped', attempt: 0, error: 'disabled' });
      return;
    }
    this.keys = keys;
    this.unsubscribe = this.environment.subscribe(() => this.wakeUp());
    void this.run(generation);
  }

  /** Stops the loop, ends the session at wallet-api and frees the signer. */
  async disconnect(): Promise<void> {
    this.generation++;
    this.wakeUp();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.keys = undefined;
    // The address belongs to the identity of these keys; the next `connect` reads it again.
    this.addressFailures = 0;
    if (this.address) {
      this.address = undefined;
      this.emitter.emit('lightningAddress', undefined);
    }
    await this.release();
    this.setState({ status: 'idle', attempt: 0 });
  }

  // --- Helpers of the app ---------------------------------------------------------------------------------

  /** Balance and sync state of the Spark wallet, as the sync service keeps it in wallet-api's database. */
  state(): Promise<WalletSparkState> {
    return this.options.api.sparkState(this.options.token);
  }

  payments(query: WalletSparkPaymentsQuery = {}): Promise<WalletSparkPayments> {
    return this.options.api.sparkPayments(query, this.options.token);
  }

  /** The Lightning address last read by `lightningAddress()`; `undefined` before the first read. */
  get lightningAddressState(): SparkLightningAddressState | undefined {
    return this.address && { ...this.address };
  }

  /**
   * Reads the wallet's own Lightning address from wallet-api and checks it against this device's derivation from its
   * identity key and the environment's pinned domain (wallet-api docs/lightning-address.md, sections 5 and 6). Never
   * answers a name the device computed itself before wallet-api answers it `registered`, and never a registered
   * address that differs from that derivation. Keeps the result (`lightningAddressState`) and emits
   * `lightningAddress` when it changed. Throws `spark-timeout` when wallet-api does not answer in time and
   * `spark-answer-invalid` when its answer cannot be read. Needs the key ring of `connect`; the same for a PRF and a
   * password session.
   */
  async lightningAddress(): Promise<SparkLightningAddressState> {
    const keys = this.keys;
    const notRunning = () => new WalletError('spark-session-not-running', 'The Spark session is not running');
    if (!keys) throw notRunning();
    const read = ++this.addressRead;
    const domain = this.lightningAddressDomain();
    if (!domain) return this.setAddress({ status: 'off' });
    const generation = this.generation;
    let row: WalletSparkLightningAddress | undefined;
    try {
      row = await this.readAddressRow();
    } catch (error) {
      // A `disconnect` or `connect` while the answer was on its way: it belongs to the keys of before.
      if (generation !== this.generation) throw notRunning();
      throw error;
    }
    // The same for an answer: it belongs to the keys of before, never kept.
    if (generation !== this.generation) throw notRunning();
    // Only the newest read keeps its answer: an older one that arrives later is answered but never stored.
    const keep = (next: SparkLightningAddressState) => (read === this.addressRead ? this.setAddress(next) : next);
    if (!row) return keep({ status: 'off' });
    if (row.status === 'registered') {
      const own = lightningAddressOf(domain, bytesToHex(keys.sparkIdentity().publicKey));
      return keep(
        row.address === own
          ? { status: 'registered', address: own }
          : { status: 'failed', errorCode: LIGHTNING_ADDRESS_MISMATCH },
      );
    }
    if (row.status === 'failed') return keep({ status: 'failed', errorCode: row.errorCode });
    return keep({ status: 'pending' });
  }

  private lightningAddressDomain(): string | null {
    const env = this.options.env;
    return env === undefined ? null : LIGHTNING_ADDRESS_DOMAINS[env];
  }

  private setAddress(next: SparkLightningAddressState): SparkLightningAddressState {
    const previous = this.address;
    this.address = next;
    if (JSON.stringify(previous) !== JSON.stringify(next)) this.emitter.emit('lightningAddress', { ...next });
    return { ...next };
  }

  /**
   * wallet-api's answer about the address, `undefined` when it is switched off there. Every other error is thrown,
   * `spark-timeout` when no answer came within `SPARK_ADDRESS_READ_TIMEOUT_MS` (a later answer is ignored), and
   * `spark-answer-invalid` for an answer that is none of the known ones, as the `undefined` of a body that is no JSON.
   */
  private async readAddressRow(): Promise<WalletSparkLightningAddress | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new WalletError('spark-timeout', 'The Lightning address was not answered in time')),
        SPARK_ADDRESS_READ_TIMEOUT_MS,
      );
    });
    let answer: unknown;
    try {
      answer = await Promise.race([this.options.api.sparkLightningAddress(this.options.token), late]);
    } catch (error) {
      if (OFF_CODES.includes(codeOf(error) as string)) return undefined;
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (!isLightningAddressRow(answer)) {
      throw new WalletError('spark-answer-invalid', 'The answer about the Lightning address cannot be read');
    }
    return answer;
  }

  /**
   * The row a sign request of the job `address` may be bound to: the one wallet-api answers `pending` with its `id`,
   * with the environment's domain and the name this device derives from its own identity. `undefined` (every request
   * of the job is refused) without a domain, without such a row, or while the address is switched off at wallet-api.
   * Throws when the row could not be read: that says nothing about the row, so the request is not refused for it.
   */
  private async addressBinding(signer: SparkDeviceSigner): Promise<LightningAddressBinding | undefined> {
    const domain = this.lightningAddressDomain();
    if (!domain) return undefined;
    const row = await this.readAddressRow();
    if (row?.status !== 'pending' || row.id === undefined) return undefined;
    return { id: row.id, domain, name: lightningAddressName(domain, signer.identityPublicKey) };
  }

  /**
   * Starts a receive the user asked for on this device and waits for its payment request. Only receives started here
   * get the signatures they need (`prepareLightningReceive`, `signSparkInvoice`).
   */
  async receive(
    request: WalletSparkCreateReceiveRequest,
    options: { timeoutMs?: number } = {},
  ): Promise<WalletSparkReceive> {
    this.requireRunning();
    const deadline = this.now() + (options.timeoutMs ?? SPARK_RECEIVE_TIMEOUT_MS);
    let row = await this.creatingRequest(async () => {
      const created = await this.options.api.sparkCreateReceive(request, this.options.token);
      remember(this.receives, created.id, { method: request.method });
      return created;
    });
    while (row.status === 'requested') {
      if (this.now() >= deadline) throw new WalletError('spark-timeout', 'The receive did not become ready in time');
      await wait(SPARK_REQUEST_POLL_MS);
      row = await this.options.api.sparkReceive(row.id, this.options.token);
    }
    if (row.status !== 'ready') throw new WalletError('spark-receive-failed', 'The receive could not be created');
    return row;
  }

  /**
   * Sends to a destination the user confirmed on this device: creates the send, waits until the sync service has
   * prepared it, checks the package against the confirmation (`checkSparkSend`), lets the user confirm amount and
   * fee, signs the transfer and posts the signature. Nothing is signed when a check fails or the user declines; a
   * prepared send that is not signed is refused at wallet-api (`POST send/:id/refusal`), so it is closed at once.
   */
  async send(
    request: SparkSendRequest,
    confirm: (prepared: SparkPreparedSend) => boolean | Promise<boolean>,
    options: { timeoutMs?: number } = {},
  ): Promise<WalletSparkSend> {
    this.requireRunning();
    const destination = parseSparkDestination(request.destination);
    const confirmation: SparkSendConfirmation = {
      destination,
      amountSats: request.amountSats,
      maxTotalSats: request.maxTotalSats,
    };
    const amountSats = confirmedAmountSats(confirmation);
    if (
      amountSats === undefined ||
      !Number.isSafeInteger(amountSats) ||
      amountSats <= 0 ||
      !Number.isSafeInteger(request.maxTotalSats) ||
      request.maxTotalSats < amountSats
    ) {
      throw new WalletError('spark-amount-invalid', 'Amount and maximum must be whole sats, the maximum not below');
    }
    const ownAmount = destination.kind === 'bolt11' && destination.amountSats !== undefined;
    const deadline = this.now() + (options.timeoutMs ?? SPARK_SEND_PREPARE_TIMEOUT_MS);

    let row = await this.creatingRequest(async () => {
      const created = await this.options.api.sparkCreateSend(
        { destination: destinationText(destination), ...(ownAmount ? {} : { amountSats }) },
        this.options.token,
      );
      remember(this.sends, created.id, true);
      return created;
    });
    let signedTransfer = false;
    try {
      while (row.status === 'requested') {
        if (this.now() >= deadline) throw new WalletError('spark-timeout', 'The send was not prepared in time');
        await wait(SPARK_REQUEST_POLL_MS);
        row = await this.options.api.sparkSend(row.id, this.options.token);
      }
      if (row.status !== 'prepared') throw new WalletError('spark-send-failed', 'The send could not be prepared');

      const prepared = { ...row, package: decodeSparkJson(row.package) };
      checkSparkSend(prepared, confirmation, { now: this.now() });
      const pkg = prepared.package as Extract<SdkUnsignedTransferPackage, { type: 'transfer' }>;
      const accepted = await confirm({
        id: row.id,
        destination,
        amountSat: pkg.amountSat,
        feeSat: pkg.feeSat,
        totalSat: pkg.amountSat + pkg.feeSat,
      });
      if (accepted !== true) throw new WalletError('spark-send-declined', 'The user declined the send');
      // Checked again: the user may have taken long enough for the package to expire.
      const transfer = checkSparkSend(prepared, confirmation, { now: this.now() });
      const signed = await this.requireRunning().prepareTransfer(transfer);
      signedTransfer = true;
      return await this.options.api.sparkSignSend(
        row.id,
        { signature: { type: 'transfer', signed: encodeSparkJson(signed) } },
        this.options.token,
      );
    } catch (error) {
      // Nothing more is signed for a send that failed its check, was declined or could not be signed. A send whose
      // transfer is signed stays bound even if posting the signature failed: wallet-api may have stored it.
      if (!signedTransfer) {
        this.sends.delete(row.id);
        // A prepared send this device will not sign is closed at once, so it does not count as open until it expires.
        if (row.status === 'prepared') await this.refuseSend(row.id, error);
      }
      throw error;
    }
  }

  /** Closes a prepared send as refused (best effort: wallet-api expires it anyway). */
  private async refuseSend(id: string, error: unknown): Promise<void> {
    const code: WalletSparkRefusalCode =
      error instanceof SparkSendMismatchError
        ? 'policy'
        : codeOf(error) === 'spark-send-declined'
          ? 'user-declined'
          : 'invalid-request';
    await this.options.api.sparkRefuseSend(id, { code }, this.options.token).catch(() => undefined);
  }

  // --- Loop -----------------------------------------------------------------------------------------------

  private async run(generation: number): Promise<void> {
    const alive = () => generation === this.generation;
    const keys = this.keys as KeyRing;
    let attempt = 0;
    while (alive()) {
      if (keys.wiped) return this.stop(generation, 'locked');
      if (!this.environment.visible() || !this.environment.online()) {
        await this.release();
        if (!alive()) return;
        this.setState({ status: 'paused', attempt: 0 });
        await this.sleep();
        continue;
      }
      try {
        let signer = this.signer;
        if (!signer) {
          this.setState({ status: attempt ? 'retrying' : 'starting', attempt });
          const opened = await SparkDeviceSigner.open({ enabled: true, keys, loader: this.options.loader });
          if (!alive()) {
            opened.close();
            return;
          }
          this.signer = signer = opened;
        }
        if (!this.sessionOpen) {
          await this.options.api.sparkStartSession({ identityPublicKey: signer.identityPublicKey }, this.options.token);
          if (!alive()) {
            // `disconnect` ran while the session was being announced: end it again.
            await this.options.api.sparkEndSession(this.options.token).catch(() => undefined);
            return;
          }
          this.sessionOpen = true;
        }
        this.setState({ status: 'running', attempt: 0 });
        const { requests } = await this.options.api.sparkSignRequests(SPARK_POLL_WAIT_SECONDS, this.options.token);
        let pause = 0;
        for (const request of requests) {
          if (!alive()) return;
          if (keys.wiped) {
            await this.answer(request, { refuse: 'locked' });
            continue;
          }
          pause = Math.max(pause, await this.handle(request, signer));
        }
        attempt = 0;
        // Ended during the last request: a sleep now would overlap the one of the next loop and take its wake-up.
        if (!alive()) return;
        if (pause) await this.sleep(pause);
      } catch (error) {
        if (!alive()) return;
        const stop = STOP_CODES[codeOf(error) as string];
        if (stop) return this.stop(generation, stop);
        attempt++;
        this.sessionOpen = false;
        // An ended session (e.g. not seen for a minute) is announced again at once, the first time.
        if (attempt === 1 && codeOf(error) === 'SparkSessionRequired') continue;
        this.setState({ status: 'retrying', attempt });
        await this.sleep(sparkRetryDelay(attempt, this.options.random));
      }
    }
  }

  /**
   * Decides, signs or refuses one request. Returns 0, or the pause in ms before the requests are read again when it was
   * held back: for a receive or send being created, or because the row of the job `address` could not be read.
   */
  private async handle(request: WalletSparkSignRequest, signer: SparkDeviceSigner): Promise<number> {
    const expired = () => Date.parse(request.expiresAt) <= this.now();
    if (expired()) return 0; // wallet-api refuses a late answer anyway
    const envelope = request.request;
    let args: unknown;
    try {
      if (!isRecord(envelope) || !Array.isArray(envelope.args)) throw new Error('no args');
      args = decodeSparkJson(envelope.args);
    } catch {
      await this.answer(request, { refuse: 'invalid-request' });
      return 0;
    }
    let lightningAddress: LightningAddressBinding | undefined;
    if (request.job === 'address') {
      const generation = this.generation;
      let unread = false;
      try {
        lightningAddress = await this.addressBinding(signer);
      } catch {
        unread = true;
      }
      // `disconnect` or a new `connect` while the row was read: nothing is answered after it, as in the loop.
      if (generation !== this.generation) return 0;
      // A lock while the row was read wipes the key ring, not the signer: refused as in the loop, nothing signed.
      if ((this.keys as KeyRing).wiped) {
        await this.answer(request, { refuse: 'locked' });
        return 0;
      }
      if (expired()) return 0;
      this.addressFailures = unread ? this.addressFailures + 1 : 0;
      // Held back until the row can be read or the request expires; the cap keeps the other jobs going meanwhile.
      if (unread) {
        return Math.min(sparkRetryDelay(this.addressFailures, this.options.random), SPARK_ADDRESS_RETRY_MAX_MS);
      }
    }
    const decision = decideSignRequest(
      { job: request.job, jobRef: request.jobRef, signer: request.signer, method: request.method, args },
      { receives: this.receives, sends: this.sends, lightningAddress, now: this.now() },
    );
    if (!decision.allow) {
      if (decision.reason === 'unbound-job' && this.creating > 0) return SPARK_DEFER_MS;
      await this.answer(request, { refuse: decision.code });
      return 0;
    }
    let answer: unknown;
    try {
      const result = await signer.call(request.signer as SparkSignerKind, request.method, args as unknown[]);
      if (signer.closed) throw new WalletError('spark-signer-closed', 'The Spark signer was closed meanwhile');
      answer = encodeSparkJson(result);
    } catch (error) {
      // Closed by `disconnect` or a pause meanwhile: the loop ends or pauses, nothing is answered.
      if (codeOf(error) === 'spark-signer-closed') throw error;
      await this.answer(request, { refuse: 'invalid-request' });
      return 0;
    }
    await this.answer(request, { answer });
    return 0;
  }

  private async answer(
    request: WalletSparkSignRequest,
    result: { answer: unknown } | { refuse: WalletSparkRefusalCode },
  ): Promise<void> {
    const { api, token } = this.options;
    try {
      if ('refuse' in result) await api.sparkRefuseSignRequest(request.id, { code: result.refuse }, token);
      else await api.sparkAnswerSignRequest(request.id, { answer: result.answer }, token);
    } catch (error) {
      if (!CLOSED_CODES.includes(codeOf(error) as string)) throw error;
    }
    this.emitter.emit('signRequest', {
      id: request.id,
      job: request.job,
      method: request.method,
      ...('refuse' in result ? { outcome: 'refused', code: result.refuse } : { outcome: 'signed' }),
    } as SparkSignOutcome);
  }

  private async creatingRequest<T>(create: () => Promise<T>): Promise<T> {
    this.creating++;
    try {
      return await create();
    } finally {
      this.creating--;
    }
  }

  private requireRunning(): SparkDeviceSigner {
    if (this.current.status !== 'running' || !this.signer || this.signer.closed) {
      throw new WalletError('spark-session-not-running', 'The Spark session is not running');
    }
    return this.signer;
  }

  private async stop(generation: number, error: SparkDeviceStopReason): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.release();
    if (generation !== this.generation) return;
    this.setState({ status: 'stopped', attempt: 0, error });
  }

  /** Frees the signer and ends the session at wallet-api (best effort); also used when pausing. */
  private async release(): Promise<void> {
    const signer = this.signer;
    this.signer = undefined;
    signer?.close();
    if (this.sessionOpen) {
      this.sessionOpen = false;
      await this.options.api.sparkEndSession(this.options.token).catch(() => undefined);
    }
  }

  private sleep(ms = Infinity): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Only one sleep runs at a time: the loop sleeps in turn, and a new loop starts after `disconnect` woke the old.
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      if (Number.isFinite(ms)) timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  private wakeUp(): void {
    this.wake?.();
  }

  private setState(next: SparkDeviceState): void {
    const same =
      next.status === this.current.status && next.attempt === this.current.attempt && next.error === this.current.error;
    if (same) return;
    this.current = next;
    this.emitter.emit('state', { ...next });
  }
}
