/**
 * Coverage gate exemptions (CONTRIBUTING.md, "Coverage gate").
 *
 * Every file under `src/` must reach 100 % statements, branches, functions and lines. The files below predate
 * the gate and have not been shown to reach it yet. They are still collected and printed in the coverage
 * table, but they are not held to the threshold. This list may only shrink: remove a file as soon as its tests
 * cover it fully, and never add a file to it. New files are gated from their first commit.
 */
module.exports = [
  'src/derivation/bitcoin-keys.ts',
  'src/derivation/evm-keys.ts',
  'src/derivation/keyring.ts',
  'src/derivation/public-data.ts',
  'src/derivation/spark-keys.ts',
  'src/derivation/v1.ts',
  'src/passkey/ceremonies.ts',
  'src/passkey/ceremony-gate.ts',
  'src/passkey/credential-cache.ts',
  'src/passkey/diagnostics.ts',
  'src/passkey/errors.ts',
  'src/passkey/platform.ts',
  'src/passkey/webauthn-json.ts',
  'src/providers/blocklist.ts',
  'src/providers/chain-registry.ts',
  'src/providers/dfx-data.ts',
  'src/providers/esplora.ts',
  'src/providers/price.ts',
  'src/providers/snapshot.ts',
  'src/session/bitcoin-send.ts',
  'src/session/idle-lock.ts',
  'src/session/passkey-auth.ts',
  'src/session/tab-lock.ts',
  'src/session/wallet-api-auth.ts',
  'src/signing/auto-signer.ts',
  'src/signing/bip322.ts',
  'src/signing/bitcoin-message.ts',
  'src/signing/bitcoin-psbt.ts',
  'src/util/kv-store.ts',
];
