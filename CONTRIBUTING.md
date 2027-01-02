# Contributing

This repository is a [Lerna](https://lerna.js.org/) monorepo that publishes several
packages to npm:

- `@dfx.swiss/core`
- `@dfx.swiss/react`
- `@dfx.swiss/react-components`
- `@dfx.swiss/bip322-multisig`
- `@dfx.swiss/wallet`
- `@dfx.swiss/waystone` (applies the [Waystone standard](https://waystone.info/standard/); depends on no other package of
  this workspace and on no React, which its `.eslintrc.json` and tests enforce; `@dfx.swiss/wallet` depends on it)

waystone.info alone defines the Waystone standard. The packages here follow it: a rule, version or chain parameter of
Waystone in this repository is a copy of the standard's, never one of our own.

The packages are consumed as pinned npm dependencies by other DFX.swiss apps (e.g.
`DFXswiss/app`), so breaking changes ripple downstream through those version
pins. Keep public APIs stable where possible and flag breaking changes explicitly.

## Setup

```bash
npm install
```

Dependencies across the workspace are managed with npm workspaces + Lerna. PR CI and
publishing run on Node 24.x (see `.github/workflows/pr.yaml` and `publish.yaml`); use
Node 24 locally as well (Lerna 9 requires Node `^20.19 || ^22.12 || >=24`).
`@dfx.swiss/bip322-multisig` additionally declares `engines.node >= 18`.

## Build & Test

Commands run across all packages via Lerna (the same tasks CI uses; locally they always cover every package):

```bash
npx lerna run lint          # ESLint
npx lerna run format:check  # Prettier (verify only)
npx lerna run build         # tsc -b per package
npx lerna run test          # Jest (packages that define a test script)
```

Per-package scripts are also available from within a package directory
(`packages/<name>`):

```bash
npm run build          # tsc -b ./tsconfig.build.json
npm run lint           # eslint src
npm run lint:fix       # eslint src --fix
npm run format         # prettier --write src
npm run format:check   # prettier --check src
npm run test           # jest; core, react and wallet run jest --coverage (gate below)
npm run clean          # remove dist/ and build info
```

The same Lerna tasks used by CI can be run across all packages locally. In CI,
develop PRs run those tasks only for packages changed since the merge base
(`--since`). Apply the `ci:full` label to force a full run; adding or removing
`ci:full` reruns the workflow, any other label does not (see "GitHub Actions"). Pushes to `develop` or `staging`, `workflow_dispatch`, paths
containing characters outside `A-Za-z0-9._/-`, infrastructure
(`lerna.json`, root `package.json` / `package-lock.json`, root `tsconfig*.json`,
`.eslintrc.json`, `.prettierrc`, `.github/workflows/`, `scripts/pr-ci-scope.sh`, which decides the scope,
`scripts/pr-ci-selected.sh`, which decides whether a reduced run tests the wallet and checks React 19,
`scripts/check-react-19.sh`, which is that check, `scripts/ci-install-key.mjs`, the key of the reused packages
(see "GitHub Actions"),
`scripts/coverage-exemptions-processor.js`, which the Jest config of core, react and wallet loads, and
`scripts/version-commit.mjs`, `scripts/shared-version.mjs`, `scripts/release-ancestry.sh` and
`scripts/record-staging-in-develop.sh`, which the wallet tests run),
and any deleted file
under `packages/` also trigger a full run.

## Code style

- **TypeScript** everywhere; each package builds with `tsc -b ./tsconfig.build.json`.
- **Prettier** (`.prettierrc`): single quotes, trailing commas (`all`), print width 120.
- **ESLint** (`.eslintrc.json`): the project-specific rules are set to error — e.g.
  `no-console` (outside tests/stories) and unused vars (prefix intentionally unused
  ones with `_`). Rules inherited at warn level from the shared configs do not fail
  lint or CI — still, do not introduce new ESLint warnings.
- Format and lint before committing: `npm run format` and `npm run lint:fix`.
- `@dfx.swiss/wallet` builds with its own TypeScript 5 from its `devDependencies` (the
  workspace root has TypeScript 4.9) and may load the Breez and WalletConnect SDKs only
  through a dynamic `import()` in `src/spark/loader.ts` and `src/walletconnect/loader.ts`
  (enforced by its `.eslintrc.json` and `no-static-sdk-import.test.ts`). Both SDKs can open
  their own connections and are therefore subject to the wallet client rule below; of the
  Breez SDK the wallet uses only the local signers, which open none. The hardware wallet SDKs
  (`@ledgerhq/*`, `ledger-bitcoin`, `@trezor/*`, `@bitboxswiss/bitbox-api`) are optional peer dependencies of the
  hardware signers (subpath exports `@dfx.swiss/wallet/hardware/*`) and load the same way, each only in
  its own module of `src/hardware/sdk/`, which only its signer imports, so an app bundles only the SDKs
  of the signers it imports.

## Wallet client rule

The passkey wallet (`@dfx.swiss/wallet`, and the wallet calls of `@dfx.swiss/core` and
`@dfx.swiss/react`) talks to wallet-api only, through `WalletApi` (in the app also
`useWalletApi`) below `<api>/v1/wallet/`. It calls no other service directly: no Esplora,
no mempool.space, no CoinGecko, no RPC node, no third-party SDK with its own connections,
no other DFX API client. The rule is binding; see
[packages/wallet/README.md](packages/wallet/README.md#wallet-client-rule-binding) and the
architecture rule of DFXswiss/wallet-api. A pull request that adds such a call is
rejected. `packages/wallet/src/__tests__/wallet-api-only.test.ts` and
`packages/core/src/__tests__/wallet-api-base-url.test.ts` check it as part of `npm test`.
Today's violations have one place, `KNOWN_VIOLATIONS` in the first test, each as the exact
`file:line: finding`. The test compares them as multisets: it passes with exactly these,
fails on any new one (also a repeat of a listed kind), and fails on a listed one that is
gone. The list only shrinks; an added entry is rejected. One change of an entry is allowed:
when an edit moves a listed line, its entry gets the new line number, with the same file
and the same finding text. A type-only use of a client and a value use have different
finding texts, so a listed type-only import turned into a value import is a new violation.
Subpaths of `@dfx.swiss/core` count like the package. `@dfx.swiss/wallet` has no value
import of `@dfx.swiss/react`, also not `useWalletApi`: the package uses no React, and the
React hooks reach the DFX API; `useWalletApi` is the route for the app.

What the check reports, besides the imports above (the same list as in the wallet README):

- an import, `import()` or `require` of a module on the list `NETWORK_MODULES` in the test:
  the Node.js network modules (`http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`), the
  HTTP and socket clients `axios`, `undici`, `node-fetch`, `cross-fetch`, `isomorphic-fetch`,
  `ky`, `got`, `ws`, `isomorphic-ws` and `socket.io-client`, `ethers`, `viem`, `web3`, and
  the `@breeztech/`, `@reown/` and `@walletconnect/` packages, and the hardware wallet SDKs
  `@ledgerhq/`, `ledger-bitcoin`, `@trezor/` and `@bitboxswiss/` (exempt only as the extension below
  says); another package with its own connections is for the review;
- `import()`, `require` and `import x = require()` with a computed module name or a URL
  (`https:`, `data:`); `require` used other than as a direct call, `module.require`,
  `globalThis.require` and `createRequire` (by name, imported, also under a string name,
  as a property of the module object, or read from it by destructuring);
- the network globals `fetch`, `WebSocket`, `WebSocketStream`, `XMLHttpRequest`,
  `EventSource`, `sendBeacon`, `fetchLater`, `WebTransport`, `RTCPeerConnection`, `Image`,
  `Worker`, `SharedWorker`, `importScripts`, `serviceWorker` and `caches`: by name, through a
  global object (`globalThis`, `window`, `self`, `navigator`, `global`, `top`, `parent`,
  `frames`, `opener`, a frame such as `window[0]` or `window['0']`, `document.defaultView`, chains of them
  such as `window.navigator.sendBeacon`, also inside `(0, …)`), by bracket access with a
  written-out key (`globalThis['fetch']`), and by destructuring in a declaration, a
  parameter default, an assignment or a `for … of` over an array of global objects, also
  nested, with defaults (`{ navigator: { sendBeacon } = {} }`) and in nested arrays
  (`[[{ fetch }]] = [[globalThis]]`);
- a computed property of a global object, and copying one with `...rest` or
  `{ ...globalThis }`;
- code from a string: `eval` and `Function` in any use, also through a global object
  (`globalThis.eval`, `window['Function']`, `const { eval: e } = globalThis`), and
  `setTimeout` or `setInterval` whose first argument is a string, a template (also a
  tagged one), a `+` of strings or a call.

**Extension for hardware wallets (device transport only).** The one module allowed to load SDKs
with their own connections besides the listed violations is `src/hardware/` of `@dfx.swiss/wallet`
(the subpath exports `@dfx.swiss/wallet/hardware/*`, never imported by the passkey wallet): Ledger,
Trezor (Trezor Connect, which runs in Trezor's own page or Trezor Suite) and BitBox02 SDKs, to read
an account xpub, show an address, and sign a PSBT or a key proof the package checked. Wallet data still comes only
from wallet-api, and signed transactions go to wallet-api. The check lists these modules in
`NETWORK_MODULES` and exempts exactly one import per SDK, each in its own module of `hardware/sdk/`,
one entry per module in `HARDWARE_TRANSPORT_EXEMPTIONS` of the same test; an entry that is not found fails it, any other
finding in `src/hardware/` counts as usual, and `KNOWN_VIOLATIONS` is not touched. Details:
[packages/wallet/README.md](packages/wallet/README.md#hardware-wallets).

**Exception for scan to pay (owner decisions D1 and D2 of 2026-12-17).** Two requests of the device itself are
allowed besides wallet-api, both only for a Lightning payment the user scanned and both through the `get` the app
passes (`lnurlDirectCheck: { get }`); the package itself still calls no network global, so the check above is
unchanged:

- **D1, the direct check:** "after the user's yes the device fetches the invoice from the DFX API itself, host from
  its own fixed list, host and link id from the scanned text, signs only on exact match" (`checkSparkLnurlDirect` in
  `spark/device/spark-lnurl-check.ts`; the host list is `SPARK_LNURL_DIRECT_HOSTS` of the package, never a server answer).
- **D2, Lightning addresses and LNURL-pay of any host:** "the device fetches pay request and invoice from the scanned
  host and pays exactly that invoice" (`fetchSparkLnurlPayRequest` and `fetchSparkLnurlInvoice`; extended on 21.12.:
  the pay request comes from the scanned host, the invoice from its callback; a callback on another host
  must be a public name over https on the default port, a local host of `loc` only on the pay request's own origin).

Neither request carries wallet data, a key or a session token, and neither answer is trusted: the device signs only a
package that pays exactly the invoice it checked. Details:
[packages/wallet/README.md](packages/wallet/README.md#wallet-client-rule-binding).

Everything else that reaches the network or runs code the check cannot read is for the
review to reject. That is, among others: the global object or one of the names above
passed on under another name (`const g = globalThis; g.fetch()`, `const st = setTimeout`),
a string passed to a timer through a variable, `Reflect.get` and `Reflect.construct`, the
constructor of a function (`(async () => {}).constructor`), navigation (`location.href`,
`window.open`), DOM elements that load from a URL, and calls through an injected client
whose type-only import is a listed violation (C2 to C5: the listed entry covers the
import, not each call).

Wallet data (balances, history, prices, fees, the blocklist) never comes through the DFX
API; the DFX login for buy and sell in the app is the only exception and does not cover
it. Spark has no exception besides D1 and D2 above: the Breez SDK runs in the sync service of wallet-api,
and the device only signs, through wallet-api (the Spark switch of `walletFamilies` in
`src/config/environments/<env>.ts` of wallet-api, received as `families.spark` of `GET /v1/wallet/config`).
`spark/loader.ts` stays a known violation (C7) because it still imports the SDK module for
the device's local signers; those open no connection, which
`packages/wallet/src/__tests__/spark/spark-real-sdk.test.ts` proves with the real SDK.
A lookup of a payment link of the DFX API goes through
wallet-api, which answers from its database; only its sync service contacts the DFX API
for it, and the device checks the invoice once more itself (D1 above). A Lightning address
or LNURL-pay of another host is fetched by the device itself (D2 above). Every path segment a caller passes to `WalletApiUrl` is encoded, and a `.` or
`..` segment is refused, so no call leaves `<api>/v1/wallet/`.

## Password wallets are equal to PRF wallets

**A password wallet is a full passkey wallet.** This is binding, decided by the owner on
2026-12-11, and every review checks it: "Password-protected wallets must be absolutely equal
to passkey wallets. With a passkey that has PRF, the PRF module signs (unlocks the key
material); with a passkey without PRF, the password signs." The same rule is in the
CONTRIBUTING.md of DFXswiss/app. DFXswiss/wallet-api's CONTRIBUTING.md has no such section; its README.md
("Transaction confirmation") carries the owner's decision of 2026-12-15 below.

1. An account of the passkey wallet keeps its seed in one of two ways (wallet-api
   `seedProtection`): `prf`, derived from the PRF output of the passkey (`WalletApiAuth`), or
   `password`, a ciphertext opened with the personal password (`PasswordWallet`). The two
   differ in one thing only: the factor that unlocks the secrets. Everything
   `@dfx.swiss/wallet` offers a PRF session it offers a password session alike.
2. Where a function needs a key to encrypt, open or sign (the wallet seed, imported seeds,
   imported private keys, every later secret), the password key (`PasswordWallet.slotKey()`,
   kind `passphrase`) takes the role that the PRF slot key (kind `passkey-prf`) has for an
   account with PRF. `ImportedWallets`, `WalletManagement`, the request builders and every
   later class or function that takes a `SecretSlotKey` accept both kinds alike. Where a PRF
   session confirms with its passkey, a password session takes the password. When a password
   session holds no key (after `unlockOnDevice`), the function fails with an error the app can
   answer by asking for the password; the feature does not disappear.
3. A violation is anything that leaves a password session with less than a PRF session: a
   function or class that refuses a `passphrase` key or checks for `passkey-prf`, PRF output,
   the login state `unlocked` or `seedProtection === 'prf'` without the same path for a
   password session; an error that names PRF or the passkey for a feature (such as
   `import-unavailable-no-prf` or `private-key-needs-passkey`); and a capability of a PRF session (a flow, an export, a
   restore) that has no counterpart for a password session.
4. Allowed differences are only those of the factor itself: registering a password account,
   creating, unlocking and changing the password, `rememberOnDevice` and its companions, and
   the derivation of the key (Argon2id from the password, HKDF from the PRF output). Any other
   difference needs a decision of the owner, written into this section.

   Decision of the owner of 2026-12-15, in his words: "wenn ich eine transaktion mache, will ich
   immer mit passkey bestätigen müssen, bei passkey ohne PRF soll Passkey alleine reichen" (every
   transaction is confirmed with the passkey; for a passkey without PRF the passkey alone is
   enough). So the passkey confirmation of a transaction (`BitcoinSend`'s `confirmTransaction`,
   `WalletApiAuth.transactionConfirmation`; its only switch is wallet-api's feature
   `transactionPasskeyConfirmation`, and no app has a switch of its own for it) is the same
   passkey ceremony for a PRF session and a password
   session: a password session does not take its password for it while the wallet is open. This
   differs from item 2 ("Where a PRF session confirms with its passkey, a password session takes
   the password") for this confirmation only; the ceremony opens no secret and evaluates no PRF: its
   request carries no PRF extension (`PasskeyCeremonies.assert` with `withoutPrf`), so a passkey without
   PRF confirms exactly like one with it, and no PRF output is read, kept or sent.

   Decision of the owner of 2026-12-15 on e-mail accounts (an account that signs in with an e-mail
   address and a password and has no passkey, `EmailPasswordWallet`), in his words: "Wherever the
   wallet asks for a passkey to confirm (payment, sell, cancellation, signing, opening), an e-mail
   account confirms with its wallet password, checked on the device
   (PasswordWallet.slotKeyFromPassword); a wrong password signs nothing." So for an e-mail session the
   passkey confirmation (`WalletApiAuth.transactionConfirmation` and `deviceConfirmation`, which answer
   `credential-required` without a passkey) is replaced by the wallet password: `emailPasswordConfirmer`
   is the `confirmTransaction` gate of `BitcoinSend`, and `confirmWithPassword` every other
   confirmation. wallet-api accepts this for e-mail accounts (DFXswiss/wallet-api#176, its README
   "Transaction confirmation", "E-mail accounts"; DFXswiss/wallet-api#183 stores the key): the password
   also signs the one-time challenge of `confirm/begin` with an Ed25519 confirmation key derived from
   it (wallet-api holds only its public key, sent at register, at a password change and at the login of
   an account without one), so wallet-api checks the confirmation of a prepared payment as it checks a
   passkey assertion, and no confirmation can be replayed.

5. A pull request that adds or changes a feature of `@dfx.swiss/wallet` states in its body how
   a password session gets it, or that it needs no key. Its tests run it with a `passkey-prf`
   key and with a `passphrase` key, or with a PRF session and with a password session.
6. Reviews report every violation as a defect, also one that a change only keeps or copies.
   The violations known when this rule was written are listed in pull request #324. They are
   fixed in pull requests of their own; no new one may be added, and a pull request that
   changes such a place brings it in line.

## Adding or changing an API call

An API call reaches consumers through several files in up to three packages, and they change in
the same pull request (as in #270, #271, #276 and #287):

- `@dfx.swiss/core`: the route and types in `src/definitions/<area>.ts`, the method of the client in
  `src/client/<Area>Api.ts`, and every new public name in `src/definitions/index.ts` (or
  `src/client/index.ts`) and in `src/index.ts`;
- `@dfx.swiss/react`: the re-export in `src/definitions/<area>.ts`, the hook in
  `src/hooks/<area>.hook.ts` and every new public name in `src/index.ts`;
- `@dfx.swiss/wallet`: `src/index.ts` when the wallet offers it.

The tests of a new or changed client method and hook check the route, the method and the payload,
and must import what they test the way a consumer does, through the package root (`../index`, or
`@dfx.swiss/core` in react and wallet), so that a missing export fails them. Most existing tests
import deep paths and do not guard the exports; nothing enforces this rule yet, so the review checks
it. A name that only a deep import reaches is not part of the public API.

## Passkey wallet: permanent RP ID and frozen derivations

**Both rules below are binding, approved by the owner on 2026-12-11, and every review checks them.** The seed of a PRF
wallet exists nowhere but in the PRF output of its passkey, and that output depends on the RP ID and on every input of
the derivation. Changing either makes every wallet of an environment unreachable, on every device and in every later
client (browser extension, Android, iOS, desktop). The same rules are in the CONTRIBUTING.md of DFXswiss/wallet-api and
DFXswiss/app.

### The WebAuthn RP ID is permanent

1. The RP IDs are `app.dfx.swiss` (PRD), `stg-app.dfx.swiss` (STG) and `dev-app.dfx.swiss` (DEV)
   (`packages/wallet/src/config/environment.ts:13-27`; wallet-api `src/config/relying-party.ts:8-13` and README.md
   lines 434-449). They never change. A passkey is bound to its RP ID for good, and the seed of a PRF wallet comes from
   the PRF output of that passkey (`packages/wallet/src/derivation/v1.ts:12-48`), so a new RP ID would orphan every
   passkey and every wallet of its environment. `localhost` (LOC, and a DEV or STG build on a developer's machine,
   `rpIdFor` in `environment.ts:40-43`) is for development and holds no customer wallet.
2. `dfx.swiss` is never an RP ID, and neither is any other parent of `app.dfx.swiss`: a page may request a ceremony for
   its own host or any registrable parent of it, so with `dfx.swiss` every subdomain of DFX could request the PRF output
   and derive the seed.
3. The domain `app.dfx.swiss` is never given up, let lapse or put to another use. No code of a third party is ever
   hosted under it, and no other host that serves code lives below it (CONTRIBUTING.md of DFXswiss/app, section
   "Staging"). Its host must always be able to serve static files under `/.well-known/` with status 200, without a
   redirect and as `application/json`: later clients prove there that they belong to the RP ID (`assetlinks.json` for
   Android, `apple-app-site-association` for iOS and macOS, `webauthn` for related origins).
4. Later clients join through the same RP ID, never through a new one: a browser extension with a host permission for
   the RP ID's host, an Android app through Digital Asset Links, an iOS or macOS app through Associated Domains, another
   web origin through Related Origin Requests. Each signs in with the same passkey and derives the same seed. The
   package takes the RP ID only from `RP_IDS` of the build's environment (`rpIdFor`), never from a server, a URL or user
   input. A pull request that adds a second RP ID for an existing environment is rejected.

### Frozen derivations and formats

5. Version 1 of the following is frozen. Changing an input, a constant, an order or an encoding changes or breaks every
   wallet or every stored secret:
   - Seed derivation v1 (`packages/wallet/src/derivation/v1.ts:12-24`, `:32-48`, `:75-77`): PRF input
     (`prf.eval.first`, `passkey/ceremonies.ts:94-95`) is SHA-256 of the UTF-8 label `dfx.swiss/passkey-seed/prf/v1`;
     HKDF-SHA-256 over the 32-byte PRF output with salt `dfx.swiss/passkey-seed/hkdf/v1` and info `bip39-entropy-128`
     gives 16 bytes of entropy, 12 English BIP-39 words, with the empty BIP-39 passphrase. The known-answer vectors in
     `packages/wallet/src/__tests__/fixtures/derivation-v1.json` pin it.
   - The key of a `passkey-prf` slot of an encrypted secret (`encrypted-secret/encrypted-secret.ts:33-36`, `:274-309`):
     PRF input (`prf.eval.second`) is SHA-256 of `dfx.swiss/encrypted-secret/prf/v1`; HKDF-SHA-256 with salt
     `dfx.swiss/encrypted-secret/kek/v1` and info `passkey-prf|<wallet account id>|<credential id>` gives an
     AES-256-GCM key.
   - Envelope v1 (`encrypted-secret.ts:7-36`, `:162-173`, `:258-272`): a random 256-bit data key, AES-256-GCM with a
     12-byte nonce and a 128-bit tag, and these associated data (AAD) of the payload and of a slot:

     ```text
     dfx.swiss/encrypted-secret|v1|payload|<purpose>|<wallet account>|<secret id>
     dfx.swiss/encrypted-secret|v1|slot|<purpose>|<wallet account>|<secret id>|<slot id>|<kind>|<binding>
     ```

     The binding is the credential id of a `passkey-prf` slot, or the Argon2id parameters of a `passphrase` slot as
     JSON without white space, fields in exactly the order `name, version, memoryKiB, iterations, parallelism, salt`
     (`encrypted-secret.ts:56-64`, `:225`, `:249-251`). The password key is Argon2id version 0x13 with one lane and 32
     bytes of output, over the password in Unicode NFKC as UTF-8 (`passphrase.ts:26-49`, `:101-106`).

   - The payload of a password wallet's seed (`password-wallet/password-wallet.ts:91-129`): the UTF-8 JSON
     `{ t: 'wallet-seed', v: 1, mnemonic, createdAt }`, 12 English words.
   - The derivation paths (`derivation/bitcoin-keys.ts:12-18`, `:48-51`; `derivation/evm-keys.ts:9-13`;
     `derivation/keyring.ts:99-110`): Bitcoin BIP-84 `m/84'/0'/0'` on mainnet (`m/84'/1'/0'` on testnet4, regtest and Mutinynet)
     with receive chain 0 and change chain 1; EVM `m/44'/60'/0'/0/i`; the Spark identity `m/8797555'/1'/0'`
     (`derivation/spark-keys.ts:10`).
   - The key of the wallet in a multisig wallet of own keys (`multisigAccountPath` in `derivation/bitcoin-keys.ts`,
     `KeyRing.bitcoinMultisigAccount`; approved by the owner on 2026-12-29): BIP-48 account 0 for native segwit,
     `m/48'/0'/0'/2'` on mainnet and `m/48'/1'/0'/2'` on testnet4, regtest and Mutinynet, from the same BIP-39 seed, with
     receive chain 0 and change chain 1. The known-answer vectors are in
     `packages/wallet/src/__tests__/multisig-keys.test.ts`, their keys and addresses in `multisig-fixtures.ts` there.

6. Every input of a derivation, a key or an associated data is a constant that is the same on every platform, or an
   input of the user (the PRF output, the password) or an id wallet-api stores (wallet account, credential, secret and
   slot ids, the Argon2id parameters). Nothing specific to an origin, a host, a browser, an operating system, a device
   or an app build enters it: no origin or RP ID text, user agent, client data, authenticator data, credential public
   key, device id or local setting.
7. A change comes only as a new version beside the old one: new labels (`.../v2`), a new `v` of the envelope or of the
   payload, a new path added beside the old ones, each with known-answer vectors of its own. Old versions stay readable
   forever: no version is removed, the v1 vectors never change, and nothing rewrites a stored secret into a new version
   without its owner's unlock. A PRF wallet of v1 stays on v1; moving it would need a new seed and a transfer of its
   coins, which only the owner decides.
8. A new `passphrase` slot asks for at most 256 MiB of Argon2id memory (`PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB`,
   `encrypted-secret.ts:228-246`; wallet-api `MAX_KDF_MEMORY_KIB`), because phones and browser extensions run Argon2id
   in one JavaScript thread and must unlock what a desktop set up; the defaults are 64 MiB and 3 passes
   (`passphrase.ts:20-21`). A stored slot of up to 1 GiB, the former ceiling, still opens (`PASSPHRASE_KDF_LIMITS`), and
   a password change moves it to the parameters of a new slot; until then no further secret is wrapped under its key
   (`invalid-kdf`). Raising the ceiling needs the owner's decision.
9. A pull request that changes anything listed in 5 to 8 other than by a new version beside it, or that changes a
   known-answer vector of v1, is rejected; reviews report it as a defect.

## Feature switches

The rules for feature switches are those of A38
([Feature switches](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches)).

Local facts: this repository has no feature switches of its own. `DEFAULT_REGTEST_ENVS`
(`packages/wallet/src/config/environment.ts`) is a per-environment list, but no feature switch: it is a fixed
safety rule (decision D28: Bitcoin and Spark regtest are never offered in production and are refused in code whatever
the list says; by default only LOC, and the network of the wallet-api wallet is never regtest in DEV, STG or PRD; the app may
override the list), so it stays outside this rule. So is `WAYSTONE_TRIPLE_ENVS`
(`packages/wallet/src/waystone/triple-wallet.ts`): the stable Waystone identity, which derives keys of a test network
only, opens on DEV, STG and PRD where the app names the environment; it is the sole exception to the refusal of regtest
on PRD, and its gate opens no other regtest path. The switches the packages follow are
`walletFamilies`, `walletLookups` and `walletFeatures` in `src/config/environments/<env>.ts` of
DFXswiss/wallet-api, the three switch groups of its `EnvironmentConfig`. The
packages receive the families as `families` of `GET /v1/wallet/config` (for example `families.spark`, passed
as `enabled` of `SparkDeviceSession`). The endpoint also answers the feature switches under `features`
(`WalletConfig.features` of `@dfx.swiss/core`, optional, absent from an older wallet-api). The packages learn that a
feature is off from 403 `WalletFeatureDisabled` of its routes; they read `features` only where a request to a
switched-off route must not be sent at all, today `walletManagement` in `PasswordWallet.changePassword`, and a missing
switch counts as on there. For the app, `isWalletFeatureEnabled` reads them and counts an absent switch as off, so a
feature is shown only while its switch is `true`. The lookup switches (`lnurl`, `ens`) are not
answered by the endpoint and the packages do not receive them either: they learn that a lookup is off from
403 `LookupDisabled` of its routes (`WalletApi.lnurl`, `ensAddress` and `ensName`). A switch change there must
never need a change here.

## Tests

Tests use **Jest** with **ts-jest**. Test files live under `src/__tests__/` and match
`*.test.ts` (see `packages/core/src/__tests__/`). Every package defines a `test` script; add or
extend tests when you change or add functionality. ts-jest only transpiles each test file (`isolatedModules` in the
`tsconfig.test.json` of every package that uses ts-jest). `@dfx.swiss/core`, `@dfx.swiss/react` and
`@dfx.swiss/bip322-multisig` type-check their sources and tests once in their `test` script
(`tsc -p tsconfig.test.json --noEmit --isolatedModules false`) before Jest runs; `@dfx.swiss/wallet` and
`@dfx.swiss/waystone` type-check their sources in `npm run build`, their tests are not type-checked. In PR CI lint
and the format check of the selected packages (`--since` in a reduced run) run as one Lerna run without the order of
the dependencies (`lerna run lint,format:check --no-sort`); then the build runs alone, in the order of the
dependencies (`lerna run build`). Lerna 9 keeps that order only for a run of a single script: a run of several
scripts starts every task at once, so the build never shares a run with another script. After the build the tests of
the selected packages but `@dfx.swiss/wallet` start at once, without that order
(`lerna run test --no-sort --concurrency 5 --ignore @dfx.swiss/wallet`). The tests of `@dfx.swiss/wallet`, the longest
suite, run at the same time in a part of their own on a second runner (`lerna run test --scope @dfx.swiss/wallet`). A
reduced run tests the wallet exactly when `lerna run test --since` of the whole workspace selects it, that is when the
wallet or a package it depends on (`@dfx.swiss/core`, `@dfx.swiss/waystone`) changed, and otherwise ends that part
green without a test; `scripts/pr-ci-selected.sh` decides it on the whole workspace, because `--scope` together with
`--since` applies `--since` to the scoped package alone and never selects the wallet for a change in core;
its Jest maps `@dfx.swiss/core` and `@dfx.swiss/waystone` to their sources, so that part builds nothing. Jest keeps its
default number of workers.

`@dfx.swiss/react-components` runs component tests (`*.test.tsx`) in jsdom with React 18, on the Jest 27 that its
`react-scripts` dependency installs, with babel-jest instead of ts-jest (a second Jest would add a whole nested Jest
tree to `package-lock.json`); its `test` script type-checks the tests with `tsc -p tsconfig.test.json` first. The
workspace root holds React 17 for Storybook, so its `jest.config.js` maps every import of React and React DOM to the
copy of the package. It has no coverage gate (most of its components have no test); a component a pull request
changes is covered completely by its test, and the pull request states the numbers
(`npx jest --coverage --collectCoverageFrom=<file>`).

### React 18 and 19

`@dfx.swiss/react` and `@dfx.swiss/react-components` take `react` (react-components also `react-dom`) as peer
dependencies accepting 18 and 19, so an app installs a single React. Never list them as normal dependencies again.
The lock file installs React 18 and its types as dev dependencies, which `npx lerna run build` and
`npx lerna run test` use. `bash scripts/check-react-19.sh` switches both workspaces to React 19 and its types,
checks that each workspace directory resolves exactly that React (third-party packages hoisted to the root
resolve the root's React, 17 through Storybook), builds both packages and runs the tests of `@dfx.swiss/react`
without caches, with exact React 19 versions; at the end it restores the manifests and the lock file and, outside
GitHub Actions (locally and in the A38 local job), also `node_modules`, and cleans `dist/`. PR CI runs it as its last
step (`Build and test the React packages on React 19`): always in a full run, and in a reduced run when
`scripts/pr-ci-selected.sh` selects one of the two packages, that is when it or a package it depends on changed.
There the runner ends with the job, so the script restores only the files and leaves `node_modules` on React 19. Code in these packages compiles with both majors' types:
import `JSX` from `react` instead of the global namespace, and give `useRef` its initial value.
`src/__tests__/react-major.test.ts` renders a provider through the real React and checks which major ran.

### Coverage gate

`@dfx.swiss/core`, `@dfx.swiss/react`, `@dfx.swiss/wallet` and `@dfx.swiss/waystone` (no exemption list) require **100 % statements,
branches, functions and lines**. Their `test` scripts run `jest --coverage`, so the gate runs in
CI (`npx lerna run test` in the two parts of PR CI, which `Lint, build and test` requires) and locally with `npm test`; a run fails
when any gated file falls below 100 %. `npx jest <file>` without `--coverage` skips the gate
and is meant for quick local iteration only.

- **Scope:** every `src/**/*.ts` (and `*.tsx` in react) file counts, including files no test
  imports. Excluded are tests and modules that only re-export: every package's `src/index.ts`, wallet's
  `src/hardware/index.ts` (the subpath export `@dfx.swiss/wallet/hardware`),
  core's `src/client/index.ts` and `src/definitions/index.ts`, and react's `src/definitions/`,
  `src/utils.ts` and `src/validations.ts` (re-exports of `@dfx.swiss/core`, gated there).
  The settings live in each package's `jest.config.js`.
- **New and changed code:** a new file is gated from its first commit. When you touch an
  exempt file, cover it fully and remove it from the list if you can.
- **Exemptions:** `coverage-exemptions.js` in each package lists files that predate the gate
  and have not been shown to reach 100 % yet. They still show in the coverage table but do
  not count towards the threshold. The list may only shrink: remove a file as soon as its
  tests cover it fully, and never add one. Both are checked: a coverage run fails while a listed
  file reaches 100 % on all four metrics (`scripts/coverage-exemptions-processor.js`, the
  `testResultsProcessor` of each `jest.config.js`), and PR CI fails on an entry that the merge base
  with the PR base does not list (`scripts/coverage-exemptions-only-shrink.mjs`, step `Check that
coverage exemptions only shrink`; locally `node scripts/coverage-exemptions-only-shrink.mjs
origin/develop`). Each entry must name an existing file with runtime
  code: `jest.config.js` throws on a missing file, and Jest fails the run on an entry without
  coverage data, such as a type-only module (e.g. wallet's `src/providers/snapshot.ts`). Do not
  exclude type-only modules from `collectCoverageFrom` either; they stay collected so they are
  gated as soon as they gain runtime code.
- **Ignores:** only for branches that cannot be reached, with an `/* istanbul ignore next */`
  (or `else`/`if`) comment that states why on the same line, e.g.
  `/* istanbul ignore next -- the reduce seed is always an object */`. Do not use ignores to
  skip code that is merely hard to test; mock the dependency instead.
- Prefer a dedicated test file per source file under `src/__tests__/`.

## A38

This repository works by the A38 method, which is defined only in DFXswiss/agent and is binding here:
[docs/a38.md](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md). This document keeps the local facts and
deviations of this repository.

Local facts: the gate of the Hub of agent.dfx.swiss judges A38 with its check run `agent/approval`; this repository
runs no A38 guard workflow, and `lifecycle.auto_ready` is false. A change below `.github/workflows/` is never
approved by the Hub; a person merges it. Repo job selection: `.github/a38.json`. Target-branch applicability
and the required check: `.github/pr-guard.json`. Classes of auto-merge: `.github/auto-merge.json`. The Hub reads the
last two from the default branch. Which reviews a pull request needs: "Reviews" below.

This is a **public** repository. GitHub-hosted runners still execute PR CI
(check name `Lint, build and test`, the job `build`, green only when its two parts `packages` and `wallet`
succeeded). A38 does not replace that GitHub check.
The trusted `.github/pr-guard.json` sets `"public_ci_on_github": true`, so a pull
request needs no `local_ci` record, and the required GitHub check of
`lifecycle.required_checks` must be green. A `local_ci` record that is given anyway covers the same four Lerna tasks that the two parts run together at full scope,
on Node 24, the major in `.github/workflows/pr.yaml`: `npx lerna run lint`,
`npx lerna run format:check`, `npx lerna run build`, and `npx lerna run test`, followed by
`bash scripts/check-react-19.sh`. Publish, Storybook deploy, the release bot, the source check and the
gate of the release pull requests are excluded. Two steps of the part `packages` run only in GitHub: `Check
package-lock.json and workspace manifests` (its test also runs in `npx lerna run test`) and `Check
that coverage exemptions only shrink`, which needs the PR base; run the latter locally as shown
under "Coverage gate".

### Reviews

A pull request into `develop` gets Review 1 and then Review 2. Which of them Ready and a merge need, and who decides
that, is defined by A38
([Which reviews Ready and a merge need](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#which-reviews-ready-and-a-merge-need)).
This section is the one place of this repository on that question; every other text refers to it. Local facts:

- **Merge setting:** the value of the organization's merge setting for this repository and a base is read on the page
  `/o/<org>/settings/merge-rules` of agent.dfx.swiss or with `agent-platform repo merge-rule list --org <org_id>`. No
  document of this repository repeats it.
- **Records:** the reviews of this repository are records of the platform, no comments. What counts as one, and whether
  it stays valid at a new head, says only
  [Review records](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#review-records).
- **`one_review_authors`** in `.github/pr-guard.json` waives no review on the platform: neither Ready nor the merge of
  the Hub depends on it. The local `agent` CLI of DFXswiss/agent still reads the list from the default branch. For a
  pull request whose opener is listed, it can close its own task without a second review, and its coordinator, outside
  its A38 mode, can take the pull request out of draft without one. The A38 guard and the approval gate act on the
  list only where reviews are comments, which they are not here.

### GitHub Actions

All workflows run on GitHub-hosted runners (`ubuntu-latest`), never on self-hosted ones. Every run
of a pull request, a comment or a push stays under ten minutes. A chain counts as one run: the
follow-up runs it starts (`workflow_run`, dispatch) and every wait in a concurrency group are
added. Make a slow step faster instead of raising its `timeout-minutes`:

- Pull request into `develop`: `pr.yaml`, two parts at the same time (`packages` and `wallet`, 5 minutes each), then
  `build` (`Lint, build and test`, 1 minute): 6 minutes. In one job the same work took 71-288 s; for the two parts see
  "Default CI budget". No workflow follows it there. A new event of the same pull request cancels the older `pr.yaml`
  run, so it never waits.
- Both parts of `pr.yaml` take over the installed packages (`node_modules`) of an earlier run from the GitHub cache. The
  key (`scripts/ci-install-key.mjs`) covers Node.js, the runner image and the `packages` of `package-lock.json` without
  the versions of the packages of this workspace, so a release keeps it and any other change of these `packages` gives a
  new one; only an exact match counts. `packages` still runs `npm install` and checks the lock file in every run, and it alone saves the
  packages; `wallet` runs `npm ci` only without a match. `publish.yaml` never uses them.
- Push to `develop`: `pr.yaml` (6, a group per commit, no wait), then `develop-head-ci.yml` (a wait of at most 1, and 1),
  which also runs after `publish.yaml`: 8 minutes. `publish.yaml`: gate 1 and publish 5
  minutes, no concurrency group, then `auto-release-pr.yaml` (a wait of at most 1 behind its run of the
  push, and 1) and the source check it starts (1): 9 minutes at the job limits, under four by the longest runs so far. `storybook.yml` (disabled on GitHub, so it starts
  nothing): 9 minutes; a newer push cancels the older deploy instead of queueing. `auto-release-pr.yaml` (1 minute) queues behind its own previous
  run of the branch and starts the source check of a pull request it opened (1): 3 minutes. A push to
  `develop` also updates the open release pull request into `staging`: `release-source.yml` (1 minute)
  runs on it, and `pr.yaml` does not, because the push run above already tests the same commit.
- Push to `staging`: `pr.yaml` (6), then `release-gate.yml` (3): 9 minutes. `auto-release-pr.yaml` as
  above. On the open release pull request into `main`: `release-source.yml` (1) and `release-gate.yml` (1).
- Pull request event without a code change (an edit of title or text, a label other than
  `ci:full`, ready for review): the `pr.yaml` run skips its jobs (0 s), each under a name that is none of the checks
  of a code run: the required one and both parts carry a name expression, and GitHub shows the unevaluated expression
  of a skipped job, `${{` included, by which the Hub of agent.dfx.swiss leaves the run out. It runs in a concurrency
  group of its own, so it neither repeats nor cancels the run of the head. The required check `Lint, build and test`
  and the checks of both parts stay those of the head's code event (opened, synchronize, reopened, a change of the base, adding or removing
  `ci:full`); GitHub concludes the newer run skipped.
- Push to `main`: no `publish.yaml` run (see "Stable release by hand"). The stable release a person
  dispatches on `main`: gate 1 and publish 5 minutes, then `auto-release-pr.yaml` (a wait of at most 1,
  and 1) and the source checks it starts (1): 9 minutes.
- Comment: `release-gate.yml` (3 minutes) when the comment holds a release record, else its job is skipped.
- Approved fork run: a held fork run starts when a maintainer with write access approves it (see
  below); it is not part of the chain of the event that held it. From the approval, `pr.yaml` ends
  within 6 minutes.
- Not a pull request or push run: `develop-head-ci.yml` (schedule, 1 minute, plus the `pr.yaml`
  run it dispatches) and the hourly run of `release-gate.yml` (3 minutes).

`pr.yaml` runs on no pull request into `staging` or `main`: the head of a release pull request has the
`pr.yaml` run of its push, the same commit. Pushes with `GITHUB_TOKEN` (the beta release commit
`Publish` and the sync commit of `Publish packages`) start no run, and GitHub holds the
`pull_request` runs of such a head until a person approves them. No release waits for either:

- After every run of `Publish packages`, `auto-release-pr.yaml` starts the source check for the head of
  an open release pull request that has none, and again for one whose ancestry the stable release broke.
- The merge into `staging` starts `pr.yaml` on the staging head, versions included, and the release gate
  reads that run. Merge as a person or an App; a merge with `GITHUB_TOKEN` starts nothing.
- `develop-head-ci.yml` gives such a head of `develop` its result of the light checks (next section).

#### Light checks on every head

`Lint, build and test` is the one name of the light checks. A red one shows on the feature pull request and on
`develop`, never first on a release pull request:

- **Pull request into `develop`:** the check run of its `pull_request` run, reduced to the changed packages (`--since`)
  or whole (see "Build & Test").
- **`develop` after a merge:** the check run of the push run, always whole. Every commit has a concurrency group of its
  own, so a later push never replaces or cancels it.
- **The beta release commit (`Publish`):** a commit status. A second whole run would take every push to `develop` over the
  default CI budget. So `scripts/version-commit.mjs` proves that the commit changes nothing but versions, the ranges
  between the packages and changelogs, and that its manifests and `package-lock.json` agree, and
  `develop-head-ci.yml` posts the result of the push run of the commit before it: `pending` while that run is on, then
  its result. It does so after every run of `PR CI` and `Publish packages` on `develop`. When the proof fails, the
  status is red and asks for a whole run by hand (step 3 below): an automatic one would be the second of the same push,
  over the budget.
- **A run started by hand or by the automation (`workflow_dispatch`):** a commit status, `pending` first and the result
  last, because GitHub does not count the check run of a dispatched run for a pull request.
- **`develop` -> `staging`:** no run of its own; its head is the head of `develop` with the result above. The merge runs
  the checks whole on `staging`, and the release gate reads that run.

When the head of `develop` is red, cancelled or without a result:

1. Its push run failed for a reason outside the code: re-run it (`gh run rerun <run> --failed`). The check run is
   renewed, and so is the status of a beta release commit on top of it, unless that commit has a `PR CI` run of its own
   (step 3): then that run decides.
2. It has no run: `gh workflow run develop-head-ci.yml --ref develop` finds out what the head needs, posts the status or
   starts a whole run. The schedule does the same at minutes 7 and 37 of every hour.
3. A whole run at any time: `gh workflow run pr.yaml --ref develop`; its result is the commit status.

An older commit of `develop` keeps the result it has; only the current head is looked after.

Pull requests get no secret: `pr.yaml`, `release-source.yml` and `release-gate.yml` read none, and their checkouts
keep no credentials. The token of a run from a fork is read-only. Every workflow but `release-gate.yml`, which has
one job, sets a read-only token at the top and gives write scopes only to the job that needs them. Nothing is deployed or published from a pull
request (npm beta on a push to `develop`, npm stable only by a `workflow_dispatch` on `main`, Storybook
on a push to `develop`, or by `workflow_dispatch`). No workflow runs on `pull_request_target`. `release-gate.yml` runs
on a comment and after `pr.yaml` with a token that may write commit statuses; it runs the file of `develop`, checks
out nothing and runs no code of a pull request. Every action from outside this repository is pinned to a
full commit SHA.

Draft pull requests run the GitHub PR CI job. Ready does not start CI. Who takes a pull
request out of draft is defined by A38
([Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges)); which
reviews that needs: see "Reviews".

GitHub holds fork runs from external contributors as `action_required`. Until
the Hub releases held runs (`release_held_runs` of the approval policy,
[ADR-871](https://github.com/DFXswiss/agent/blob/develop/docs/platform/adr/871-agent-dfx-swiss-the-only-approval-authority.md)
of DFXswiss/agent, phase 2), a maintainer with write access approves them once the review
records for the current head exist (see "Reviews"); give the records before asking for the approval.

#### Default CI budget

The budget of the automatic checks is the A38 rule
([Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks)).
The rest of this section holds local facts.

The chains of one change per branch, with the longest job run time seen per run
(`packages/wallet/src/__tests__/ci-workflows/budget.ts` names the runs and their evidence; its test reads the starting
workflows from the YAML and fails on a chain over the budget or a run without a bound):

- Pull request into `develop`, code event (opened, synchronize, reopened, base change, `ci:full`): `pr.yaml` 322 s, its
  jobs `start`, `packages`, `wallet` and `build` summed (from the longest of 26 runs).
- Pull request into `develop`, any other event: the skipped `pr.yaml` run, 0 s.
- Comment on a pull request: `release-gate.yml` 127 s when it holds a release record, else 0 s.
- Push to `develop`: `pr.yaml` 322 s, `publish.yaml` 152 s, `auto-release-pr.yaml` 11 s, `release-source.yml` on the
  release pull request into `staging` 13 s, `develop-head-ci.yml` after `pr.yaml` and after `publish.yaml` 13 s each, then
  for the beta release commit of `publish.yaml` its held runs 0 s, `auto-release-pr.yaml` 11 s and the source check it
  starts 13 s, and the next scheduled `develop-head-ci.yml` 13 s: 561 s. While an open `staging -> main` has a broken
  ancestry, its repeated source check adds 13 s: 574 s.
- Push to `staging`: `pr.yaml` 322 s, `auto-release-pr.yaml` 11 s, on the release pull request into `main`
  `release-source.yml` 13 s and `release-gate.yml` 17 s, then `release-gate.yml` after `pr.yaml` 127 s: 490 s.
- Push to `main`: no workflow. Pull request event of a release pull request: into `staging` 13 s, into `main` 30 s.
- By hand or on schedule, outside the budget: the stable release (`publish.yaml` on `main`) with its follow-ups, the
  hourly `release-gate.yml` and the `pr.yaml` run that `develop-head-ci.yml` dispatches for a head without a run (the
  sync commit of a stable release).

A bound is the longest run seen, not a proof of a maximum; `release-gate.yml` carries the longest
runs of the workflow of DFXswiss/agent it is built from, and `develop-head-ci.yml` carries that of `release-source.yml`,
which does the same kind of work (its own first two runs on a version commit took 8 and 10 s). The job timeouts stop a slower
run as a failure; a runner that does not stop at its timeout (run 50319085928 ran 1382 s) is outside this repository's
control.

The chains above are estimates. The evidence for one real push to `develop`, `staging` or `main`, or one pull
request update, is its count with `packages/wallet/src/__tests__/ci-workflows/runner-seconds.js`: list every automatic run of the event
and its follow-ups (match event, branch, pull request head and time, not only the commit) with the run's ID, attempt,
status and conclusion, save each run's first-attempt jobs with
`gh api --paginate --slurp "repos/DFXswiss/packages/actions/runs/<run>/attempts/1/jobs?per_page=100" > <run>.json`,
name them in an event file and run the script with it. It adds each assigned job ID once from start to end and exits
0 only for `pass`; `over`, `unknown`, `partial` (a run or job not completed) and `blocked` (a required check of the
head held without a result) are no pass.
Retries and runs started by hand are listed apart. The mean runtime of `docs/ci-workflows.md` is no budget evidence.

### Test and review protocol

The A38 [test and review protocol](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#test-and-review-protocol)
applies. Local facts, this repository's row:

- Branches `develop`, `staging` and `main`.
- Light checks of a feature pull request: `PR CI` (`pr.yaml`), Lerna `--since` the merge base; the whole run on
  infrastructure changes and deleted files.
- Local deviation from A38
  ([Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks)):
  the checks of this repository start before Review 1. It has no gate after Review 1; `PR CI` runs on every code event
  of a pull request into `develop` (see "GitHub Actions").
- Heavy suites: none.
- Release pull request `develop` -> `staging`: the source check (`release source branch`).
- Release pull request `staging` -> `main`: the source check and the release gate (below).

### Release path

The path and who merges its pull requests are defined by A38
([Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow),
[Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges)). Local facts:

- **Release pull requests** are opened by `auto-release-pr.yaml`, as drafts, and follow their head branch. Whoever
  merges `develop` -> `staging` sets it ready first; `staging` -> `main` stays a draft until a person sets it ready.
- **Source check** (`release-source.yml`, `release source branch`): fails every pull request into `staging` or `main`
  that is no release pull request of the automation, and one whose branches do not have exactly one merge base or
  whose `main` holds a commit that `staging` lacks (`scripts/release-ancestry.sh`, which prints the repair).
- **Release gate** (`release-gate.yml`): commit statuses on the head of `staging` -> `main`, one per item -
  `release gate / PR CI`, `release gate / release review`, `release gate / Cloudflare security review` - and the overall
  `release gate`, which is green only when all three are. What is not started, still running or not recorded is
  `pending`, never failed. A new head starts without any status, so a review counts only for the head it names.
- **Release records:** a recorder posts each review as a comment on the release pull request with
  `<!-- A38-RELEASE-RECORD:v1 {"kind":"release-review","head":"<40-char sha>","result":"pass"} -->` (`kind` also
  `cloudflare-security-review`, `result` also `fail`). Recorders are the logins of the repository variable
  `A38_RELEASE_RECORDERS`, which only an admin changes; without it no record counts. Never edit a record: post a new
  comment.

GitHub holds a merge on `release source branch` and `release gate` only where a ruleset of the base requires them;
elsewhere the person who merges checks both. A ruleset of `main` that requires them also rejects the version commit that
the stable release pushes to `main` with `GITHUB_TOKEN`, unless the ruleset lets that push pass.

No merge into `staging` or `main` publishes to npm (see "Stable release by hand").

## Git & pull requests

- The branch flow is the one of A38 ([Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow)).
  Local facts: `main` is the released state, and CI rejects every pull request into `staging` or `main` that is no
  release pull request (check name `release source branch`, see "Release path").
- **Branch names** are prefixed by type, e.g. `feat/…`, `fix/…`, `chore/…`,
  `docs/…` (existing history also uses `feature/…`).
- **Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)**,
  imperative mood, optionally scoped by package or area, e.g.:
  - `feat(core): add Monitoring user role`
  - `fix(bip322-multisig): use @noble/curves v1 for CommonJS compatibility`
  - `chore: promote ESLint warnings to errors`

  This is not just convention: releases are produced with
  `lerna version --conventional-commits` (through `scripts/shared-version.mjs`), so the commit type (`feat`, `fix`, `BREAKING
CHANGE`, …) directly determines the version bump. Use `feat!:` or a
  `BREAKING CHANGE:` footer for breaking changes.

- Keep PRs small and focused. Describe what changed and why; note any breaking change
  for downstream consumers.

### Pull request text

Every pull request text starts with a short summary in English and the same summary in German, at
most four sentences per language. Both blocks are required, also in a draft and in a pull request
that changes only Markdown. The full explanation goes in `<details>`. The `DE:` block is the one
German text of a pull request; its title, its details and its commit messages are English.

- `EN:` comes first, then a blank line, then `DE:`. Each label starts its line, once, in bold or
  plain, with its text behind it or on the next line.
- The `DE:` block says the same as the `EN:` block in natural German with correct umlauts, not word
  for word.
- A pull request without both blocks is not ready. The task that owns the pull request adds a missing
  block on the spot; it is no review finding, and it alone holds no merge.

The same rule in the two lines the pull request text checks read:

Visible summary: at most four sentences of English, then at most four sentences of German, labeled `EN:` / `DE:` on their own lines.
Required summary: both `EN:` and `DE:`, in every pull request, also a Markdown-only one and a draft.

```
**EN:** <what the change does, in plain sentences>

**DE:** <the same in German>

<details>
<summary>Details</summary>

Full explanation.

</details>
```

## Internal content belongs in DFXswiss/intern

Internal work plans, roadmaps, audits and similar are documented only in the private repository [DFXswiss/intern](https://github.com/DFXswiss/intern). This repository contains only what belongs to it and describes only the current state, without history, plans or to-dos.

This section is the single allowed mention of a private repository in this repository.

## Versioning & releases — do not hand-bump

Versioning and publishing are done by the publish workflow
(`.github/workflows/publish.yaml`) using Lerna. Beta releases run
automatically; the stable release is started by a person (below).

### Which packages share a version

`@dfx.swiss/core`, `@dfx.swiss/react` and `@dfx.swiss/wallet` always carry the same version and are released together.
`@dfx.swiss/waystone`, `@dfx.swiss/bip322-multisig` and `@dfx.swiss/react-components` each count on their own. Lerna
knows only one version for all packages or one per package (`lerna.json`: `"version": "independent"`), so
`scripts/shared-version.mjs` runs Lerna's version command and extends it for the three. Its constant `GROUP` is the one
definition of these packages (`node scripts/shared-version.mjs group` prints it). Never call `lerna version` directly.

- **What releases the three:** a change in any of them, or in a package one of them depends on (a change in waystone
  releases wallet, and so all three). A push that touches none of these releases none of them. When the sync of a stable
  release leaves `develop` with exactly the files of that release, the next beta release looks for changes, of every
  package, since that sync commit.
- **The number:** counted from the highest version of the three, with the largest bump any of them needs: a `feat` in
  react alone after a stable release gives all three the next minor. A number that one of them already has as a tag or
  on npm, also an unpublished one, is skipped. When npm does not answer, the release fails.
- **Versions that differ** are brought together by the next beta release, also without a change in one of the three: all
  get the number after the highest.
- **Changelog:** at a beta release, a package without a change since its previous version gets the entry "No change in
  this package", which names the packages that share the version, when the tag of that previous version is in the
  checkout. Otherwise Lerna's note "Version bump only" stays: for changes the changelog does not list (such as `chore`),
  at a stable release for the changes of the betas, and without that tag, as in the recount after a stable release whose
  version `develop` is above.
- **Guard:** `node scripts/shared-version.mjs check` fails when the manifests of the three, the ranges on them,
  `package-lock.json` or their tags do not agree. In a release of the three it runs before the version commit, before the
  push and before the publish, in every other run before the publish.

**Feature PRs must touch source only.** Do **not** manually edit in a feature PR:

- `version` fields in any `package.json`
- `CHANGELOG.md` files
- `package-lock.json` version pins

When changes land on `develop`, a separate `Publish` commit (authored by the release
workflow) bumps the affected package versions, updates the per-package `CHANGELOG.md`
and syncs `package-lock.json`, then publishes beta versions to npm. (Reference: PR #181
changed only `src/` files; the following `Publish` commit performed all version and
changelog updates.)

### Stable release by hand

Owner rule (2026-12-12): production rolls out only after two SSH approvals. Until a tool
for these approvals exists, no production rollout starts by itself. A push to `main`,
including the merge of the `staging -> main` release pull request, therefore publishes
nothing. The stable release (graduate to stable versions, sync `main` back to `develop`, then
publish them under `latest`) runs only when a person starts `Publish packages` on `main`
via `workflow_dispatch`, after the release pull request is merged. `lerna publish
from-package` publishes whatever is missing, so the same dispatch also recovers a stable
release that failed halfway. A dispatch on `develop` re-publishes beta. Re-running the failed run does the same on both
branches while the version commit its first attempt pushed is the head of the branch: it goes on from that commit and
creates no new version. After a newer push to the branch an old run publishes nothing, so it never takes a dist-tag back
to an older version:

- **Beta:** `node scripts/shared-version.mjs publish-beta` compares the checked-out commit with the head of `develop` on
  GitHub right before the publish. When they differ, the run ends green with a notice, and the run of the newer commit
  publishes what is missing. When there is no such run, dispatch on `develop`. While the versions of core, react and
  wallet differ, the guard fails such a run instead.
- **Stable:** the run fails before the publish. When its first attempt already pushed the release, the re-run versions the
  dispatched commit again and stops at the existing tags or, when no tag collides (only core, react and wallet were
  prereleases, and their taken number is skipped), at the rejected push of `main`. Otherwise the push of `main` right
  before the publish is rejected. Dispatch on `main` instead.

A beta run on `develop` fails and publishes nothing while npm lacks a stable version that `develop` carries, as after a
stable release whose publish failed: it would publish that version under `beta` instead of `latest`. Dispatch on `main`
first, then on `develop`.

The run creates the release commit of `main` and its sync into `develop` in its own checkout and pushes both branches
and the tags in one atomic push before it publishes to npm. A run that is cancelled or fails therefore updates both
branches or none:

- The push is rejected when `develop` moved during the run; nothing is pushed or published. Dispatch again.
- When `develop` is ahead of the release, the same push carries a `Publish` commit that counts its next prereleases from
  the new stable versions. A package whose betas on `develop` are already above its new stable version keeps its
  `develop` version and counts on from its newest beta, so no version is counted twice. Core, react and wallet keep one
  version in both cases. They reach npm with the next push to `develop` or a dispatch there.
- When `staging` took a newer release from `develop` before the dispatch, the same push also records `staging` as merged
  into `develop`, without a change of content (`scripts/record-staging-in-develop.sh`), so that both keep one merge
  base.
- The stable version commit reaches `staging` with the next `develop -> staging` release. Until then the source check
  refuses a `staging -> main` release, because `main` holds a commit that `staging` lacks: merge `develop -> staging`
  first. The automation runs the check of an open one again, and passes while `staging` has nothing to release.
- The beta run stops when `main` has a commit, other than a merge commit, that `develop` lacks. Merge `main` into
  `develop` through a pull request first.

Merge the release pull requests, and every pull request that brings `main` into `develop`, with a merge commit. After a
squash or a rebase Git no longer knows that both branches share these commits, and the version files conflict.

### When a release does not publish

GitHub skips every push- and pull-request-triggered workflow when the head commit
message contains `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or
`[actions skip]` anywhere, body included. A single marker in a commit pushed to `develop`
skips `Publish packages` there: no beta publish (with #250 a marker in a release merge
skipped the then automatic stable publish on `main`).

- Do not put a skip marker in a commit message that lands on `develop`.
- The release sync commit's subject is `chore: sync main into develop after release`.
  It has no skip marker. It is always created as a merge commit (`--no-ff`), so the
  subject is set even when `develop` is an ancestor of `main`. `Publish packages` skips its
  work when a push's first line is that subject, so the sync itself does not publish.
- If a beta release did not publish, run `Publish packages` on `develop` via
  `workflow_dispatch`; `lerna publish from-package` publishes whatever is missing.

### When the workflow cannot run at all

`Publish packages` needs GitHub-hosted runners: npm trusted publishing (OIDC) accepts only
GitHub-hosted runners, GitLab.com shared runners and CircleCI cloud, not self-hosted runners
([npm docs](https://docs.npmjs.com/trusted-publishers/)). An npm token that bypasses 2FA cannot
publish these packages. When GitHub Actions does not run in this repository (no new runs, a
dispatched run stays `queued` without jobs), an npm owner of the packages releases by hand with the
same steps as the workflow:

```bash
# from a clean checkout of develop; OUT defaults to ~/dfx-release-out, must neither lie inside the
# checkout nor contain it, and is replaced only when it is empty or the output of an earlier build
bash scripts/release-by-hand.sh build main            # or develop for a beta; publishes nothing
bash ~/dfx-release-out/tools/release-by-hand.sh publish  # the npm owner confirms the printed links
```

`build` first copies its scripts to `$OUT/tools`, because `main` may hold an older state of them; `publish` runs from that copy. Then `build` checks out `origin/<branch>`, runs `npm ci`,
`shared-version.mjs` (`stable` on `main`, `beta` on `develop`) without
commit, tag or push, the four Lerna tasks of CI, the guard of the shared version, and `npm pack` for every package
whose version changed (core, react and wallet always together). After a `publish` that failed halfway, run `publish`
again, not `build`: it skips what npm already has, while a new `build` would count past it.
Check the tarballs in `$OUT` before publishing: no prerelease suffix under `latest`, dependent packages
point to the new `core`. `publish` checks `SHA256SUMS`, publishes only the tarballs listed there and
refuses a package it does not know, and logs out at the end.

`publish` needs the npm owner at a browser for the whole run. Things to know:

- **A link is valid for about five minutes.** `npm login --auth-type=web` prints a login link and waits;
  the registry ends the login after about five minutes. Send the link to the owner right away and keep
  the command running until it is confirmed. If it expires, start again for a fresh link.
- **`npm publish` waits for the confirmation only in a terminal.** Without one (a script, a CI job, a
  remote shell) it fails at once with `EOTP`, and the link it prints is masked. `release-publish.mjs`
  therefore publishes through the registry directly: the first attempt is answered with 401 and a
  confirmation page (`authUrl`) plus a polling address (`doneUrl`); the script prints the page for the
  owner, polls `doneUrl` with the login token until it returns a one-time token, and publishes with it.
  A one-time token covers one publish; npm may remember the confirmation for a few minutes, then the
  next package needs no further click. No token is printed.
- **The manifest must be built as `npm publish` builds it.** Sending only the `package.json` from the
  tarball leaves out `readme`, `homepage`, `bugs`, `gitHead` and, where `package.json` has none, the
  `description` taken from the README; npmjs.com then shows the version without README (this happened
  with core 0.10.0, react 1.11.0 and wallet 0.2.0).
  The script reads the tarball with npm's own `pacote` and full metadata and sets `gitHead` to the
  source commit.
- **A new version can take up to six minutes to show on the registry**, even after the publish was
  accepted. Publish `core` first and wait until `https://registry.npmjs.org/@dfx.swiss%2fcore` lists
  it; only then publish `react` and `wallet`, which depend on it. Otherwise `react@latest` and
  `wallet@latest` cannot be installed in between. The script waits for each version before the next.

After publishing, check `npm view @dfx.swiss/<package> dist-tags` and a fresh
`npm i @dfx.swiss/wallet@latest` in an empty directory. Then record the release as the workflow would:

1. A pull request into `develop` with the contents of `$OUT/release.diff` only (versions,
   `CHANGELOG.md`, `package-lock.json`), as in #272 and #288.
   `packages/wallet/src/__tests__/workspace-manifests.test.ts` checks it: every dependency on another
   workspace package names that package's current version (`^x.y.z`, `~x.y.z` or `x.y.z`), a
   released package does not depend on a prerelease, and `package-lock.json` has the same name,
   version and internal ranges as each `package.json`. PR CI runs it in every run (step `Check
package-lock.json and workspace manifests`), after failing when `npm install` changed
   `package-lock.json`.
2. Annotated tags `<package>@<version>` on its merge commit, for core, react and wallet all three or none (the guard
   refuses a part). Without them the next `lerna version` compares against older tags and bumps again.
3. For a stable release, `main` gets the state with the next releases `develop -> staging` and `staging -> main`.
