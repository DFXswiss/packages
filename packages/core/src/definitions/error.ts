export interface ApiError {
  /**
   * HTTP status code from the API response.
   * A value of 0 indicates a network-level error (e.g., server unreachable, CORS, timeout).
   */
  statusCode: number;
  message: string;
  /**
   * Machine-readable error code from the API response body (e.g. 'TFA_REQUIRED',
   * 'KYC_LEVEL_REQUIRED'). Absent for generic errors.
   */
  code?: string;
  /**
   * Code of the master account to redirect to when a request targets a merged
   * account (HTTP 401). Absent otherwise.
   */
  switchToCode?: string;
  /**
   * wallet-api, on the codes of its payment routes: whether the same request can succeed when it is sent again.
   * Absent for every other answer.
   */
  retryable?: boolean;
  /** wallet-api, on the codes of its payment routes: a sentence meant for the user (`message` is the code then). */
  userMessage?: string;
  /** wallet-api `PaymentUnresolved`: the prepared payment that is still being sent. Absent otherwise. */
  prepareId?: string;
  /**
   * wallet-api `FeeRateOutOfRange`: the lowest custom fee rate in sat/vB (a multiple of 0.1); `FeeRateTooLow` of a
   * speed-up: the lowest rate it takes. Absent otherwise.
   */
  min?: number;
  /** wallet-api `FeeRateOutOfRange`: the highest custom fee rate in sat/vB (a multiple of 0.1). Absent otherwise. */
  max?: number;
  /** wallet-api `PaymentSpedUp`: the txid of the speed-up that is in a block instead. Absent otherwise. */
  replacedBy?: string;
  /** wallet-api `SparkInvoiceSendOpen`: the send that holds the invoice. Absent otherwise. */
  sendId?: string;
  /**
   * wallet-api `PaymentUnresolved`: the OpenCryptoPay payment the transaction still being sent belongs to. Absent
   * otherwise.
   */
  openCryptoPayId?: string;
  /**
   * wallet-api `DestinationUnsupported`: why the text cannot be paid, e.g. `assetNotListed` or `nameNotSupported`.
   * `PrepareExpired`: why the prepared payment can no longer be sent (`WalletPrepareExpiredReason`; an older wallet-api
   * names none). Another refusal can name its cause here too.
   */
  reason?: string;
  /**
   * wallet-api, on a refusal to wait (429 `ChallengeRateLimited`, `RegistrationRateLimited`, `EmailLoginRateLimited`,
   * `WalletSeedRateLimited`; 503 `ChallengeLockBusy`): whole seconds until the same request may be sent again. Absent
   * otherwise.
   */
  retryAfter?: number;
  /**
   * The HTTP status of the answer itself. `statusCode` is the one its body names, where it names one. Absent when there
   * was no answer.
   */
  httpStatus?: number;
  /**
   * True when the body names a `statusCode` that is not the HTTP status of the answer (another number, or no number at
   * all): body and status then come from different places, for example a gateway that answers 502 with the body of an
   * API. Absent when the body names none or the same.
   */
  statusConflict?: boolean;
}

/** `statusConflict` of an error answer: true when `bodyStatus` is named and is not `httpStatus`, otherwise undefined. */
export function statusConflict(bodyStatus: unknown, httpStatus: number): true | undefined {
  return bodyStatus === undefined || bodyStatus === httpStatus ? undefined : true;
}

/** `retryAfter` of an error body when it is a whole number of seconds, not negative; otherwise undefined. */
export function retryAfterSeconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export class ApiException extends Error implements ApiError {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
    public readonly switchToCode?: string,
    public readonly retryable?: boolean,
    public readonly prepareId?: string,
    public readonly userMessage?: string,
    public readonly min?: number,
    public readonly max?: number,
    public readonly replacedBy?: string,
    public readonly retryAfter?: number,
    public readonly sendId?: string,
    public readonly openCryptoPayId?: string,
    public readonly reason?: string,
    public readonly httpStatus?: number,
    public readonly statusConflict?: boolean,
  ) {
    super(message);
    this.name = 'ApiException';
    Object.setPrototypeOf(this, ApiException.prototype);
  }
}
