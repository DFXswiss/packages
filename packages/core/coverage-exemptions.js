/**
 * Coverage gate exemptions (CONTRIBUTING.md, "Coverage gate").
 *
 * Every file under `src/` must reach 100 % statements, branches, functions and lines. The files below predate
 * the gate and have not been shown to reach it yet. They are still collected and printed in the coverage
 * table, but they are not held to the threshold. This list may only shrink: remove a file as soon as its tests
 * cover it fully, and never add a file to it. New files are gated from their first commit.
 */
module.exports = [
  'src/client/AuthApi.ts',
  'src/client/DfxApiClient.ts',
  'src/client/KycApi.ts',
  'src/client/PasskeyApi.ts',
  'src/client/PaymentLinksApi.ts',
  'src/client/SupportApi.ts',
  'src/client/TransactionApi.ts',
  'src/client/UserApi.ts',
  'src/client/WalletApi.ts',
  'src/client/WalletDataApi.ts',
  'src/definitions/aml.ts',
  'src/definitions/auth.ts',
  'src/definitions/compliance.ts',
  'src/definitions/kyc.ts',
  'src/definitions/passkey.ts',
  'src/definitions/route.ts',
  'src/definitions/support.ts',
  'src/definitions/transaction.ts',
  'src/definitions/user.ts',
  'src/definitions/wallet-api.ts',
  'src/definitions/wallet-data.ts',
  'src/utils.ts',
  'src/validations.ts',
];
