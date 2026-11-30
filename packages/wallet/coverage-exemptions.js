/**
 * Coverage gate exemptions (CONTRIBUTING.md, "Coverage gate").
 *
 * Every file under `src/` must reach 100 % statements, branches, functions and lines. The files below predate
 * the gate and have not been shown to reach it yet. They are still collected and printed in the coverage
 * table, but they are not held to the threshold. This list may only shrink: remove a file as soon as its tests
 * cover it fully, and never add a file to it. New files are gated from their first commit.
 *
 * Only list files that contain runtime code. A type-only module (e.g. `src/providers/snapshot.ts`) compiles to
 * an empty module, produces no coverage data, and Jest fails the run on a per-file threshold it cannot match.
 * Such files stay collected, so they are gated automatically as soon as they gain runtime code.
 *
 * The comment on each entry names the gap at the time it was listed (open follow-up towards 100 % repo-wide).
 */
module.exports = [
  'src/derivation/bitcoin-keys.ts', // lines 62, 89, 96-97 and several branches uncovered
  'src/derivation/evm-keys.ts', // lines 18, 27 (error/fallback branches) uncovered
  'src/derivation/keyring.ts', // line 255 and some branches uncovered
  'src/derivation/v1.ts', // one branch (line 67) uncovered
  'src/passkey/ceremonies.ts', // line 334 and ~20 % of branches uncovered
  'src/passkey/ceremony-gate.ts', // lines 38-39 and one function uncovered
  'src/passkey/credential-cache.ts', // lines 32, 104-107; about half of the branches uncovered
  'src/passkey/diagnostics.ts', // lines 68-69 uncovered
  'src/passkey/platform.ts', // lines 162, 181 and some branches uncovered
  'src/passkey/webauthn-json.ts', // input-shape branches (lines 25-50, 83, 89-104) uncovered
  'src/providers/blocklist.ts', // line 33 (one function) uncovered
  'src/providers/chain-registry.ts', // lines 43, 79 uncovered
  'src/providers/dfx-data.ts', // line 30 and one function uncovered
  'src/providers/esplora.ts', // branches in lines 84-101, 163 uncovered
  'src/providers/price.ts', // line 58 (one function) uncovered
  'src/session/bitcoin-send.ts', // ten lines (155-549) and several functions uncovered
  'src/session/idle-lock.ts', // lines 83-84 and some branches uncovered
  'src/session/passkey-auth.ts', // lines 258, 324, 387, 442-443 uncovered
  'src/session/tab-lock.ts', // lines 35-36, 66-67, 71-72 (lock-contention paths) uncovered
  'src/session/wallet-api-auth.ts', // fourteen lines and several functions uncovered
  'src/signing/auto-signer.ts', // lines 62, 78 uncovered
  'src/signing/bip322.ts', // lines 142, 159-160 uncovered
  'src/signing/bitcoin-message.ts', // lines 18-21 uncovered
  'src/signing/bitcoin-psbt.ts', // coin-selection error path (catch of selectUTXO) uncovered
  'src/util/kv-store.ts', // browser storage backends (lines 79-161) untested, ~40 % covered
];
