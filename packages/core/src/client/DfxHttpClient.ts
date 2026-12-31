import { ApiError, ApiException, retryAfterSeconds, statusConflict } from '../definitions/error';
import { Utils } from '../utils';

export enum ResponseType {
  JSON = 'json',
  TEXT = 'text',
  BLOB = 'blob',
}

export interface SpecialHandling {
  statusCode: number;
  action: () => void;
}

export interface RequestConfig {
  url: string;
  method: 'GET' | 'PUT' | 'POST' | 'DELETE';
  version?: string;
  data?: any;
  noJson?: boolean;
  responseType?: ResponseType;
  token?: string | false;
  headers?: Record<string, string>;
  redirect?: RequestRedirect;
  specialHandling?: SpecialHandling;
  /** Ends the request when it is aborted; the call then rejects like a lost answer (`ApiException` with status 0). */
  signal?: AbortSignal;
}

export interface DfxHttpClientConfig {
  apiUrl: string;
  fetchFn?: typeof fetch;
}

export class DfxHttpClient {
  private readonly apiUrl: string;
  private readonly fetchFn: typeof fetch;
  private authToken?: string;

  constructor(config: DfxHttpClientConfig) {
    this.apiUrl = config.apiUrl.replace(/\/$/, '');
    this.fetchFn = config.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  setToken(token: string | undefined): void {
    this.authToken = token;
  }

  getToken(): string | undefined {
    return this.authToken;
  }

  /**
   * Send a request to a versioned API endpoint (e.g. /v1/buy/quote).
   */
  async request<T>(config: RequestConfig): Promise<T> {
    const version = config.version ?? this.getDefaultVersion();
    const baseUrl = Utils.joinUrl(this.getBaseUrl(), version);
    return this.rawRequest<T>({ ...config, url: Utils.joinUrl(baseUrl, config.url) });
  }

  /**
   * Send a request to an absolute URL (e.g. for KYC endpoints that use full URLs).
   */
  async requestAbsolute<T>(config: RequestConfig): Promise<T> {
    return this.rawRequest<T>(config);
  }

  getBaseUrl(): string {
    return this.apiUrl.replace(/\/v\d+\/?$/, '');
  }

  getApiUrl(): string {
    return this.apiUrl;
  }

  private async rawRequest<T>(config: RequestConfig): Promise<T> {
    const responseType = config.responseType ?? ResponseType.JSON;
    const token = config.token === false ? undefined : (config.token ?? this.authToken);

    const networkError = (error: unknown) =>
      new ApiException(0, `Network error: ${error instanceof Error ? error.message : String(error)}`);
    // An abort while the body is read ends the call like one before the headers arrived.
    const throwIfAborted = (error: unknown): void => {
      if (config.signal?.aborted) throw networkError(error);
    };
    const rethrow = (error: unknown): never => {
      throwIfAborted(error);
      throw error;
    };
    // The same for a body that is read to its end although the request was aborted (a buffered response).
    const unlessAborted = <B>(body: B): B => {
      throwIfAborted('aborted');
      return body;
    };

    let response: Response;
    try {
      response = await this.fetchFn(config.url, {
        ...this.buildInit(config.method, token, config.data, config.noJson, config.headers, config.redirect),
        ...(config.signal ? { signal: config.signal } : {}),
      });
    } catch (error: unknown) {
      throw networkError(error);
    }
    throwIfAborted('aborted');

    if (config.specialHandling && response.status === config.specialHandling.statusCode) {
      config.specialHandling.action();
    }

    if (response.ok) {
      switch (responseType) {
        case ResponseType.JSON:
          return response.json().then(unlessAborted, throwIfAborted) as Promise<T>;
        case ResponseType.TEXT:
          return response.text().then(unlessAborted, rethrow) as Promise<T>;
        case ResponseType.BLOB:
          return response.blob().then(
            (blob) => ({
              data: unlessAborted(blob),
              headers: Object.fromEntries(response.headers.entries()),
            }),
            rethrow,
          ) as Promise<T>;
        default:
          throw new Error('Unknown response type');
      }
    }

    const body: Partial<ApiError> | undefined = await response.json().then(unlessAborted, throwIfAborted);
    throw new ApiException(
      // The status of the answer, never the one its body names: callers decide by it whether a payment may be under way.
      response.status,
      body?.message ?? response.statusText ?? 'Unknown error',
      body?.code,
      body?.switchToCode,
      typeof body?.retryable === 'boolean' ? body.retryable : undefined,
      typeof body?.prepareId === 'string' ? body.prepareId : undefined,
      typeof body?.userMessage === 'string' ? body.userMessage : undefined,
      // The bounds of `FeeRateOutOfRange`: sat/vB in steps of 0.1, so 0.1 is a bound too.
      typeof body?.min === 'number' && Number.isFinite(body.min) ? body.min : undefined,
      typeof body?.max === 'number' && Number.isFinite(body.max) ? body.max : undefined,
      // The speed-up that is in a block instead of the submitted transaction (`PaymentSpedUp`).
      typeof body?.replacedBy === 'string' ? body.replacedBy : undefined,
      // wallet-api's refusals to wait: whole seconds until the request may be sent again.
      retryAfterSeconds(body?.retryAfter),
      typeof body?.sendId === 'string' ? body.sendId : undefined,
      typeof body?.openCryptoPayId === 'string' ? body.openCryptoPayId : undefined,
      // Why wallet-api cannot pay a destination (`DestinationUnsupported`) or can no longer send a prepared payment
      // (`PrepareExpired`).
      typeof body?.reason === 'string' ? body.reason : undefined,
      statusConflict(body?.statusCode, response.status),
    );
  }

  private getDefaultVersion(): string {
    const match = this.apiUrl.match(/\/(v\d+)\/?$/);
    return match ? match[1] : 'v1';
  }

  private buildInit(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    accessToken?: string,
    data?: any,
    noJson?: boolean,
    extraHeaders?: Record<string, string>,
    redirect?: RequestRedirect,
  ): RequestInit {
    return {
      method,
      ...(redirect ? { redirect } : {}),
      headers: {
        ...(noJson ? undefined : { 'Content-Type': 'application/json' }),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...extraHeaders,
      },
      body: data !== undefined ? (noJson ? data : JSON.stringify(data)) : undefined,
    };
  }
}
