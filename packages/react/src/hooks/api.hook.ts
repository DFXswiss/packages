import { Utils, retryAfterSeconds, statusConflict } from '@dfx.swiss/core';
import jwtDecode from 'jwt-decode';
import { useCallback, useMemo } from 'react';
import { useAuthContext } from '../contexts/auth.context';
import { ApiError, ApiException } from '../definitions/error';
import { Jwt } from '../definitions/jwt';

export interface ApiInterface {
  defaultUrl: string;
  call: <T>(config: CallConfig) => Promise<T>;
}

export enum ResponseType {
  JSON = 'json',
  TEXT = 'text',
  BLOB = 'blob',
}

export interface CallConfig {
  url: string;
  method: 'GET' | 'PUT' | 'POST' | 'DELETE';
  version?: string;
  data?: any;
  noJson?: boolean;
  responseType?: ResponseType;
  specialHandling?: SpecialHandling;
  token?: string | false;
  /** Passkey calls carry their own in-memory token: a 401 must neither clear the session nor retry. */
  skipAuthHandling?: boolean;
  /**
   * Further request headers of this call, for example `Idempotency-Key`. `Authorization` and `Content-Type` stay the
   * hook's own: a header of that name (in any case) is left out.
   */
  headers?: Record<string, string>;
}

const OWN_HEADERS = ['authorization', 'content-type'];

function accountOf(token: string | undefined): number | undefined {
  try {
    return jwtDecode<Jwt>(token as string).account;
  } catch {
    return undefined;
  }
}

/**
 * Whether a call refused with 401 may go out again with the current token: only for the account it was made for (a
 * refreshed session of it), never for an account that signed in meanwhile, and never when either token names none.
 */
function sameAccount(refused: string | undefined, current: string): boolean {
  const account = accountOf(refused);
  return account !== undefined && account === accountOf(current);
}

function extraHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => !OWN_HEADERS.includes(name.toLowerCase())),
  );
}

interface SpecialHandling {
  action: () => void;
  statusCode: number;
}

export function useApi(): ApiInterface {
  const { getAuthToken, setAuthToken } = useAuthContext();

  const url = process.env.REACT_APP_API_URL ?? 'https://api.dfx.swiss';
  const defaultVersion = 'v1';

  const fetchFrom = useCallback(
    async function <T>(config: CallConfig): Promise<T> {
      const version = config.version ?? defaultVersion;
      const baseUrl = Utils.joinUrl(url, version);
      const responseType = config.responseType ?? ResponseType.JSON;

      return fetch(
        Utils.joinUrl(baseUrl, config.url),
        buildInit(
          config.method,
          config.token === false ? undefined : config.token,
          config.data,
          config.noJson,
          config.headers,
        ),
      )
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          throw new ApiException(0, `Network error: ${message}`);
        })
        .then((response) => {
          if (response.status === config.specialHandling?.statusCode) {
            config.specialHandling?.action?.();
          }
          if (response.ok) {
            switch (responseType) {
              case ResponseType.JSON:
                return response.json().catch(() => undefined) as Promise<T>;
              case ResponseType.TEXT:
                return response.text() as Promise<T>;
              case ResponseType.BLOB:
                return response.blob().then((blob) => ({
                  data: blob,
                  headers: Object.fromEntries(response.headers.entries()),
                })) as Promise<T>;
              default:
                throw new Error('Unknown response type');
            }
          }

          return response
            .json()
            .catch(() => null)
            .then((body: Partial<ApiError> | null) => {
              // As DfxHttpClient: a wallet-api refusal keeps its retry hint, its payment, its user sentence, the
              // bounds of `FeeRateOutOfRange`, the speed-up of `PaymentSpedUp` and the seconds to wait (`retryAfter`).
              throw new ApiException(
                // The status of the answer, never the one its body names: a 401 below ends the session.
                response.status,
                body?.message ?? response.statusText ?? 'Unknown error',
                body?.code,
                body?.switchToCode,
                typeof body?.retryable === 'boolean' ? body.retryable : undefined,
                typeof body?.prepareId === 'string' ? body.prepareId : undefined,
                typeof body?.userMessage === 'string' ? body.userMessage : undefined,
                // sat/vB in steps of 0.1, so 0.1 is a bound too.
                typeof body?.min === 'number' && Number.isFinite(body.min) ? body.min : undefined,
                typeof body?.max === 'number' && Number.isFinite(body.max) ? body.max : undefined,
                typeof body?.replacedBy === 'string' ? body.replacedBy : undefined,
                // wallet-api's refusals to wait: whole seconds until the request may be sent again.
                retryAfterSeconds(body?.retryAfter),
                typeof body?.sendId === 'string' ? body.sendId : undefined,
                typeof body?.openCryptoPayId === 'string' ? body.openCryptoPayId : undefined,
                // Why wallet-api cannot pay a destination (`DestinationUnsupported`) or can no longer send a prepared
                // payment (`PrepareExpired`).
                typeof body?.reason === 'string' ? body.reason : undefined,
                statusConflict(body?.statusCode, response.status),
              );
            });
        });
    },
    [url, defaultVersion],
  );

  const call = useCallback(
    async function callApi<T>(config: CallConfig): Promise<T> {
      config.token ??= getAuthToken();

      return fetchFrom<T>(config).catch((error: ApiError) => {
        if (!config.skipAuthHandling && error.statusCode === 401 && config.token !== false) {
          const currentToken = getAuthToken();
          if (config.token === currentToken) {
            setAuthToken(undefined);
          } else if (currentToken && sameAccount(config.token, currentToken)) {
            // a refreshed session of the account the call was made for; use named function to avoid stale closure
            return callApi<T>({
              ...config,
              token: currentToken,
            });
          }
        }

        throw error;
      });
    },
    [getAuthToken, setAuthToken, fetchFrom],
  );

  function buildInit(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    accessToken?: string,
    data?: any,
    noJson?: boolean,
    headers?: Record<string, string>,
  ): RequestInit {
    return {
      method: method,
      headers: {
        ...extraHeaders(headers),
        ...(noJson ? undefined : { 'Content-Type': 'application/json' }),
        Authorization: accessToken ? `Bearer ${accessToken}` : '',
      },
      body: noJson ? data : JSON.stringify(data),
    };
  }

  return useMemo(() => ({ defaultUrl: Utils.joinUrl(url, defaultVersion), call }), [url, defaultVersion, call]);
}
