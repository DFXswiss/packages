import {
  CeremonyCancelledError,
  CeremonySupersededError,
  classifyWebAuthnError,
  EmbeddedContextError,
  InAppBrowserError,
  PasskeyError,
  PlatformUnsupportedError,
  PrfMismatchError,
  PrfUnavailableError,
  UserActivationMissingError,
  WrongOriginError,
} from '../passkey/errors';
import { isWalletError, WalletError } from '../util/errors';

/** WebAuthn rejects with DOMExceptions; an Error with the same `name` is what the classifier sees. */
function namedError(name: string, message = 'rejected'): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

describe('passkey error classes', () => {
  const cases: Array<[string, () => PasskeyError, string, string]> = [
    [
      'EmbeddedContextError',
      () => new EmbeddedContextError(),
      'embedded-context',
      'The wallet must run in a top-level browser context',
    ],
    [
      'WrongOriginError',
      () => new WrongOriginError('evil.example', 'app.dfx.swiss'),
      'wrong-origin',
      'Passkey ceremonies need app.dfx.swiss, this page is evil.example',
    ],
    [
      'PlatformUnsupportedError',
      () => new PlatformUnsupportedError('WebAuthn is missing'),
      'platform-unsupported',
      'WebAuthn is missing',
    ],
    [
      'InAppBrowserError',
      () => new InAppBrowserError(),
      'in-app-browser',
      'This browser is embedded in an app and cannot create passkeys',
    ],
    [
      'PrfMismatchError',
      () => new PrfMismatchError(),
      'prf-mismatch',
      'The authenticator returned a different PRF output for the new credential',
    ],
    [
      'PrfUnavailableError',
      () => new PrfUnavailableError(),
      'prf-unavailable',
      'This passkey cannot derive a wallet seed (no PRF extension)',
    ],
    [
      'CeremonySupersededError',
      () => new CeremonySupersededError(),
      'ceremony-superseded',
      'A newer passkey ceremony superseded this one',
    ],
    [
      'CeremonyCancelledError',
      () => new CeremonyCancelledError(),
      'ceremony-cancelled',
      'The passkey ceremony was cancelled',
    ],
    [
      'UserActivationMissingError',
      () => new UserActivationMissingError(),
      'user-activation-missing',
      'The passkey ceremony must start from a user gesture',
    ],
  ];

  it.each(cases)('%s carries a stable code, its own name and a diagnostic message', (name, create, code, message) => {
    const error = create();
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WalletError);
    expect(error).toBeInstanceOf(PasskeyError);
    expect(error.name).toBe(name);
    expect(error.code).toBe(code);
    expect(error.message).toBe(message);
    expect(isWalletError(error, code)).toBe(true);
    expect(isWalletError(error, 'some-other-code')).toBe(false);
  });

  it('gives every passkey error a distinct code', () => {
    const codes = cases.map(([, create]) => create().code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('keeps the platform reason verbatim as the message', () => {
    const error = new PlatformUnsupportedError('iOS 15 has no PRF');
    expect(error.message).toBe('iOS 15 has no PRF');
    expect(error.code).toBe('platform-unsupported');
  });

  it('lets the base PasskeyError be used with a custom code', () => {
    const error = new PasskeyError('custom-code');
    expect(error.name).toBe('PasskeyError');
    expect(error.code).toBe('custom-code');
    expect(error.message).toBe('custom-code');
  });
});

describe('classifyWebAuthnError', () => {
  it('maps a NotAllowedError (user dismissed the sheet) to cancel', () => {
    expect(classifyWebAuthnError(namedError('NotAllowedError'))).toBe('cancel');
  });

  it('maps TimeoutError and AbortError to timeout', () => {
    expect(classifyWebAuthnError(namedError('TimeoutError'))).toBe('timeout');
    expect(classifyWebAuthnError(namedError('AbortError'))).toBe('timeout');
  });

  it('maps an InvalidStateError (credential already registered) to exists', () => {
    expect(classifyWebAuthnError(namedError('InvalidStateError'))).toBe('exists');
  });

  it('maps NotSupportedError to unsupported', () => {
    expect(classifyWebAuthnError(namedError('NotSupportedError'))).toBe('unsupported');
  });

  it('maps SecurityError to security', () => {
    expect(classifyWebAuthnError(namedError('SecurityError'))).toBe('security');
  });

  it('classifies by name also for plain objects that are not Error instances', () => {
    expect(classifyWebAuthnError({ name: 'NotAllowedError' })).toBe('cancel');
    expect(classifyWebAuthnError({ name: 'SecurityError' })).toBe('security');
  });

  it('falls back to a timeout when an unknown error mentions a time-out in its message', () => {
    expect(classifyWebAuthnError(namedError('UnknownError', 'The operation timed out'))).toBe('timeout');
    expect(classifyWebAuthnError(new Error('Request TIME OUT after 60s'))).toBe('timeout');
  });

  it('treats an unknown Error without a time-out hint as generic', () => {
    expect(classifyWebAuthnError(namedError('UnknownError', 'authenticator exploded'))).toBe('generic');
    expect(classifyWebAuthnError(new TypeError('cannot read properties'))).toBe('generic');
  });

  it('inspects string rejections as the message', () => {
    expect(classifyWebAuthnError('timeout while waiting for the authenticator')).toBe('timeout');
    expect(classifyWebAuthnError('something else')).toBe('generic');
  });

  it('treats objects without a name as generic, using their string form as message', () => {
    expect(classifyWebAuthnError({})).toBe('generic');
    expect(classifyWebAuthnError({ toString: () => 'time out' })).toBe('timeout');
  });

  it('treats null, undefined and other non-objects as generic', () => {
    expect(classifyWebAuthnError(null)).toBe('generic');
    expect(classifyWebAuthnError(undefined)).toBe('generic');
    expect(classifyWebAuthnError(0)).toBe('generic');
    expect(classifyWebAuthnError(42)).toBe('generic');
  });

  it('does not treat a name that only contains a known name as that kind', () => {
    expect(classifyWebAuthnError(namedError('NotAllowedErrorX'))).toBe('generic');
  });
});
