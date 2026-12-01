import type { KeyRing } from '../derivation/keyring';
import { isDfxLoginText } from '../signing/login-text-guard';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { randomBytes } from '../util/random';
import type {
  BreezSdkInstance,
  BreezSdkModule,
  SdkAmount,
  SdkClaimDeferredReason,
  SdkDepositInfo,
  SdkEvent,
  SdkInputType,
  SdkLightningAddressInfo,
  SdkLnurlPayRequestDetails,
  SdkOnchainFeeQuote,
  SdkPayment,
  SdkPrepareLnurlPayResponse,
  SdkPrepareSendPaymentResponse,
} from './sdk-types';

/** Spark runs on mainnet in every DFX environment (D28). */
export const SPARK_SDK_NETWORK = 'mainnet' as const;

/** Prefix of the SDK's IndexedDB database; one database per network and Spark identity. */
export const SPARK_STORAGE_PREFIX = 'dfx-wallet-spark';

/** Default page size of the payment history. */
export const SPARK_HISTORY_LIMIT = 100;

/**
 * How long the SDK waits for a BOLT11 payment to complete before it returns it as `pending`. It stays below the
 * wallet's 30 s send deadline so that the SDK answers in time.
 */
export const SPARK_BOLT11_COMPLETION_TIMEOUT_SECS = 20;

const BITCOIN_NETWORK = 'bitcoin';
const LIGHTNING_USERNAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// ---------------------------------------------------------------------------------------------------------------
// Amounts

/** An SDK amount in whole sats as a safe integer; refuses negative, fractional and oversized values. */
export function toSats(amount: SdkAmount): number {
  if (typeof amount === 'bigint') {
    if (amount < BigInt(0) || amount > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidSdkAmount();
    return Number(amount);
  }
  if (!Number.isSafeInteger(amount) || amount < 0) throw invalidSdkAmount();
  return amount;
}

function invalidSdkAmount(): WalletError {
  return new WalletError('spark-invalid-amount', 'The SDK returned an amount that is not a whole number of sats');
}

function checkAmount(amountSats: unknown): number {
  if (typeof amountSats !== 'number' || !Number.isSafeInteger(amountSats) || amountSats <= 0) {
    throw new WalletError('spark-amount-invalid', 'The amount must be a positive whole number of sats');
  }
  return amountSats;
}

// ---------------------------------------------------------------------------------------------------------------
// Payments

export type WalletPaymentMethod = 'lightning' | 'spark' | 'deposit' | 'withdraw' | 'unknown';

/** A Bitcoin payment of the Spark wallet as the app shows it. Never carries a preimage. */
export interface WalletPayment {
  id: string;
  direction: 'send' | 'receive';
  status: 'completed' | 'pending' | 'failed';
  amountSats: number;
  feeSats: number;
  /** Milliseconds since the epoch. */
  timestamp: number;
  method: WalletPaymentMethod;
  description?: string;
  invoice?: string;
  paymentHash?: string;
  txId?: string;
  lightningAddress?: string;
}

const PAYMENT_METHODS: readonly WalletPaymentMethod[] = ['lightning', 'spark', 'deposit', 'withdraw'];

/**
 * Maps an SDK payment field by field. Token payments are not Bitcoin and map to `undefined`; the preimage of a
 * Lightning payment is never copied.
 */
export function toWalletPayment(payment: SdkPayment): WalletPayment | undefined {
  const details = payment.details;
  if (payment.method === 'token' || details?.type === 'token') return undefined;

  const method = (PAYMENT_METHODS as readonly string[]).includes(payment.method)
    ? (payment.method as WalletPaymentMethod)
    : details && (PAYMENT_METHODS as readonly string[]).includes(details.type)
      ? (details.type as WalletPaymentMethod)
      : 'unknown';

  const result: WalletPayment = {
    id: payment.id,
    direction: payment.paymentType === 'send' ? 'send' : 'receive',
    status: payment.status === 'completed' || payment.status === 'failed' ? payment.status : 'pending',
    amountSats: toSats(payment.amount),
    feeSats: toSats(payment.fees),
    timestamp: payment.timestamp * 1000,
    method,
  };

  if (!details) return result;
  switch (details.type) {
    case 'lightning':
      if (details.description) result.description = details.description;
      result.invoice = details.invoice;
      if (details.htlcDetails?.paymentHash) result.paymentHash = details.htlcDetails.paymentHash;
      if (details.lnurlPayInfo?.lnAddress) result.lightningAddress = details.lnurlPayInfo.lnAddress;
      break;
    case 'spark':
      if (details.invoiceDetails?.description) result.description = details.invoiceDetails.description;
      if (details.htlcDetails?.paymentHash) result.paymentHash = details.htlcDetails.paymentHash;
      break;
    case 'withdraw':
    case 'deposit':
      result.txId = details.txId;
      break;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing

export type UnsupportedReason = 'network' | 'token' | 'expired' | 'amount' | 'kind';

/** What pasted text can be paid as: a payment request, an LNURL receiver, an on-chain address, or nothing. */
export type SendTarget =
  | {
      kind: 'request';
      method: 'bolt11' | 'spark';
      paymentRequest: string;
      /**
       * Fixed by the request, or asked for by the BIP-21 URI it came from (then `amountFromUri` is set);
       * `undefined` when the payer chooses the amount.
       */
      amountSats?: number;
      /**
       * `amountSats` comes from a BIP-21 URI, not from the request itself: it is sent with the payment unless the
       * caller passes another amount.
       */
      amountFromUri?: true;
      description?: string;
      /** Milliseconds since the epoch. */
      expiresAt?: number;
    }
  | {
      kind: 'lnurl';
      payRequest: SdkLnurlPayRequestDetails;
      minSats: number;
      maxSats: number;
      commentMaxLength: number;
      domain: string;
      lightningAddress?: string;
    }
  | {
      kind: 'onchain';
      paymentRequest: string;
      /** Asked for by the BIP-21 URI; an address never fixes an amount, so it is always sent with the payment. */
      amountSats?: number;
      amountFromUri?: true;
    }
  | { kind: 'unsupported'; reason: UnsupportedReason };

const unsupported = (reason: UnsupportedReason): SendTarget => ({ kind: 'unsupported', reason });

function lnurlTarget(payRequest: SdkLnurlPayRequestDetails, lightningAddress?: string): SendTarget {
  const minSats = Math.ceil(payRequest.minSendable / 1000);
  const maxSats = Math.floor(payRequest.maxSendable / 1000);
  if (!(minSats >= 1) || !(maxSats >= minSats)) return unsupported('amount');
  return {
    kind: 'lnurl',
    payRequest,
    minSats,
    maxSats,
    commentMaxLength: payRequest.commentAllowed > 0 ? payRequest.commentAllowed : 0,
    domain: payRequest.domain,
    ...(lightningAddress ? { lightningAddress } : {}),
  };
}

/**
 * Classifies a parsed input. Only Bitcoin mainnet is payable; test networks, tokens, expired requests and kinds
 * the wallet does not pay (LNURL-withdraw, BOLT12, …) are `unsupported`.
 */
export function targetFromParsed(input: SdkInputType, now: number = Date.now()): SendTarget {
  switch (input.type) {
    case 'bolt11Invoice': {
      if (input.network !== BITCOIN_NETWORK) return unsupported('network');
      const expiresAt = (input.timestamp + input.expiry) * 1000;
      if (expiresAt <= now) return unsupported('expired');
      return {
        kind: 'request',
        method: 'bolt11',
        paymentRequest: input.invoice.bolt11,
        ...(input.amountMsat ? { amountSats: Math.ceil(input.amountMsat / 1000) } : {}),
        ...(input.description ? { description: input.description } : {}),
        expiresAt,
      };
    }
    // Parsed Spark inputs report a `BitcoinNetwork` ('bitcoin' on mainnet), not the SDK `Network` of `connect`.
    case 'sparkAddress':
      if (input.network !== BITCOIN_NETWORK) return unsupported('network');
      return { kind: 'request', method: 'spark', paymentRequest: input.address };
    case 'sparkInvoice': {
      if (input.tokenIdentifier) return unsupported('token');
      if (input.network !== BITCOIN_NETWORK) return unsupported('network');
      const expiresAt = input.expiryTime ? input.expiryTime * 1000 : undefined;
      if (expiresAt !== undefined && expiresAt <= now) return unsupported('expired');
      const amountSats = input.amount === undefined ? undefined : toSats(input.amount);
      return {
        kind: 'request',
        method: 'spark',
        paymentRequest: input.invoice,
        ...(amountSats ? { amountSats } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
    }
    case 'bitcoinAddress':
      if (input.network !== BITCOIN_NETWORK) return unsupported('network');
      return { kind: 'onchain', paymentRequest: input.address };
    case 'lnurlPay': {
      const { type: _type, ...payRequest } = input;
      return lnurlTarget(payRequest);
    }
    case 'lightningAddress':
      return lnurlTarget(input.payRequest, input.address);
    case 'bip21': {
      if (input.assetId) return unsupported('token');
      const targets = input.paymentMethods.map((method) => targetFromParsed(method, now));
      const byKind = (kind: SendTarget['kind']) => targets.find((target) => target.kind === kind);
      const payable = byKind('request') ?? byKind('onchain') ?? byKind('lnurl');
      if (!payable) return byKind('unsupported') ?? unsupported('kind');
      if (
        payable.kind !== 'lnurl' &&
        payable.kind !== 'unsupported' &&
        payable.amountSats === undefined &&
        input.amountSat
      ) {
        // The inner request does not carry this amount, so `prepare` must send it.
        return { ...payable, amountSats: input.amountSat, amountFromUri: true };
      }
      return payable;
    }
    default:
      return unsupported('kind');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Fees and prepared sends

export type OnchainSpeed = 'fast' | 'medium' | 'slow';

/** Total fee in sats per confirmation speed (Spark fee plus L1 broadcast fee). */
export interface OnchainQuotes {
  fast: number;
  medium: number;
  slow: number;
  /** Seconds since the epoch, as the SDK reports it. */
  expiresAt: number;
}

export function onchainQuotes(quote: SdkOnchainFeeQuote): OnchainQuotes {
  const total = (speed: { userFeeSat: SdkAmount; l1BroadcastFeeSat: SdkAmount }) =>
    toSats(speed.userFeeSat) + toSats(speed.l1BroadcastFeeSat);
  return {
    fast: total(quote.speedFast),
    medium: total(quote.speedMedium),
    slow: total(quote.speedSlow),
    expiresAt: quote.expiresAt,
  };
}

/** A send whose fee is known and that has not been paid yet. */
export type PreparedSend =
  | {
      kind: 'request';
      method: 'bolt11' | 'spark';
      paymentRequest: string;
      amountSats: number;
      feeSats: number;
      response: SdkPrepareSendPaymentResponse;
    }
  | {
      kind: 'onchain';
      paymentRequest: string;
      amountSats: number;
      quotes: OnchainQuotes;
      response: SdkPrepareSendPaymentResponse;
    }
  | { kind: 'lnurl'; amountSats: number; feeSats: number; response: SdkPrepareLnurlPayResponse };

function tokenRefused(): WalletError {
  return new WalletError('spark-token-unsupported', 'Token payments are not supported');
}

/** Reads amount and fee from a `prepareSendPayment` result; token sends are refused. */
export function preparedFromResponse(paymentRequest: string, response: SdkPrepareSendPaymentResponse): PreparedSend {
  const method = response.paymentMethod;
  if (response.tokenIdentifier || ('tokenIdentifier' in method && method.tokenIdentifier)) throw tokenRefused();
  const amountSats = toSats(response.amount);
  switch (method.type) {
    case 'bolt11Invoice':
      // Paid with preferSpark false, so only the Lightning fee applies.
      return {
        kind: 'request',
        method: 'bolt11',
        paymentRequest,
        amountSats,
        feeSats: toSats(method.lightningFeeSats),
        response,
      };
    case 'sparkAddress':
    case 'sparkInvoice':
      return { kind: 'request', method: 'spark', paymentRequest, amountSats, feeSats: toSats(method.fee), response };
    case 'bitcoinAddress':
      return { kind: 'onchain', paymentRequest, amountSats, quotes: onchainQuotes(method.feeQuote), response };
    default:
      throw new WalletError('spark-target-unsupported', 'The SDK prepared an unsupported payment method');
  }
}

/** Fee of a prepared send in sats; on-chain sends need the chosen speed. */
export function feeOf(prepared: PreparedSend, speed: OnchainSpeed = 'medium'): number {
  return prepared.kind === 'onchain' ? prepared.quotes[speed] : prepared.feeSats;
}

/** A random RFC 4122 version-4 UUID, used as the idempotency key of a Spark transfer. */
export function newIdempotencyKey(): string {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Adapter

export interface SparkSdkLoaderLike {
  load(): Promise<BreezSdkModule>;
}

export interface SparkConnectOptions {
  /**
   * The Spark switch; anything but `true` is off. Pass `families.spark` of wallet-api's `GET /v1/wallet/config`.
   * While it is off, `connect` refuses before the API key, the loader or the mnemonic is touched.
   */
  enabled?: boolean;
  loader: SparkSdkLoaderLike;
  /** Breez API key of the app build; supplied by the caller, never part of this package. */
  apiKey: string;
  /** Unlocked keys; the mnemonic goes to the SDK in memory and is not kept by the adapter. */
  keys: KeyRing;
  /** Domain of Lightning addresses registered by this wallet. */
  lnurlDomain?: string;
  storagePrefix?: string;
}

export interface SparkInfo {
  balanceSats: number;
  identityPublicKey: string;
}

export interface SparkDeposit {
  txid: string;
  vout: number;
  amountSats: number;
  /** `false` after the SDK failed to claim it automatically. */
  claimable: boolean;
}

export interface SparkLightningAddress {
  address: string;
  lnurl: string;
  username: string;
}

/**
 * Outcome of a deposit claim: `settled` carries the claim payment, `submitted` means the claim is under way, and
 * `deferred` means it was not claimed now (for example because the fee exceeds `maxFeeSats`).
 */
export type SparkClaimResult =
  | { outcome: 'settled'; payment: WalletPayment }
  | { outcome: 'submitted' }
  | { outcome: 'deferred'; reason: 'max-fee-exceeded'; requiredFeeSats: number }
  | { outcome: 'deferred'; reason: 'no-early-claim' | 'provider-declined' | 'unknown' };

export interface SparkSendOptions {
  /** Confirmation speed of an on-chain send; default `medium`. */
  speed?: OnchainSpeed;
  /** Idempotency key of a Spark transfer; a fresh one by default. */
  idempotencyKey?: string;
}

export function toSparkDeposit(deposit: SdkDepositInfo): SparkDeposit {
  return {
    txid: deposit.txid,
    vout: deposit.vout,
    amountSats: toSats(deposit.amountSats),
    claimable: deposit.claimError === undefined || deposit.claimError === null,
  };
}

/** The SDK reports the LNURL as `LnurlInfo { url, bech32 }`; the wallet exposes the bech32 form. */
function toSparkLightningAddress(info: SdkLightningAddressInfo): SparkLightningAddress {
  return { address: info.lightningAddress, lnurl: info.lnurl.bech32, username: info.username };
}

function deferredClaim(reason: SdkClaimDeferredReason | undefined): SparkClaimResult {
  switch (reason?.type) {
    case 'maxFeeExceeded':
      return { outcome: 'deferred', reason: 'max-fee-exceeded', requiredFeeSats: toSats(reason.requiredFeeSats) };
    case 'noEarlyClaimAvailable':
      return { outcome: 'deferred', reason: 'no-early-claim' };
    case 'providerDeclined':
      return { outcome: 'deferred', reason: 'provider-declined' };
    default:
      return { outcome: 'deferred', reason: 'unknown' };
  }
}

/**
 * A connected Breez SDK Spark wallet. It is always on mainnet, its identity is checked against the key ring's
 * Spark identity (account 1, `m/8797555'/1'/0'`), and it never signs a DFX login text.
 */
export class SparkSdk {
  private constructor(
    private readonly sdk: BreezSdkInstance,
    readonly identityPublicKey: string,
  ) {}

  static async connect(options: SparkConnectOptions): Promise<SparkSdk> {
    if (options.enabled !== true) throw new WalletError('spark-disabled', 'Spark is switched off');
    if (typeof options.apiKey !== 'string' || options.apiKey.trim() === '') {
      throw new WalletError('spark-api-key-missing', 'No Breez API key is configured');
    }
    const identity = bytesToHex(options.keys.sparkIdentity().publicKey);
    const module = await options.loader.load();

    const config = module.defaultConfig(SPARK_SDK_NETWORK);
    config.apiKey = options.apiKey;
    if (options.lnurlDomain) config.lnurlDomain = options.lnurlDomain;

    const sdk = await module.connect({
      config,
      seed: { type: 'mnemonic', mnemonic: options.keys.mnemonic() },
      storageDir: `${options.storagePrefix ?? SPARK_STORAGE_PREFIX}-${SPARK_SDK_NETWORK}-${identity}`,
    });

    try {
      const info = await sdk.getInfo({ ensureSynced: false });
      if (typeof info.identityPubkey !== 'string' || info.identityPubkey.toLowerCase() !== identity) {
        throw new WalletError('spark-identity-mismatch', 'The SDK identity is not the Spark identity of this wallet');
      }
    } catch (error) {
      await sdk.disconnect().catch(() => undefined);
      throw error;
    }
    return new SparkSdk(sdk, identity);
  }

  async info(ensureSynced = false): Promise<SparkInfo> {
    const info = await this.sdk.getInfo({ ensureSynced });
    return { balanceSats: toSats(info.balanceSats), identityPublicKey: info.identityPubkey };
  }

  /** Registers an SDK event listener; the returned function removes it. */
  async addListener(onEvent: (event: SdkEvent) => void): Promise<() => Promise<void>> {
    const id = await this.sdk.addEventListener({ onEvent });
    return async () => {
      await this.sdk.removeEventListener(id);
    };
  }

  /** Bitcoin payments, newest first. */
  async listPayments(page: { offset?: number; limit?: number } = {}): Promise<WalletPayment[]> {
    const { payments } = await this.sdk.listPayments({
      offset: page.offset ?? 0,
      limit: page.limit ?? SPARK_HISTORY_LIMIT,
      sortAscending: false,
      assetFilter: { type: 'bitcoin' },
    });
    return payments.map(toWalletPayment).filter((payment): payment is WalletPayment => payment !== undefined);
  }

  async getPayment(paymentId: string): Promise<WalletPayment | undefined> {
    const { payment } = await this.sdk.getPayment({ paymentId });
    return toWalletPayment(payment);
  }

  async parse(text: string, now: number = Date.now()): Promise<SendTarget> {
    const input = typeof text === 'string' ? text.trim() : '';
    if (!input) return unsupported('kind');
    return targetFromParsed(await this.sdk.parse(input), now);
  }

  /**
   * Reads the fee before anything is sent. `amountSats` is needed when the target has no amount; it replaces an
   * amount asked for by a BIP-21 URI and is ignored for a request that fixes its own amount.
   */
  async prepare(target: SendTarget, request: { amountSats?: number; comment?: string } = {}): Promise<PreparedSend> {
    switch (target.kind) {
      case 'lnurl': {
        const amountSats = checkAmount(request.amountSats);
        if (amountSats < target.minSats || amountSats > target.maxSats) {
          throw new WalletError('spark-amount-out-of-range', 'The amount is outside what the receiver accepts');
        }
        const comment = request.comment?.trim();
        if (comment && comment.length > target.commentMaxLength) {
          throw new WalletError('spark-comment-too-long', 'The receiver does not accept a comment this long');
        }
        const response = await this.sdk.prepareLnurlPay({
          amount: BigInt(amountSats),
          payRequest: target.payRequest,
          ...(comment ? { comment } : {}),
          validateSuccessActionUrl: true,
        });
        return { kind: 'lnurl', amountSats: toSats(response.amountSats), feeSats: toSats(response.feeSats), response };
      }
      case 'request':
      case 'onchain': {
        // Only an invoice that encodes its own amount is prepared without one; addresses, amountless invoices and
        // BIP-21 amounts need it in the request.
        const fixed = target.kind === 'request' && target.amountSats !== undefined && !target.amountFromUri;
        const amount = fixed ? undefined : BigInt(checkAmount(request.amountSats ?? target.amountSats));
        const response = await this.sdk.prepareSendPayment({
          paymentRequest: { type: 'input', input: target.paymentRequest },
          ...(amount !== undefined ? { amount } : {}),
        });
        return preparedFromResponse(target.paymentRequest, response);
      }
      default:
        throw new WalletError('spark-target-unsupported', 'This target cannot be paid');
    }
  }

  /**
   * Pays a prepared send. BOLT11 goes over Lightning (`preferSpark: false`) and the SDK waits up to
   * {@link SPARK_BOLT11_COMPLETION_TIMEOUT_SECS} for it to complete; Spark transfers are idempotent. The returned
   * payment may still be `pending` (on-chain and Spark sends are asynchronous; LNURL has no completion timeout).
   */
  async send(prepared: PreparedSend, options: SparkSendOptions = {}): Promise<WalletPayment> {
    let payment: SdkPayment;
    if (prepared.kind === 'lnurl') {
      ({ payment } = await this.sdk.lnurlPay({ prepareResponse: prepared.response }));
    } else if (prepared.kind === 'onchain') {
      ({ payment } = await this.sdk.sendPayment({
        prepareResponse: prepared.response,
        options: { type: 'bitcoinAddress', confirmationSpeed: options.speed ?? 'medium' },
      }));
    } else if (prepared.method === 'bolt11') {
      ({ payment } = await this.sdk.sendPayment({
        prepareResponse: prepared.response,
        options: {
          type: 'bolt11Invoice',
          preferSpark: false,
          completionTimeoutSecs: SPARK_BOLT11_COMPLETION_TIMEOUT_SECS,
        },
      }));
    } else {
      ({ payment } = await this.sdk.sendPayment({
        prepareResponse: prepared.response,
        idempotencyKey: options.idempotencyKey ?? newIdempotencyKey(),
      }));
    }
    const result = toWalletPayment(payment);
    if (!result) throw tokenRefused();
    return result;
  }

  async sparkAddress(): Promise<string> {
    return (await this.sdk.receivePayment({ paymentMethod: { type: 'sparkAddress' } })).paymentRequest;
  }

  async bitcoinDepositAddress(): Promise<string> {
    return (await this.sdk.receivePayment({ paymentMethod: { type: 'bitcoinAddress' } })).paymentRequest;
  }

  async bolt11Invoice(amountSats: number, description = ''): Promise<string> {
    const amount = checkAmount(amountSats);
    const response = await this.sdk.receivePayment({
      paymentMethod: { type: 'bolt11Invoice', description, amountSats: amount },
    });
    return response.paymentRequest;
  }

  async registerLightningAddress(username: string, description?: string): Promise<SparkLightningAddress> {
    if (typeof username !== 'string' || !LIGHTNING_USERNAME.test(username)) {
      throw new WalletError('spark-username-invalid', 'Lightning address usernames are lower-case letters and digits');
    }
    const info = await this.sdk.registerLightningAddress({ username, ...(description ? { description } : {}) });
    return toSparkLightningAddress(info);
  }

  async lightningAddress(): Promise<SparkLightningAddress | undefined> {
    const info = await this.sdk.getLightningAddress();
    return info ? toSparkLightningAddress(info) : undefined;
  }

  async unclaimedDeposits(): Promise<SparkDeposit[]> {
    const { deposits } = await this.sdk.listUnclaimedDeposits({});
    return deposits.map(toSparkDeposit);
  }

  /** Claims an on-chain deposit, paying at most `maxFeeSats`. */
  async claimDeposit(txid: string, vout: number, maxFeeSats: number): Promise<SparkClaimResult> {
    const maxFee = checkAmount(maxFeeSats);
    const { outcome } = await this.sdk.claimDeposit({
      txid,
      vout,
      maxFee: { onchain: { type: 'fixed', amount: maxFee } },
    });
    switch (outcome.type) {
      case 'settled': {
        const payment = toWalletPayment(outcome.payment);
        if (!payment) throw tokenRefused();
        return { outcome: 'settled', payment };
      }
      case 'submitted':
        return { outcome: 'submitted' };
      case 'deferred':
        return deferredClaim(outcome.reason);
      default:
        throw new WalletError('spark-claim-unknown', 'The SDK returned an unknown deposit claim outcome');
    }
  }

  /** Signs with the Spark identity key; DFX login texts are refused so this can never produce a login proof. */
  async signMessage(message: string): Promise<{ publicKey: string; signature: string }> {
    if (typeof message !== 'string' || isDfxLoginText(message)) {
      throw new WalletError('login-text-refused', 'DFX login texts are signed only by the login signer');
    }
    const { pubkey, signature } = await this.sdk.signMessage({ message, compact: true });
    return { publicKey: pubkey, signature };
  }

  /** Turns Spark private mode on. There is deliberately no way to turn it off. */
  async enablePrivateMode(): Promise<void> {
    await this.sdk.updateUserSettings({ sparkPrivateModeEnabled: true });
  }

  async disconnect(): Promise<void> {
    await this.sdk.disconnect();
  }
}
