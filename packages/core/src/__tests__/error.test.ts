// Through the package root, so a missing export fails these tests.
import { ApiException, retryAfterSeconds, statusConflict } from '../index';

describe('ApiException', () => {
  it('has correct statusCode and message', () => {
    const error = new ApiException(404, 'Not found');
    expect(error.statusCode).toBe(404);
    expect(error.message).toBe('Not found');
  });

  it('is instanceof Error', () => {
    const error = new ApiException(500, 'Server error');
    expect(error).toBeInstanceOf(Error);
  });

  it('is instanceof ApiException', () => {
    const error = new ApiException(401, 'Unauthorized');
    expect(error).toBeInstanceOf(ApiException);
  });

  it('has correct name', () => {
    const error = new ApiException(400, 'Bad request');
    expect(error.name).toBe('ApiException');
  });

  it('works in catch blocks with instanceof', () => {
    try {
      throw new ApiException(409, 'Conflict');
    } catch (e) {
      expect(e).toBeInstanceOf(ApiException);
      if (e instanceof ApiException) {
        expect(e.statusCode).toBe(409);
      }
    }
  });

  it('carries the retry hint and the payment of a wallet-api refusal when provided', () => {
    const error = new ApiException(409, 'PaymentUnresolved', 'PaymentUnresolved', undefined, true, 'p', 'Wait.');
    expect(error.userMessage).toBe('Wait.');
    expect(error.retryable).toBe(true);
    expect(error.prepareId).toBe('p');
    expect(new ApiException(400, 'Bad').retryable).toBeUndefined();
  });

  it('carries the seconds to wait of a wallet-api refusal when provided', () => {
    const error = new ApiException(
      429,
      'EmailLoginRateLimited',
      'EmailLoginRateLimited',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      // `replacedBy` (develop's tenth argument), then `retryAfter`.
      undefined,
      30,
    );
    expect(error.retryAfter).toBe(30);
    expect(error.replacedBy).toBeUndefined();
    expect(new ApiException(400, 'Bad').retryAfter).toBeUndefined();
  });

  it('takes only whole, non-negative seconds as retryAfter', () => {
    expect(retryAfterSeconds(2)).toBe(2);
    expect(retryAfterSeconds(0)).toBe(0);
    for (const value of [undefined, null, '5', 1.5, -1, Number.NaN, Infinity, 2 ** 60]) {
      expect(retryAfterSeconds(value)).toBeUndefined();
    }
  });

  it('tells a status of the body that is not the one of the answer', () => {
    expect(statusConflict(502, 502)).toBeUndefined();
    expect(statusConflict(undefined, 502)).toBeUndefined();
    for (const value of [400, 0, '502', null, Number.NaN]) expect(statusConflict(value, 502)).toBe(true);
    const plain = new ApiException(400, 'Bad');
    expect([plain.httpStatus, plain.statusConflict]).toEqual([undefined, undefined]);
  });

  it('carries switchToCode when provided', () => {
    const error = new ApiException(401, 'User is merged', undefined, 'MASTER-CODE');
    expect(error.switchToCode).toBe('MASTER-CODE');
  });

  it('leaves switchToCode undefined when not provided', () => {
    const error = new ApiException(401, 'Unauthorized');
    expect(error.switchToCode).toBeUndefined();
  });
});
