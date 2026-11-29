/**
 * Coverage gate exemptions (CONTRIBUTING.md, "Coverage gate").
 *
 * Every file under `src/` must reach 100 % statements, branches, functions and lines. The files below predate
 * the gate and have not been shown to reach it yet. They are still collected and printed in the coverage
 * table, but they are not held to the threshold. This list may only shrink: remove a file as soon as its tests
 * cover it fully, and never add a file to it. New files are gated from their first commit.
 */
module.exports = [
  'src/contexts/asset.context.tsx',
  'src/contexts/auth.context.tsx',
  'src/contexts/bank-account.context.tsx',
  'src/contexts/dfx.context.tsx',
  'src/contexts/fiat.context.tsx',
  'src/contexts/language.context.tsx',
  'src/contexts/payment-routes.context.tsx',
  'src/contexts/session.context.tsx',
  'src/contexts/support.context.tsx',
  'src/contexts/user.context.tsx',
  'src/hooks/account-access.hook.ts',
  'src/hooks/api-session.hook.ts',
  'src/hooks/asset.hook.ts',
  'src/hooks/auth.hook.ts',
  'src/hooks/bank-account.hook.ts',
  'src/hooks/buy.hook.ts',
  'src/hooks/fiat.hook.ts',
  'src/hooks/kyc.hook.ts',
  'src/hooks/passkey.hook.ts',
  'src/hooks/payment-routes.hook.ts',
  'src/hooks/sell.hook.ts',
  'src/hooks/store.hook.ts',
  'src/hooks/support.hook.ts',
  'src/hooks/swap.hook.ts',
  'src/hooks/transaction.hook.ts',
  'src/hooks/user.hook.ts',
  'src/hooks/wallet-api.hook.ts',
  'src/support-messages.ts',
];
