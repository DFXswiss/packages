import {
  sparkSendSizeError,
  sparkStateSizeError,
  sparkSendSwapError,
  sparkStateSignError,
  WALLET_SPARK_SEND_SIZE_ERROR_CODES,
  WALLET_SPARK_SEND_SWAP_ERROR_CODES,
  WALLET_SPARK_STATE_SIGN_ERROR_CODES,
  WALLET_SPARK_STATE_SIZE_ERROR_CODES,
  type WalletSparkRefusalCode,
  type WalletSparkRefusalRequest,
  type WalletSparkSend,
  type WalletSparkSendSizeErrorCode,
  type WalletSparkSendSwap,
  type WalletSparkSendSwapErrorCode,
  type WalletSparkStateSignErrorCode,
  type WalletSparkStateSizeErrorCode,
} from '../index';

/**
 * The codes of wallet-api for a signature that cannot be had because of its size (its branch
 * `fix/spark-sync-leaf-cap`): the device's refusal code after a 413, the error codes a send ends with, and the error
 * codes of the wallet state for a claim.
 */
describe('Spark size error codes', () => {
  it('has the refusal code a device answers a 413 SparkAnswerTooLarge with', () => {
    const code: WalletSparkRefusalCode = 'answer-too-large';
    const body: WalletSparkRefusalRequest = { code };
    expect(body).toEqual({ code: 'answer-too-large' });
  });

  it('names the two error codes of a send and the two of the wallet state', () => {
    const send: WalletSparkSendSizeErrorCode[] = ['leaf-limit', 'answer-too-large'];
    const state: WalletSparkStateSizeErrorCode[] = ['claim-leaf-limit', 'claim-answer-too-large'];
    expect([...WALLET_SPARK_SEND_SIZE_ERROR_CODES]).toEqual(send);
    expect([...WALLET_SPARK_STATE_SIZE_ERROR_CODES]).toEqual(state);
  });

  it.each([
    ['leaf-limit', 'leaf-limit'],
    ['answer-too-large', 'answer-too-large'],
    ['claim-leaf-limit', undefined],
    ['user-declined', undefined],
    ['', undefined],
    [null, undefined],
    [undefined, undefined],
  ])('reads the size error of a send with errorCode %p as %p', (errorCode, expected) => {
    expect(sparkSendSizeError({ errorCode })).toBe(expected);
  });

  it.each([
    ['claim-leaf-limit', 'claim-leaf-limit'],
    ['claim-answer-too-large', 'claim-answer-too-large'],
    ['leaf-limit', undefined],
    ['sync-failed', undefined],
    [null, undefined],
    [undefined, undefined],
  ])('reads the size error of a wallet state with errorCode %p as %p', (errorCode, expected) => {
    expect(sparkStateSizeError({ wallet: { errorCode } })).toBe(expected);
  });
});

/**
 * The codes of wallet-api for a send whose device was handed nothing to sign, or whose leaf swap did not go as the
 * user confirmed it (its docs/spark-spike.md, sections 6.3 and 6.4), and the wallet state code of a claim without leaf
 * data.
 */
describe('Spark swap and sign-context error codes', () => {
  it('names the error codes of a send and the one of the wallet state', () => {
    const send: WalletSparkSendSwapErrorCode[] = [
      'sign-context',
      'package-value',
      'swap-cap',
      'swap-not-minimal',
      'swap-changed',
      'swap-incomplete',
      'swap-interrupted',
    ];
    const state: WalletSparkStateSignErrorCode[] = ['claim-sign-context'];
    expect([...WALLET_SPARK_SEND_SWAP_ERROR_CODES]).toEqual(send);
    expect([...WALLET_SPARK_STATE_SIGN_ERROR_CODES]).toEqual(state);
  });

  it.each([
    ['sign-context', 'sign-context'],
    ['package-value', 'package-value'],
    ['swap-cap', 'swap-cap'],
    ['swap-not-minimal', 'swap-not-minimal'],
    ['swap-changed', 'swap-changed'],
    ['swap-incomplete', 'swap-incomplete'],
    ['swap-interrupted', 'swap-interrupted'],
    ['claim-sign-context', undefined],
    ['leaf-limit', undefined],
    ['swap', undefined],
    ['', undefined],
    [null, undefined],
    [undefined, undefined],
  ])('reads the swap error of a send with errorCode %p as %p', (errorCode, expected) => {
    expect(sparkSendSwapError({ errorCode })).toBe(expected);
    // A size error is none of them, and the other way round.
    if (expected) expect(sparkSendSizeError({ errorCode })).toBeUndefined();
  });

  it.each([
    ['claim-sign-context', 'claim-sign-context'],
    ['sign-context', undefined],
    ['claim-leaf-limit', undefined],
    [null, undefined],
    [undefined, undefined],
  ])('reads the sign-context error of a wallet state with errorCode %p as %p', (errorCode, expected) => {
    expect(sparkStateSignError({ wallet: { errorCode } })).toBe(expected);
  });

  it('carries the leaf swap of a send: its value, and when the user confirmed it', () => {
    const waiting: WalletSparkSendSwap = { sats: 16384, confirmedAt: null };
    const confirmed: WalletSparkSendSwap = { ...waiting, confirmedAt: '2026-12-15T10:00:00.000Z' };
    const send: Pick<WalletSparkSend, 'status' | 'package' | 'swap'> = {
      status: 'prepared',
      package: null,
      swap: waiting,
    };
    expect(send.swap).toEqual({ sats: 16384, confirmedAt: null });
    expect({ ...send, swap: confirmed }.swap?.confirmedAt).toBe('2026-12-15T10:00:00.000Z');
    const none: Pick<WalletSparkSend, 'swap'> = { swap: null };
    expect(none.swap).toBeNull();
  });
});
