# Contributing

This repository is a [Lerna](https://lerna.js.org/) monorepo that publishes several
packages to npm:

- `@dfx.swiss/core`
- `@dfx.swiss/react`
- `@dfx.swiss/react-components`
- `@dfx.swiss/bip322-multisig`
- `@dfx.swiss/wallet`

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
any label retriggers the workflow. PRs into `main`, pushes to `develop`, `workflow_dispatch`, paths
containing characters outside `A-Za-z0-9._/-`, infrastructure
(`lerna.json`, root `package.json` / `package-lock.json`, root `tsconfig*.json`,
`.eslintrc.json`, `.prettierrc`, `.github/workflows/`, and
`scripts/coverage-exemptions-processor.js`, which the Jest config of core, react and wallet loads),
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
  (`@ledgerhq/*`, `ledger-bitcoin`, `@trezor/*`, `bitbox-api`) are optional peer dependencies of the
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
  `@ledgerhq/`, `ledger-bitcoin`, `@trezor/` and `bitbox-api` (exempt only as the extension below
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
an account xpub, show an address and sign a PSBT the package checked. Wallet data still comes only
from wallet-api, and signed transactions go to wallet-api. The check lists these modules in
`NETWORK_MODULES` and exempts exactly one import per SDK, each in its own module of `hardware/sdk/`,
one entry per module in `HARDWARE_TRANSPORT_EXEMPTIONS` of the same test; an entry that is not found fails it, any other
finding in `src/hardware/` counts as usual, and `KNOWN_VIOLATIONS` is not touched. Details:
[packages/wallet/README.md](packages/wallet/README.md#hardware-wallets).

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
it. There is no exception for Spark: the Breez SDK runs in the sync service of wallet-api,
and the device only signs, through wallet-api (the Spark switch of `walletFamilies` in
`src/config/environments/<env>.ts` of wallet-api, received as `families.spark` of `GET /v1/wallet/config`).
`spark/loader.ts` stays a known violation (C7) because it still imports the SDK module for
the device's local signers; those open no connection, which
`packages/wallet/src/__tests__/spark/spark-real-sdk.test.ts` proves with the real SDK.
LNURL and Lightning-address lookups go through
wallet-api, which answers from its database; only its sync service contacts the LNURL
servers. Every path segment a caller passes to `WalletApiUrl` is encoded, and a `.` or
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
   - The derivation paths (`derivation/bitcoin-keys.ts:12-17`, `:44-47`; `derivation/evm-keys.ts:9-13`;
     `derivation/keyring.ts:99-103`): Bitcoin BIP-84 `m/84'/0'/0'` on mainnet (`m/84'/1'/0'` on testnet4 and regtest)
     with receive chain 0 and change chain 1; EVM `m/44'/60'/0'/0/i`; the Spark identity `m/8797555'/1'/0'`
     (`derivation/spark-keys.ts:10`).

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

## Switching a feature on or off is a one-line change

Owner rule (2026-12-14), verbatim: "schalter änderungen müssen mit einer zeile code vorgenommen werden können!"

This repository has no feature switches of its own. `DEFAULT_REGTEST_ENVS`
(`packages/wallet/src/config/environment.ts`) is a per-environment list, but no feature switch: it is a fixed
safety rule (decision D28: regtest is never offered in production and is refused in code whatever the list
says; the app may override the list), so it stays outside this rule. The switches the packages follow are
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

- Switching a feature on or off in an environment is a change of exactly one line of code: the line of that
  switch for that environment in its versioned configuration file (for the switches above, wallet-api's).
- Nothing else changes with it: no test, fixture, contract, snapshot or document.
- Switching the same feature in several environments together is one such line per environment and nothing more.
- Tests check the mechanism of the switches (structure of the file, behaviour with a switch they set themselves),
  never the shipped value of a real switch.
- Documents, comments and examples name the switch and point to the configuration file; they do not state which
  environment has it on or off.
- A pull request that needs more than these lines for a switch change shows a bug, which is fixed in a pull
  request of its own.

## Tests

Tests use **Jest** with **ts-jest**. Test files live under `src/__tests__/` and match
`*.test.ts` (see `packages/core/src/__tests__/`). Every package defines a `test` script; add or
extend tests when you change or add functionality. `@dfx.swiss/wallet` tests only transpile
(`isolatedModules`); its `npm run build` does the type checking.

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
without caches, with exact React 19 versions; at the end it restores the manifests, the lock file and
`node_modules` and cleans `dist/`. PR CI runs it as its last step
(`Build and test the React packages on React 19`). Code in these packages compiles with both majors' types:
import `JSX` from `react` instead of the global namespace, and give `useRef` its initial value.
`src/__tests__/react-major.test.ts` renders a provider through the real React and checks which major ran.

### Coverage gate

`@dfx.swiss/core`, `@dfx.swiss/react` and `@dfx.swiss/wallet` require **100 % statements,
branches, functions and lines**. Their `test` script is `jest --coverage`, so the gate runs in
CI (`npx lerna run test` in `Lint, build and test`) and locally with `npm test`; a run fails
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

This repository requires A38 according to the canonical A38 standard in
[DFXswiss/agent](https://github.com/DFXswiss/agent/blob/4893350b5f6317a3f04a7a2607b44e03187acc10/docs/a38.md)
at commit `4893350b5f6317a3f04a7a2607b44e03187acc10`. The guard takes its AI attribution patterns from the Actions
variable `A38_ATTRIBUTION_PATTERNS` (input `attribution_patterns`); without it every assessed pull request fails
([attribution patterns](https://github.com/DFXswiss/agent/blob/4893350b5f6317a3f04a7a2607b44e03187acc10/docs/a38-guard.md#attribution-patterns)). Repo job selection:
`.github/a38.json`. Target-branch applicability and fork workflow approval:
`.github/pr-guard.json`. `workflow_approval.workflows` stays a required field
there but no longer filters: after a fresh enforce pass the guard approves
every initial held fork `pull_request` run. `dfx pr guard` is
[wired in](https://github.com/DFXswiss/agent/blob/4893350b5f6317a3f04a7a2607b44e03187acc10/docs/a38-guard.md#how-fork-github-actions-are-meant-to-work).

This is a **public** repository. GitHub-hosted runners still execute PR CI
(check name `Lint, build and test`). A38 does not replace that GitHub check.
The trusted `.github/pr-guard.json` sets `"public_ci_on_github": true`, so a pull
request needs no author local-CI report: the guard records the reason `public
repository`, and the required GitHub check of `lifecycle.required_checks` is the
Ready gate. The reviews, the required check and a pull request without conflict
stay required. An author report that is posted anyway runs the same four Lerna tasks that job runs at full scope,
on Node 24, the major in `.github/workflows/pr.yaml`: `npx lerna run lint`,
`npx lerna run format:check`, `npx lerna run build`, and `npx lerna run test`, followed by
`bash scripts/check-react-19.sh` and the tests of the release gate (`node --test
.github/release-gate/release-gate.test.mjs`, `node .github/release-gate/mutation-check.mjs`). Publish, Storybook
deploy, the release bot, the release gate's evaluation and the main-branch ancestry check are excluded. Two steps of
that job run only in GitHub: `Check
package-lock.json and workspace manifests` (its test also runs in `npx lerna run test`) and `Check
that coverage exemptions only shrink`, which needs the PR base; run the latter locally as shown
under "Coverage gate".

### GitHub Actions

All workflows run on GitHub-hosted runners (`ubuntu-latest`), never on self-hosted ones. Every run
of a pull request, a comment or a push stays under ten minutes. A chain counts as one run: the
follow-up runs it starts (`workflow_run`, dispatch) and every wait in a concurrency group are
added. Make a slow step faster instead of raising its `timeout-minutes`:

- Pull request: `pr.yaml` (`Lint, build and test`, 5 minutes; runs so far 71-288 s; with the
  parallel mutation check 165-268 s, the release gate step 29-45 s of it), then `a38-guard.yml`
  via `workflow_run` (2 minutes), which may wait behind the `pull_request_target` guard run of
  the same head (2 minutes): 5 + 2 + 2 = 9 minutes. A new event of the same pull request cancels
  the older `pr.yaml` run, so it never waits.
- Push to `develop`: `pr.yaml` (5, a group per commit, no wait) and its guard run (2, plus at most
  2 behind another guard run of the same commit): 9 minutes. `publish.yaml`: gate 1 and publish 8
  minutes, no concurrency group: 9 minutes; its pushes use `GITHUB_TOKEN` and start no follow-up
  run. `storybook.yml`: 9 minutes; a newer push cancels the older deploy instead of queueing.
  `auto-release-pr.yaml` queues behind its own previous run: gate 1 and create 3 minutes, so wait
  and run end within 4 + 4 = 8 minutes.
- Push to `main`: no `publish.yaml` run (see "Stable release by hand"). The stable release a person
  dispatches on `main`: gate 1 and publish 8 minutes, 9 minutes.
- Comment: `a38-guard.yml` 3 minutes (longest so far 117 s); a comment run may wait behind another
  run of the same pull request number: 3 + 3 = 6 minutes.
- Approved fork run: a held fork run that the guard (or a maintainer) approves starts at its
  approval; it is not part of the chain of the comment or event that led to the approval. From the
  approval, `pr.yaml` (5) and its guard run (2, at most 2 waiting) end within 5 + 2 + 2 = 9
  minutes.
- `main-from-develop.yml`: 5 minutes, no queue.
- `release-gate.yml` (pull request into `main` from `develop`, a comment with a release record, or a dispatch):
  `targets` 1 minute, then `evaluate` 2 minutes, which may wait behind `judge` of the same pull request (6 minutes):
  1 + 6 + 2 = 9 minutes; on the release pull request's own event `judge` 6 minutes, which may wait behind `evaluate`
  of the same pull request: 2 + 6 = 8 minutes.
- Not a pull request or push run: the scheduled or dispatched guard sweep of all open pull
  requests (45 minutes), `develop-head-ci.yml` (schedule, 2 minutes, plus the `pr.yaml` run it
  dispatches) and the scheduled sweep of `release-gate.yml` over the open pull requests into `main` every 15 minutes.

The release pull request `develop -> main` is opened with `GITHUB_TOKEN` and therefore starts no
pull request run: its check `Lint, build and test` is the result of the `pr.yaml` run on the head
of `develop`. Pushes with `GITHUB_TOKEN` (the release commit and the sync commit of
`Publish packages`) start no run either, so `develop-head-ci.yml` checks the head of `develop` at
minutes 7 and 37 of every hour and dispatches `pr.yaml` when it has no run. To merge a release
sooner, run `PR CI` on `develop` by hand (`workflow_dispatch`). `Main only from develop` runs only
on a pull request event, so it has no run on a head created with `GITHUB_TOKEN` until a person
creates an event (see "Release gate (main)").

Pull requests get no secret: `pr.yaml` and `main-from-develop.yml` read none, their token is
read-only and their checkout keeps no credentials. Every workflow except `a38-guard.yml`
(below) sets a read-only token at the top and gives write scopes only to the job that needs them. Nothing is deployed or published from a pull
request (npm beta on a push to `develop`, npm stable only by a `workflow_dispatch` on `main`, Storybook
on a push to `develop`, or by `workflow_dispatch`). The one deliberate exception to "no write token in a run started by a fork
pull request" is `dfx pr guard` (`a38-guard.yml`): it runs on `pull_request_target` and
`issue_comment` with the write scopes its guide requires (contents, issues, pull requests,
statuses, actions), from the reviewed commit of DFXswiss/agent it is pinned to, and it never
checks out or runs pull request code; it reads the base manifest and the head workflow files
through the API as data only. `release-gate.yml` holds only `statuses: write` besides read scopes, and only its job `judge` also
`actions: write` (to cancel its own run while the gate is pending): it skips the
pull request event of every head other than this repository's `develop` (compared without case; `Main only from
develop` rejects every other head), so no fork pull request runs it, and a
comment, scheduled or dispatched run uses the gate code of the default branch and reads the pull request through the
API as data only. Every
action from outside this repository is pinned to a full
commit SHA.

Draft pull requests run the GitHub PR CI job. GitHub holds fork runs from
external contributors as `action_required`. Ready does not start CI. After a
fresh A38 enforce pass on the current head, `dfx pr guard` approves those
waiting initial runs, then sets Ready when the review rule below is met,
required GitHub jobs are green, and the PR is mergeable.
A draft that a person sets stays draft until a person marks the pull request
Ready or a first-run review comment posted after that draft names the current head.

Two reviews are required before Ready. One review is enough only when the
pull request opener is listed in one_review_authors in the trusted
.github/pr-guard.json on the default branch. A missing file, a missing key,
or an empty list keeps two reviews required. An entry that exists only on
the pull request head does not count.

The newest well-formed second review comment that covers the current head
returns a Ready pull request to draft when its `blocks_merge` is true and it
counts at least one defect; a newer well-formed second review with
`blocks_merge` false clears that. The merger does not click Approve and run
workflows. Do not ask a maintainer to approve workflow runs. Post the review
comments on the current head instead: with them the review rule is met, and the
guard approves held fork runs without an author report (see above).

### Test and review protocol

The A38 [test and review protocol](https://github.com/DFXswiss/agent/blob/1b72cc376872b26da45aa2c7dd8deb73d7aa9293/docs/a38.md#test-and-review-protocol)
([ADR-1065](https://github.com/DFXswiss/agent/blob/1b72cc376872b26da45aa2c7dd8deb73d7aa9293/docs/platform/adr/1065-a38-test-and-review-protocol.md))
applies on top of every rule above; it replaces and weakens none. This repository's row:

- Branches `develop` and `main`, no `staging`.
- Light checks of a feature pull request: `PR CI` (`pr.yaml`), Lerna `--since` the merge base; the whole run on
  infrastructure changes, deleted files and every pull request into `main`. Deviation, stated openly: the repository
  has no gate after Review 1; `PR CI` runs on every `pull_request` event into `develop` or `main`, before Review 1.
- Heavy suites: none.
- Release pull request `develop` -> `main`: before every merge, on exactly its head, its whole `PR CI` run as today,
  the release review and the Cloudflare security review, each passed. A new head needs both again.

### Release gate (main)

The workflow `release gate` (`.github/workflows/release-gate.yml`) enforces the two reviews on the head of a pull
request into `main` with three commit statuses, each linking the pull request:

| Status | pending | success | failure |
| --- | --- | --- | --- |
| `release gate / release review` | `not recorded yet` | `passed` | `failed`, `edited record - post a new record comment` or `malformed record - post a new record comment` |
| `release gate / Cloudflare security review` | `not recorded yet` | `passed` | as above |
| `release gate` | `waiting for the review records` | `all reviews passed`: both items success | `a review failed or is blocked`: an item is failure |

An evaluation that cannot read the pull request posts `error` on `release gate` (`the gate could not read the pull
request`). Every text is fixed, printable ASCII and at most 140 characters, and a status is posted only when its state,
text or link (the pull request) changed, so the sweep does not fill the 1000 statuses GitHub keeps per commit and context. No check, status,
job or workflow name contains the protocol's name, and no job is named like a required status (a skipped job of that
name would count as passed). Each review is recorded by one line in a pull request comment (the release review comment
and the security review comment carry it; a lower-case 40-character head, exactly these three keys, on one line):

```text
<!-- A38-RELEASE-RECORD:v1 {"kind":"release-review","head":"<head sha>","result":"pass"} -->
<!-- A38-RELEASE-RECORD:v1 {"kind":"cloudflare-security-review","head":"<head sha>","result":"pass"} -->
```

- A record counts only when its comment's author is of type `User` (no bot, app, organization or mannequin), is listed
  in the Actions repository variable `A38_RELEASE_RECORDERS` (a JSON array of logins or a comma-separated list), and
  has write, maintain or admin access; and the comment was never edited (`updated_at` equals `created_at`) and was not
  posted through a GitHub App. Only administrators change the variable; no file of any branch can name a recorder. An
  unset, empty or malformed variable lets no record count.
- Any edited comment of a listed recorder, or any comment posted through a GitHub App in a recorder's name, blocks
  both kinds for that recorder (`edited record - post a new record comment`), whatever it holds now: the API cannot
  show the body before the edit, so editing one's own `fail` record blocks instead of erasing it. A comment of a
  listed recorder that carries the marker but holds a record that does not parse blocks both kinds for that recorder
  the same way (`malformed record - post a new record comment`). The recorder lifts their own block per kind with a
  newer clean (unedited, not App-posted) record of that kind; another recorder's record never lifts it. Comments of
  anyone not listed never count and never block, so a stranger cannot hold a release by posting and editing a comment.
- Per kind, each listed recorder's newest entry counts (creation time, then comment ID): a clean record for the head
  (`pass` or `fail`; both in one comment count as `fail`) or a block (above). A recorder corrects their own mistake
  with a newer record. The kind passes only when no recorder's newest entry is `fail` or blocked and at least one is
  `pass`; another recorder's `pass` never overrides a `fail` or a block. Records of another head do not count. The item
  of a kind is pending without any entry, success for `pass` and failure for `fail` or a block.
- The statuses are evaluated again on every created, edited or deleted comment that carries a record or carried one
  before an edit, every 15 minutes for every open pull request into `main` (so a later `fail` record, a deleted record
  or a changed recorder list changes them without a comment event), by hand on the default branch
  (`gh workflow run release-gate.yml --ref <default branch> -f pr=<number>`; a dispatch on another branch is refused),
  and on the release pull request's own events (below). All judging runs of a pull request share one concurrency
  group, keyed by its number, so an older result never overwrites a newer one. `evaluate` and `judge` share that
  group, and GitHub keeps only one waiting run per group: a waiting `judge` is dropped when a newer `evaluate` queues,
  so a cancelled required run while all three statuses are success means: close and reopen the pull request once
  more. A head that no run has evaluated yet
  has no status: the required check stays pending and the merge stays blocked.
- On the release pull request's own `pull_request` event (`develop` -> `main` from this repository) the job `judge`
  never skips. It posts the statuses and ends green only on overall success; it fails on a failure, for a pull request
  that is closed or not into `main`, for a head without SHA and for a head that is not the event's head
  (`github.event.pull_request.head.sha`). While the gate is pending it cancels its own run through the API, so its
  check shows cancelled instead of green, and it fails when the cancel does not land within 300 s; only this job holds
  `actions: write`. The ruleset "Require workflows to pass" carries this verdict. The release pull request is opened
  with `GITHUB_TOKEN`, and `publish.yaml` pushes its release commit to `develop` with `GITHUB_TOKEN`, which gives the
  release pull request a new head; neither starts a `pull_request` run. A ruleset-required workflow runs only on `opened`,
  `synchronize` and `reopened`, so after the records arrive a person closes and reopens the pull request (or pushes a
  new commit), which starts `judge` again; editing the title or the text starts no required run. A record comment
  alone changes only the statuses. Every other trigger only posts the statuses and ends green.
- An error of the evaluation posts `error` on `release gate`, and a missing or failed run posts nothing; both block the
  merge. The jobs run the gate's plain tests (`.github/release-gate/`, about a second) before each evaluation; the
  mutation check (its mutants in parallel, one per CPU; 29-45 s in PR CI so far) runs in `PR CI` (`pr.yaml`, step
  `Test the release gate`) and in the author report, not before an evaluation, so the gate's verdict never waits for
  it.
- The jobs run only for the release pull request (head `develop` of this repository, compared without case;
  `Main only from develop` rejects every other head), for a comment with a record, on the schedule, or by hand, so a
  feature pull request starts no run of this workflow. A record comment on a pull request into `develop` starts the jobs
  `targets` and `evaluate` for some seconds; they post nothing, since the pull request is not into `main`.
- `.github/workflows/main-from-develop.yml` (check `Main only from develop`) runs on every pull request into `main`,
  without a job condition, and fails unless the head is exactly `develop` of this repository (compared with case);
  otherwise a pull request into `main` from another head would skip the release gate, and a skipped required workflow
  counts as passed. It runs for seconds without checkout and without a secret. Like the gate, it has no run on a head
  created with `GITHUB_TOKEN` until a person closes and reopens the pull request.
- The workflow holds `statuses: write` besides read scopes, and only its job `judge` also `actions: write`; it checks
  out only `.github/release-gate` and reads the pull request through the API as data; a comment, scheduled or
  dispatched run uses the gate code of the default branch. It is independent of `pr.yaml` and the A38 guard,
  whose scope (`.github/pr-guard.json`, `main` excluded) is unchanged.
- Residual gaps, stated openly: a deleted comment leaves no trace. A token with write access to issues (a person with
  write access, or a workflow token with `issues: write` on a branch) can delete a recorder's newest `fail` record or
  blocking comment, so that recorder's older entry counts again, or none, and the kind can pass. An edit within the
  same second as the comment's creation keeps `updated_at` equal to `created_at` and is invisible to the gate. After the
  required `pull_request` run of a head passed, later records (a new `fail`, a block) change only the commit statuses,
  which can be forged; the passed required run stays green. The person who merges therefore checks the status
  `release gate` at merge time, or closes and reopens the pull request so the required run judges the records again.
- The statuses alone can be forged: any account that can push a branch can add a workflow there that posts them with
  the source GitHub Actions. The administrators therefore set, all required: the status checks `release gate` and
  `Main only from develop` on `main` with the expected source GitHub Actions; the ruleset "Require workflows to pass"
  on `main`, pinned to `.github/workflows/release-gate.yml` and `.github/workflows/main-from-develop.yml` on the default
  branch; and the variable `A38_RELEASE_RECORDERS`. Where that ruleset is unavailable, the gate does not hold against a
  forged status.

## Git & pull requests

- Branch off **`develop`**; open pull requests against **`develop`**. The `main`
  branch is the released state, updated only through automatic `develop -> main`
  release PRs.
- CI rejects a pull request into `main` unless its head is this repository's
  `develop` (check name `Main only from develop`).
- **Branch names** are prefixed by type, e.g. `feat/…`, `fix/…`, `chore/…`,
  `docs/…` (existing history also uses `feature/…`).
- **Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)**,
  imperative mood, optionally scoped by package or area, e.g.:
  - `feat(core): add Monitoring user role`
  - `fix(bip322-multisig): use @noble/curves v1 for CommonJS compatibility`
  - `chore: promote ESLint warnings to errors`

  This is not just convention: releases are produced with
  `lerna version --conventional-commits`, so the commit type (`feat`, `fix`, `BREAKING
CHANGE`, …) directly determines the version bump. Use `feat!:` or a
  `BREAKING CHANGE:` footer for breaking changes.

- Keep PRs small and focused. Describe what changed and why; note any breaking change
  for downstream consumers.

## Internal content belongs in DFXswiss/intern

Rule of the owner, verbatim:

> interne arbeitspläne, und co, das dokumentieren wir alles im intern repo.
> die anderen 7 repos sollen nur das beinhalten was wirklich in dieses repo gehört und sollen nur die ist situation abbilden. keine historie, keine "geplant" und so

In English: Internal work plans, roadmaps, audits and similar are documented only in the private repository [DFXswiss/intern](https://github.com/DFXswiss/intern). This repository contains only what belongs to it and describes only the current state: no history, no "planned"/roadmap/TODO content.

This section is the single allowed mention of a private repository in this repository.

## Versioning & releases — do not hand-bump

Versioning and publishing are done by the publish workflow
(`.github/workflows/publish.yaml`) using Lerna, and packages are versioned
independently (`lerna.json`: `"version": "independent"`). Beta releases run
automatically; the stable release is started by a person (below).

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
including the merge of a `develop -> main` release pull request, therefore publishes
nothing. The stable release (graduate to stable versions, sync `main` back to `develop`, then
publish them under `latest`) runs only when a person starts `Publish packages` on `main`
via `workflow_dispatch`, after the release pull request is merged. `lerna publish
from-package` publishes whatever is missing, so the same dispatch also recovers a stable
release that failed halfway. A dispatch on `develop` re-publishes beta.

The run creates the release commit of `main` and its sync into `develop` in its own checkout and pushes both branches
and the tags in one atomic push before it publishes to npm. A run that is cancelled or fails therefore updates both
branches or none:

- The push is rejected when `develop` moved during the run; nothing is pushed or published. Dispatch again.
- When `develop` is ahead of the release, the same push carries a `Publish` commit that counts its next prereleases from
  the new stable versions. A package whose betas on `develop` are already above its new stable version keeps its
  `develop` version and counts on from its newest beta, so no version is counted twice. They reach npm with the next
  push to `develop` or a dispatch there.
- The beta run stops when `main` has a commit, other than a merge commit, that `develop` lacks. Merge `main` into
  `develop` through a pull request first.

Merge the release pull request, and every pull request that brings `main` into `develop`, with a merge commit. After a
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
  subject is set even when `develop` is an ancestor of `main`. `Publish packages` and
  `Auto Release PR` skip their work when a push's first line is that subject, so the
  sync itself does not publish or open another release PR.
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

`build` first copies both scripts to `$OUT/tools`, because `main` does not contain them until the next
release; `publish` runs from that copy. Then `build` checks out `origin/<branch>`, runs `npm ci`,
`lerna version --conventional-commits` (graduate on `main`, beta prerelease on `develop`) without
commit, tag or push, the four Lerna tasks of CI, and `npm pack` for every package whose version changed.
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
2. Annotated tags `<package>@<version>` on its merge commit. Without them the next `lerna version`
   compares against older tags and bumps again.
3. For a stable release, `main` gets the state with the next `develop -> main` release pull request.
