import { isRetryableLoadError, LOAD_RETRY_PAUSES_MS, retryLoad } from '../load-retry';

const unavailable = { statusCode: 503, message: 'Service Unavailable' };
const networkError = { statusCode: 0, message: 'Network error: Failed to fetch' };

describe('retryLoad', () => {
  const load = jest.fn();
  const onData = jest.fn();
  const onError = jest.fn();
  const onEnd = jest.fn();

  /** Lets the answer of the attempt in flight arrive, without moving the clock. */
  const answer = () => jest.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => jest.useRealTimers());

  it('covers a restart of 30 s with five pauses that grow', () => {
    expect(LOAD_RETRY_PAUSES_MS).toEqual([1000, 2000, 4000, 8000, 15000]);
    expect(LOAD_RETRY_PAUSES_MS.reduce((sum, pause) => sum + pause, 0)).toBe(30000);
  });

  it('writes the answer of the first attempt and asks once', async () => {
    load.mockResolvedValue('data');
    retryLoad(load, { onData, onError, onEnd });
    expect(load).toHaveBeenCalledTimes(1);
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(load).toHaveBeenCalledTimes(1);
    expect(onData.mock.calls).toEqual([['data']]);
    expect(onError).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['a 503', unavailable],
    ['a network error', networkError],
  ])('asks again one second after %s and writes the answer', async (_name, failure) => {
    load.mockRejectedValueOnce(failure).mockResolvedValue('data');
    retryLoad(load, { onData, onError, onEnd });
    await answer();
    expect(onEnd).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);

    expect(load).toHaveBeenCalledTimes(2);
    expect(onData.mock.calls).toEqual([['data']]);
    expect(onError).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('makes six attempts after 0, 1, 3, 7, 15 and 30 s, then ends with the last error', async () => {
    load.mockRejectedValue(unavailable);
    retryLoad(load, { onData, onError, onEnd });
    await answer();

    const calls = [load.mock.calls.length];
    for (const pause of [1000, 2000, 4000, 8000, 15000]) {
      await jest.advanceTimersByTimeAsync(pause - 1);
      calls.push(load.mock.calls.length);
      await jest.advanceTimersByTimeAsync(1);
      calls.push(load.mock.calls.length);
    }
    expect(calls).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6]);
    expect(onError.mock.calls).toEqual([[unavailable]]);
    expect(onEnd).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(600000);
    expect(load).toHaveBeenCalledTimes(6);
    expect(onData).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([400, 401, 403, 404, 409, 429])('asks exactly once after a %d', async (statusCode) => {
    const refusal = { statusCode, message: 'refused' };
    load.mockRejectedValue(refusal);
    retryLoad(load, { onData, onError, onEnd });
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(load).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls).toEqual([[refusal]]);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('a load that throws ends with that error and is not repeated', async () => {
    const failure = new Error('no request was made');
    load.mockImplementation(() => {
      throw failure;
    });
    retryLoad(load, { onData, onError });
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(load).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls).toEqual([[failure]]);
  });

  it('takes the pauses it is given', async () => {
    load.mockRejectedValue(unavailable);
    retryLoad(load, { onData, onError, onEnd }, [50]);
    await answer();
    await jest.advanceTimersByTimeAsync(50);
    await jest.advanceTimersByTimeAsync(60000);

    expect(load).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls).toEqual([[unavailable]]);
  });

  describe('cancel', () => {
    it('during a pause: no further attempt, nothing written, the load is over', async () => {
      load.mockRejectedValueOnce(unavailable).mockResolvedValue('data');
      const cancel = retryLoad(load, { onData, onError, onEnd });
      await answer();
      cancel();
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(60000);

      expect(load).toHaveBeenCalledTimes(1);
      expect(onData).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('while an attempt is in flight: its answer is not written', async () => {
      load.mockResolvedValue('data');
      const cancel = retryLoad(load, { onData, onError, onEnd });
      cancel();
      await answer();

      expect(onData).not.toHaveBeenCalled();
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('while an attempt is in flight: its failure starts no pause', async () => {
      load.mockRejectedValue(unavailable);
      const cancel = retryLoad(load, { onData, onError });
      cancel();
      await answer();
      await jest.advanceTimersByTimeAsync(60000);

      expect(load).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });

    it('after the end and a second time: nothing more happens', async () => {
      load.mockResolvedValue('data');
      const cancel = retryLoad(load, { onData, onError, onEnd });
      await answer();
      cancel();
      cancel();

      expect(onEnd).toHaveBeenCalledTimes(1);
    });
  });

  describe('session', () => {
    let token: string | undefined;
    const session = () => token;

    beforeEach(() => (token = 'first'));

    it('writes the answer while the session is the same', async () => {
      load.mockResolvedValue('data');
      retryLoad(load, { onData, onError, onEnd, session });
      await answer();

      expect(onData.mock.calls).toEqual([['data']]);
    });

    it('drops the answer of an old session and asks again for the new one, without a pause', async () => {
      load
        .mockImplementationOnce(async () => {
          token = 'second';
          return 'data of the first';
        })
        .mockResolvedValue('data of the second');
      retryLoad(load, { onData, onError, onEnd, session });
      await answer();

      expect(load).toHaveBeenCalledTimes(2);
      expect(onData.mock.calls).toEqual([['data of the second']]);
      expect(onError).not.toHaveBeenCalled();
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('drops the failure of an old session too', async () => {
      load
        .mockImplementationOnce(async () => {
          token = 'second';
          throw { statusCode: 401, message: 'Unauthorized' };
        })
        .mockResolvedValue('data of the second');
      retryLoad(load, { onData, onError, onEnd, session });
      await answer();

      expect(onData.mock.calls).toEqual([['data of the second']]);
      expect(onError).not.toHaveBeenCalled();
    });

    it('ends without an answer when the session is gone', async () => {
      load.mockImplementation(async () => {
        token = undefined;
        return 'data of the first';
      });
      retryLoad(load, { onData, onError, onEnd, session });
      await answer();
      await jest.advanceTimersByTimeAsync(60000);

      expect(load).toHaveBeenCalledTimes(1);
      expect(onData).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('a session that changes with every answer ends after the bounded number of attempts', async () => {
      let count = 0;
      load.mockImplementation(async () => {
        token = `session ${++count}`;
        return 'data';
      });
      retryLoad(load, { onData, onError, onEnd, session });
      await answer();
      await jest.advanceTimersByTimeAsync(60000);

      expect(load).toHaveBeenCalledTimes(6);
      expect(onData).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onEnd).toHaveBeenCalledTimes(1);
    });
  });
});

describe('isRetryableLoadError', () => {
  it.each([
    [{ statusCode: 0 }, true],
    [{ statusCode: 500 }, true],
    [{ statusCode: 503 }, true],
    [{ statusCode: 599 }, true],
    [{ statusCode: 600 }, false],
    [{ statusCode: 499 }, false],
    [{ statusCode: 401 }, false],
    [{ statusCode: 403 }, false],
    [{ statusCode: 200 }, false],
    // The status of the answer itself decides where the body names another one.
    [{ statusCode: 401, httpStatus: 502 }, true],
    [{ statusCode: 503, httpStatus: 403 }, false],
    [new Error('something else'), false],
    [{}, false],
    [null, false],
    [undefined, false],
    ['503', false],
  ])('%p -> %p', (error, expected) => {
    expect(isRetryableLoadError(error)).toBe(expected);
  });
});
