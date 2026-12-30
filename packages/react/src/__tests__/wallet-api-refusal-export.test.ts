import { ApiException, unfinishedOpenCryptoPayIds, walletApiRefusal } from '../index';

describe('unfinishedOpenCryptoPayIds through @dfx.swiss/react', () => {
  it('is exported from the package root', () => {
    expect(unfinishedOpenCryptoPayIds({ unresolvedPayment: null, outgoing: [] })).toEqual([]);
  });
});

describe('walletApiRefusal through @dfx.swiss/react', () => {
  it('is exported from the package root and reads a wallet-api refusal', () => {
    expect(
      walletApiRefusal(new ApiException(409, 'PaymentUnresolved', 'PaymentUnresolved', undefined, true, 'p', 'Wait.')),
    ).toEqual({
      statusCode: 409,
      code: 'PaymentUnresolved',
      userMessage: 'Wait.',
      retryable: true,
      prepareId: 'p',
    });
  });
});
