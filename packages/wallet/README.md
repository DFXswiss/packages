# @dfx.swiss/wallet

Self-custodial wallet core of the [DFX.swiss](https://dfx.swiss) app: a 12-word seed derived from a passkey (WebAuthn PRF),
Bitcoin, EVM and Spark accounts on that seed, and the flows that connect the wallet to the DFX API. Keys stay on the
device; the DFX API never receives them and cannot sign. Imported seeds (section "Imported seeds") leave the device only
as ciphertext made on the device under a key derived from the passkey's PRF output; wallet-api stores it and cannot
decrypt it (owner approval of 2026-12-07, measure M-03 part B).

> **Status:** under construction. The public API is not stable yet and changes without notice until `1.0.0`.

## Wallet client rule (binding)

**The passkey wallet talks to wallet-api only.** Every wallet call goes through `WalletApi` of `@dfx.swiss/core` (in
the app also `useWalletApi` of `@dfx.swiss/react`), which addresses only `<api>/v1/wallet/`. This package has no
value import of `@dfx.swiss/react`: it uses no React, and the React hooks reach the DFX API. No code of this package
calls another service directly: no Esplora, no mempool.space, no CoinGecko, no RPC node, no Breez or WalletConnect
SDK, no other DFX API client (`WalletDataApi`, `ChainApi`, `PasskeyApi`, `DfxApiClient`, ...), and no `fetch`, `WebSocket`, or socket of
its own. wallet-api answers from its own database, and only its separate sync service talks to providers.

The rule in short (owner decision of 2026-12-01):

1. The passkey wallet (the app and this package) talks to wallet-api only. The client calls no other service
   directly: no Esplora, no mempool.space, no CoinGecko, no RPC.
2. Every endpoint of wallet-api reads and writes only the internal database of wallet-api. No endpoint reaches an
   external service or another program while it answers a request.
3. Only a separate sync service reaches external providers and other programs, in both directions. What has to go
   out, for example a signed transaction, the endpoint puts into the database, and the sync service takes it out.

The full rule, with its reasons, is the architecture rule of DFXswiss/wallet-api,
[docs/architecture-rule.md](https://github.com/DFXswiss/wallet-api/blob/develop/docs/architecture-rule.md) on its
`develop` branch. It is checked by `src/__tests__/wallet-api-only.test.ts` of this package and by
`packages/core/src/__tests__/wallet-api-base-url.test.ts`, both part of `npm test`.

Today's violations have one place: the list `KNOWN_VIOLATIONS` in `src/__tests__/wallet-api-only.test.ts`. Each entry
is the exact `file:line: finding` of the check, with the inventory number of the wallet-api migration plan (C1 to C5,
removed by migration step 10; C7, `spark/loader.ts`, which loads the Breez SDK module only for the device's signers).
C7 stays as long as the module is imported: the device signs with the SDK's `defaultExternalSigners`, which compute
and open no connection (proven by `src/__tests__/spark/spark-real-sdk.test.ts`). The test compares found and listed violations as
multisets: it fails on any new violation, also a second one of a listed kind or a listed one on another line, and on a
listed one that is gone, so the list only shrinks. Nothing may be added to it. The one allowed change: when an edit
moves a listed line, its entry gets the new line number, with the same file and the same finding text. A type-only
use of a client has its own finding text, so turning a listed type-only import into a value import is a new
violation.

What the check reports, besides the DFX API clients and `@dfx.swiss/react` (the same list as in CONTRIBUTING.md of
this repository):

- an import, `import()` or `require` of a module on the list `NETWORK_MODULES` in the test: the Node.js network
  modules (`http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`), the HTTP and socket clients `axios`, `undici`,
  `node-fetch`, `cross-fetch`, `isomorphic-fetch`, `ky`, `got`, `ws`, `isomorphic-ws` and `socket.io-client`,
  `ethers`, `viem`, `web3`, the `@breeztech/`, `@reown/` and `@walletconnect/` packages, and the hardware wallet SDKs
  `@ledgerhq/`, `ledger-bitcoin`, `@trezor/` and `@bitboxswiss/` (exempt only as the extension below says); another
  package with its own connections is for the review;
- `import()`, `require` and `import x = require()` with a computed module name or a URL (`https:`, `data:`); `require`
  used other than as a direct call, `module.require`, `globalThis.require` and `createRequire` (by name, imported,
  also under a string name, as a property of the module object, or read from it by destructuring);
- the network globals `fetch`, `WebSocket`, `WebSocketStream`, `XMLHttpRequest`, `EventSource`, `sendBeacon`,
  `fetchLater`, `WebTransport`, `RTCPeerConnection`, `Image`, `Worker`, `SharedWorker`, `importScripts`,
  `serviceWorker` and `caches`: by name, through a global object (`globalThis`, `window`, `self`, `navigator`,
  `global`, `top`, `parent`, `frames`, `opener`, a frame such as `window[0]` or `window['0']`, `document.defaultView`, chains of them
  such as `window.navigator.sendBeacon`, also inside `(0, …)`), by bracket access with a written-out key
  (`globalThis['fetch']`), and by destructuring in a declaration, a parameter default, an assignment or a `for … of`
  over an array of global objects, also nested, with defaults (`{ navigator: { sendBeacon } = {} }`) and in nested
  arrays (`[[{ fetch }]] = [[globalThis]]`);
- a computed property of a global object, and copying one with `...rest` or `{ ...globalThis }`;
- code from a string: `eval` and `Function` in any use, also through a global object (`globalThis.eval`,
  `window['Function']`, `const { eval: e } = globalThis`), and `setTimeout` or `setInterval` whose first argument is a
  string, a template (also a tagged one), a `+` of strings or a call.

Everything else that reaches the network or runs code the check cannot read is for the review to reject. That is,
among others: the global object or one of the names above passed on under another name
(`const g = globalThis; g.fetch()`, `const st = setTimeout`), a string passed to a timer through a variable,
`Reflect.get` and `Reflect.construct`, the constructor of a function (`(async () => {}).constructor`), navigation (`location.href`,
`window.open`), DOM elements that load from a URL, and calls through an injected client whose type-only import is a
listed violation (C2 to C5: the listed entry covers the import, not each call).

**Extension for hardware wallets (device transport only).** The hardware signers (`src/hardware/`, the subpath
exports `@dfx.swiss/wallet/hardware/*`) load the SDKs of Ledger (`@ledgerhq/hw-transport-webhid`, `@ledgerhq/hw-transport-web-ble`, `ledger-bitcoin`),
Trezor (`@trezor/connect-web`) and BitBox02 (`@bitboxswiss/bitbox-api`), which open their own connections: to the device over
WebHID, WebUSB or Web Bluetooth, for Trezor to Trezor's Connect page (Connect 9: iframe and popup of
`connect.trezor.io`, or a self-hosted `connectSrc`; Connect 10: Suite web popup on `suite.trezor.io`) or Trezor Suite on
the desktop, and for BitBox02 without WebHID to the BitBoxBridge on `localhost`. They are used only to read
the account xpub and fingerprint, show an address, and sign a PSBT or a key proof that this package checked; no wallet data (balances,
history, UTXOs, fees, prices, previous transactions) comes from them, and nothing is broadcast through them: wallet
data still comes only from wallet-api, and the signed transaction goes to wallet-api. The check knows these modules
(`NETWORK_MODULES`) and exempts exactly one import per SDK, each in its own module of `src/hardware/sdk/`, listed
one by one in `HARDWARE_TRANSPORT_EXEMPTIONS` of `src/__tests__/wallet-api-only.test.ts`; every other finding in
`src/hardware/` counts, `KNOWN_VIOLATIONS` is unchanged, and the passkey wallet (`@dfx.swiss/wallet`) does not import
these modules. See
[Hardware wallets](#hardware-wallets).

The one exception of the rule is the DFX login for buy and sell in the app. It does not cover wallet data: balances,
history, prices, fees, and the blocklist never come through the DFX API, so `DfxData`, `PricePolicy`, and `Blocklists`
stay violations. Spark has no exception besides scan to pay (below): the Breez SDK runs in the sync service of
wallet-api, and the device only signs and talks only to wallet-api (see [Spark device signer](#spark-device-signer)). The device still
imports the SDK module for its local signers (`defaultExternalSigners`), so `spark/loader.ts` stays listed; those
signers only compute and open no connection, which `src/__tests__/spark/spark-real-sdk.test.ts` proves with the real
SDK (every network path replaced by a failing spy).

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
[Scan to pay](#scan-to-pay) below.

## Installation

```bash
npm install @dfx.swiss/wallet
```

The package ships ES2020 ES modules for browsers and needs no Node polyfills. It depends on Breez SDK Spark
(`@breeztech/breez-sdk-spark`, pinned to `0.28.3`) but loads it only on first use and only behind the Spark switch,
through the dynamic import in `src/spark/loader.ts`, and uses only its local signers; it does not depend on
WalletConnect. The package declares `exports`: `@dfx.swiss/wallet`, `@dfx.swiss/wallet/hardware` and one subpath per
hardware signer (section [Hardware wallets](#hardware-wallets); their device SDKs are optional peer dependencies), and
the modules below `dist/`. A deep import resolves with or without its extension: `@dfx.swiss/wallet/dist/x` and
`@dfx.swiss/wallet/dist/x.js` both give `dist/x.js` (types `dist/x.d.ts`), `@dfx.swiss/wallet/dist/x.d.ts` the
declarations; other files below `dist/` (source maps) are not exported. Deep imports are not part of the public API.

## Spark device signer

The Breez SDK Spark does not run on the device. It runs in the sync service of wallet-api, one instance per wallet,
with proxy signers (wallet-api `docs/spark-spike.md`). Every signer call of the SDK becomes a sign request in
wallet-api's database; the device reads it through wallet-api, checks it, signs locally and writes the answer back.
**The device only signs and talks only to wallet-api** (`/v1/wallet/spark/*` through `WalletApi`), besides the two
requests of scan to pay that the owner decided (D1 and D2, section [Wallet client rule](#wallet-client-rule-binding)). Its Spark network
follows wallet-api (`sparkNetwork` of `GET /v1/wallet/config`, see [Spark network](#spark-network)): mainnet, or
regtest where the build admits it (LOC by default, never production). The mnemonic and every private key stay on the device; DFX sees the Spark balance and history in its
own database, as it does for Bitcoin. This holds for Spark unchanged; the only seed that leaves the device is an imported
seed, and only as ciphertext (section "Imported seeds").

- **Switch (off by default):** Spark runs only with `enabled: true`. Pass `families.spark` of wallet-api's
  `GET /v1/wallet/config` (set per environment in wallet-api's configuration). While it is off, `SparkDeviceSession.connect` ends
  at once in state `stopped` with `disabled`, and `SparkDeviceSigner.open` throws `spark-disabled`: the SDK is not
  loaded, the mnemonic is not read, and no request is sent, neither to wallet-api nor anywhere else
  (`src/__tests__/spark/spark-switch.test.ts`). The loader is internal: the package exports no function that loads
  the SDK past the switch.
- **Signer, no connection:** `SparkDeviceSigner` creates the SDK's local signers with
  `defaultExternalSigners(keys.mnemonic(), null, network, 1)`; the SDK identity must equal `keys.sparkIdentity()`
  (account 1, `m/8797555'/1'/0'`, the same key on every network), otherwise `spark-identity-mismatch`. The signers only compute and open no
  connection: `src/__tests__/spark/spark-real-sdk.test.ts` runs the real SDK 0.28.3 with `fetch`, `WebSocket`,
  `XMLHttpRequest`, `EventSource` and `net.Socket.connect` replaced by failing spies and checks the identity and
  signatures of a known-answer mnemonic. The SDK connect of the former on-device `SparkWallet` (#275) is removed.
  In the browser, starting the SDK's WebAssembly loads its `.wasm` file from the app's own build (the bundler's asset
  URL); no other request is made.
- **Identity proof (spike 9):** wallet-api binds a Spark identity to an account only when the device proves that it
  holds the identity key. Before its Spark address is stored (`PUT addresses`, purpose `address`, in `WalletApiAuth`)
  and before every session start (`PUT spark/session`, purpose `session`) the device asks for a challenge
  (`POST spark/identity-challenge`), builds the message itself, the title `DFX wallet: prove Spark identity` and the
  lines `purpose`, `account`, `identity` and `challenge`, joined with line feeds, and signs only when wallet-api's
  `message` is exactly that text for its own account, the purpose of the step it is in and its own identity key
  (`spark-identity-challenge-invalid` otherwise, nothing is signed). The account is `accountId` of the device's own
  login or registration answer, passed to the session as `accountId`; it is never taken from the challenge answer, and
  without it nothing is asked (`spark-account-missing`). The signature is made by the key ring alone
  (`signSparkIdentityProof(keys, message)`, `@noble/curves`; owner decision of 2026-12-11: the variant with fewer
  moving parts and no network access from the device): ECDSA secp256k1 over SHA-256 of the UTF-8 text with the
  identity key, 64 bytes `r || s` as 128 hex characters. These are the very bytes the `signMessage` of the Breez
  SDK's Spark signer answers for the same key and text; `spark-real-sdk.test.ts` pins that equality with the real
  SDK 0.28.3 and a known answer. So neither the login nor the proof of a session start loads the SDK's WebAssembly
  for it; login, registration and the session sign with this one function. It signs nothing but a proof (bytes that do not begin with the title line are refused,
  `spark-identity-message-invalid`), and the signature is verified on the device before it is sent
  (`sparkIdentitySignatureHex`). `challenge`
  and `signature` go with the request. A proof wallet-api refuses as invalid (403 `SparkIdentityProofInvalid`: the
  challenge expired after 120 s, was replaced by another tab, or was used) is repeated once with a fresh challenge,
  never in a loop. The session then stops with a reason the app can show: `identity-proof-invalid`,
  `identity-proof-required` (400 `SparkIdentityProofRequired`), `identity-in-use` (409 `SparkIdentityInUse`: another
  account holds a live session on the identity), `identity-challenge-invalid` or `account-missing`; for the address
  the same codes are the `addressSyncError` of `login()` and `register()`. This flow is the only place where the
  device signs that message: it is its own foreground flow and never comes through a sign request (see the policy
  below). Mainnet and regtest behave the same: neither the key nor the message names a network.
- **Session:** `SparkDeviceSession.connect(keys)` opens the signer, announces the session (`PUT session` with the
  identity public key and the proof above), then long-polls `GET sign-requests?waitSeconds=25` (the poll is also the heartbeat), decides
  each request with `decideSignRequest`, signs or refuses, and answers (`POST sign-requests/:id/answer` or
  `/refusal`). It pauses while the page is hidden or offline and stops for good when the key ring is wiped (lock,
  pending requests are refused with `locked`), when wallet-api answers that Spark is off, the identity does not
  match or the wallet session is invalid; every stop or pause ends the session (`DELETE session`) and frees the
  signer. With the signer the session forgets what the user started or confirmed with it: the receives, the sends
  and their signed packages, the open claims and the leaves of sign requests. Nothing of them is bound to the signer
  that follows, which may be the one of another key ring (`connect(otherKeys)` on the same object): after a
  `disconnect`, a new `connect` or a pause, a sign request of an earlier `receive` or `send` job is refused with
  `policy`. A `send()` or `receive()` call that is still running when the session is started for another key ring
  ends with `spark-session-not-running` instead of binding its send or receive to the other wallet (a send the user
  already cancelled ends with `spark-session-not-running` while it is still `requested`, or `spark-send-cancelled`
  once it is `prepared`; in either case it is not bound to the other key ring and nothing is signed, no refusal is
  posted after the session ended, and one already sent is neither withdrawn nor sent again): a send checks
  the key ring again directly before the user's yes binds it (for a leaf swap and for a package) and directly before
  its package is signed, after every request in between, so neither a swap nor a package is signed by the signer of
  another key ring; after a pause
  with the same key ring a send that waits for the user goes on, and the user's yes binds it then. Other errors back off from 2 s to 60 s with ±20 % jitter. The newest `connect`/`disconnect` call wins. Call
  `disconnect()` when the wallet locks; otherwise the session notices the wiped key ring at its next round.
- **Parallel public keys:** the requests of one poll are handled in the order they arrive, one at a time, except the
  public keys of leaves (`getPublicKeyForLeaf` of the Spark signer, in every job but `address`): they are answered
  beside the others, at most `SPARK_PARALLEL_KEY_ANSWERS` (4) at once, and no other request waits for them. Such a
  request reads only the binding of its job; it changes no claim, hash, held leaf, binding or signer state, so its
  answer and the decisions of the other requests do not depend on each other. Each gets every check of the loop
  (arguments, job binding, expiry, answers too large before, closed requests), and right before its answer is sent
  the session checks that it still runs: after `disconnect`, a new `connect` or a stop nothing is sent, and after a
  lock the request is refused with `locked`. The round ends only when all its key answers have ended. A key answer
  that failed ends the round like any failed answer, after the other key answers: no further request is handled in
  that round, the session is announced again, and what was not answered comes again with the next poll.
- **Policy (spike 6.2):** every sign request names the job of the sync service that caused it. The device signs
  `signAuthenticationChallenge` only for job `session` and only for a login challenge of this identity
  ([Login challenge rule](#login-challenge-rule)), `prepareClaim` only for `claim` and for a `send` the user
  confirmed on this device (whose leaf swap with the SSP ends with the claim of the leaves that come back),
  `prepareLightningReceive`
  only for a BOLT11 `receive` the user started on this device,
  `prepareTransfer` only as a leaf swap inside a send the user confirmed together with that swap, of exactly the
  value the confirmation showed, to the pinned SSP identity, once per confirmation, and `signFrost` never in the job `session` and only for a hash the device computed itself in the
  same job ([FROST rule](#frost-rule); a `receive` or `send` job must be one of this device), or for the renewal of
  a leaf whose every transaction the device built itself and found to stay with the wallet's own key
  ([Renewal rule](#renewal-rule)). `signLeafRefundSpend` is always refused.
  **A send is bound at the user's confirmation, not at its creation:** from `POST send` until `confirm` answered
  `true` (and the passkey answered, where it is required) the device knows the send but answers in its job only public
  keys and the renewal of a leaf, which moves nothing ([Renewal rule](#renewal-rule)); `prepareTransfer`,
  `prepareClaim`, `signMessage` and every `signFrost` without a renewal context are refused with
  `policy` (reason `unconfirmed-send`), at once and without holding the request back. The same holds while the user
  asked for a current package with `'renew'`, and after a decline the send is unknown again. So a leaf swap with the
  SSP is signed only inside a send the user confirmed with it ("A send that needs a leaf swap" below): a sync
  service that swaps while it prepares a send, before the user saw it, gets no signature for that swap, and neither
  does one that asks for a swap in a send whose confirmation named none.
  Public keys (`getIdentityPublicKey`, `getPublicKeyForLeaf`) are answered. The complete list of what the identity
  key signs, and the table of every method the device answers, are in
  [What the device signs](#what-the-device-signs). `signMessage` signs two messages only: the
  claim message the device built itself, once, in the job the claim was prepared in, and in the job `address` the
  register message of the wallet's own Lightning address ("Lightning address" below); every other message, and so
  every DFX login text, is refused. The rule with the format of the claim message is its own section,
  [Claim signature rule](#claim-signature-rule). The device always
  refuses the static-deposit methods (`getStaticDepositPublicKey`,
  `prepareStaticDeposit`, `prepareStaticDepositClaim`, static-deposit refunds: they would reveal the deposit secret),
  watchtower recovery, the token methods and `signSparkInvoice` (a signature of the identity key over 32 bytes of the
  request, see [What the device signs](#what-the-device-signs)), and every call of the Breez signer (its allow-list of derivation paths is
  empty and never contains `m`, the identity key). No sign request yields an identity proof: `signMessage`,
  `signAuthenticationChallenge` and the `userStatement` of `prepareStaticDepositClaim`, `startStaticDepositRefund` and
  `startWatchtowerExitRecovery` sign given bytes with the identity key in the proof's scheme, so each of them is
  refused (`policy`) when its bytes contain the title `DFX wallet: prove Spark identity` anywhere, and when its bytes
  are neither a `Uint8Array` nor an array of integers 0 to 255 and so cannot be checked; this is decided before
  anything else about the method, also for the four that are refused anyway. Every `signFrost` job must carry the flag `adaptorV2` and the
  key to sign with (`derivation` with a `type`) that SDK 0.28.3 requires (`invalid-request` otherwise: the SDK's
  signer cannot read a job without them). The SDK signer's
  synchronous questions `isRemote` and `supportsAdaptorV2` are answered by the sync service itself and are no sign
  requests (`unknown-method`). Refusal codes: `policy`, `unknown-method`, `invalid-request`, `locked`, `answer-too-large`. A refusal never
  signs.
- **Deny by default (owner decision of 2026-12-11: what is not needed is refused):** a `signFrost` request is
  refused with `policy` when any of its jobs
  - carries `adaptorV2: true` (reason `adaptor-v2`). The sync service's proxy signer answers `supportsAdaptorV2()`
    with false and the SDK sets the flag only for a signer that answers true, so no legitimate job carries it;
  - signs with another key than a leaf signing key (reason `frost-derivation`): only the derivation
    `{ type: 'signingLeaf', leafId: { id } }` is signed. `staticDeposit` belongs to static deposits, which are never
    signed here. `identity` and `htlcPreimage` are refused as well: in the SDK source of tag 0.28.3 (commit
    `a2732768`) every FROST job a flow builds (operator login needs none; deposit claim, transfer and claim, Lightning
    receive, Spark-address receive, BOLT11 send, Spark-address send, leaf swap with the SSP, renewal) uses
    `FrostDerivation::SigningLeaf`, no flow builds an `Identity` or `HtlcPreimage` job, and the SDK's own local signer
    refuses both (`spark_signer_adapter.rs`). A derivation type this client does not know is refused too.
- **A signer call never hangs the session (same decision):** every call of the SDK's signer runs with a time limit
  (`SparkDeviceSigner.call`, `SPARK_SIGNER_CALL_TIMEOUT_MS` = 10 s; a signer call only computes and takes
  milliseconds). For a sign request the limit is the smaller of that and the time left until the request expires
  less `SPARK_SIGN_ANSWER_MARGIN_MS` (2 s) for the answer to travel, so the device answers before wallet-api gives
  up (its sync service waits 60 s for a signature and 30 s for the operator login). A call that does not answer in
  time ends as a refused sign request (`invalid-request`; the refusal codes of wallet-api have no code of its own
  for it) and the session goes on with the next request. A request that has less than the margin left, or no
  readable expiry, is refused without calling the signer. What a timed-out call answers later is dropped inside the
  signer and never sent. The same limit holds for the device's own calls: the signature of a confirmed send (the
  send fails with `spark-signer-timeout`, is closed with `invalid-request`, and a late signature is not posted), the
  identity proof of the session start and the identity check when the signer opens (both are tried again with the
  usual back-off).
- **An answer that is too large is posted once (owner decision of 2026-12-14):** wallet-api answers 413
  `SparkAnswerTooLarge` when the answer of a sign request or the signature of a send is too large (a proxy in front
  of it answers 413 without that code; `isSparkAnswerTooLarge` reads both). It stored nothing, and the same bytes
  never fit, so the device never posts them a second time:
  - a sign request is refused once instead, with the refusal code `answer-too-large` (the `signRequest` event carries
    it as `code`), so that the job waiting for it ends now and not at its expiry. The session keeps running: no
    back-off, no new session start. If that refusal does not arrive, only the refusal is sent again when the request
    is handed out again; the signer is not called and the answer not posted. A `prepareClaim` whose answer was too
    large allows no `signMessage`;
  - a send is not ended by it: a 413 on the posted signature of a package is not trusted to mean that wallet-api
    stored nothing (section "Passkey confirmation of a Spark send"), so the send is only followed, its signed mark holds
    and it is neither renewed nor refused; wallet-api ends it (`answer-too-large` below, or `expired`).
- **What wallet-api makes of it, for an app to show:** the size of what a device signs grows with the leaves it
  covers, and wallet-api asks a device to sign for at most 48 leaves at once. A send that cannot be signed for its
  size ends `failed` with `send.errorCode` `leaf-limit` (more than 48 leaves: no sign request was made) or
  `answer-too-large` (the device refused after a 413); `sparkSendSizeError(send)` of `@dfx.swiss/core` reads it, and
  `send()` answers such a send as `{ outcome: 'failed', mayPayAgain: true }` with the send. An incoming transfer that
  cannot be claimed for its size leaves `wallet.errorCode` of `state()` at `claim-leaf-limit` or
  `claim-answer-too-large` until a later sync claims (`sparkStateSizeError(state)`). The types are
  `WalletSparkSendSizeErrorCode` and `WalletSparkStateSizeErrorCode`. Paying the same amount again as it is does not
  help in either case; a smaller amount may.
- **Bytes the caller chooses:** on every call that signs given bytes with the identity key (`signMessage`,
  `signAuthenticationChallenge` and the `userStatement` of `prepareStaticDepositClaim`, `startStaticDepositRefund` and
  `startWatchtowerExitRecovery`) the device refuses, under every job, a DFX login text, and on all of them but
  `signMessage` every message form of the LNURL server (`isLnurlServerMessage`: bytes that start with `breez-lnurl:`,
  and the forms from before `v2`). This comes before the rule of the method itself
  ([What the device signs](#what-the-device-signs)).
- **Lightning address (wallet-api `docs/lightning-address.md`):** the wallet's own address `<name>@<domain>`. The
  domain is pinned per environment in the client (`LIGHTNING_ADDRESS_DOMAINS`, chosen by the `env` option of
  `SparkDeviceSession`); an environment without one signs no register message and shows no address. The name is the
  first 16 lower-case hex characters of SHA-256 over `dfx-lightning-address:v1`, LF, the domain, LF, the identity
  public key (`lightningAddressName`, known-answer vectors in `src/__tests__/fixtures/lightning-address-v1.json`).
  The sync service of wallet-api registers it; a sign request of the job `address` names the row that
  `GET spark/lightning-address` answers `pending` with its `id`, and the device signs only the register message of its
  own name on that domain: exactly the six LF-separated fields `breez-lnurl:v2`, `register`, the domain, the name, the
  SHA-256 hex of `Pay to <name>@<domain>` and a timestamp within 600 s of the device clock
  (`checkLightningAddressRegister`). `lightningAddress()` reads the address (`WalletApi.sparkLightningAddress`) and
  answers `off`, `pending`, `failed` with wallet-api's code, or `registered` only when the address equals the device's
  own derivation (otherwise `failed` with `address-mismatch`); it keeps the result (`lightningAddressState`) and emits
  `lightningAddress` when it changes, with `undefined` when `disconnect` forgets it. The route answers 403
  `WalletFeatureDisabled` while wallet-api's feature `lightningAddress` is off, or `WalletFamilyDisabled` while the
  spark family is off; both read as `off`. A read without an answer for 10 s ends with `spark-timeout`, one with an
  unreadable answer with `spark-answer-invalid`. When the row of a sign request cannot be read, the request is neither
  signed nor refused: it is tried again until it expires.
- **Wire format:** SDK values travel as JSON; a `Uint8Array` is `{ "$bytes": "<lower-case hex>" }`, a `bigint`
  `{ "$bigint": "<decimal>" }` (`encodeSparkJson`, `decodeSparkJson`). An object with a key `__proto__`,
  `constructor` or `prototype` is refused in both directions (`spark-codec-invalid`; a sign request with one is
  refused with `invalid-request`): assigned to a plain object, `__proto__` would become its prototype, and a check
  of the request would read fields the request does not own.
- **Receiving:** `receive({ method: 'bolt11' | 'sparkAddress', amountSats? | amountFiat?, description? })` creates the receive and
  waits (up to 60 s) for its payment request. Only a BOLT11 receive started this way gets its preimage shares
  (`prepareLightningReceive`); a Spark-address receive needs no signature of the device, its address is derived from
  the identity public key. Each `prepareLightningReceive` makes a fresh preimage on the device, so one receive gets
  at most `SPARK_MAX_RECEIVE_PREPARATIONS` (3) of them: the SDK asks once, and two more cover a repeat of the sync
  service after an answer that did not reach it or a signer that did not answer in time. A call counts before the
  signer is asked, whatever it then answers; a request the policy refuses counts nothing. Beyond the bound the
  request is refused (`receive-prepared`), and so the payment hashes kept for a receive stay bounded as well
  (`spark-dishonest-server-receive-bound.test.ts`).
  **The payment request is shown only when it is this wallet's own.** wallet-api hands it over, and whoever pays it
  pays the wallet it names, so `receive()` checks it on the device before it answers and throws
  `SparkReceiveMismatchError` (code `spark-receive-mismatch`, with `mismatch`) otherwise; the app shows nothing
  then, and the device signs nothing more for that receive:
  - `bolt11`: the invoice is one of the session's network (`payment-request` otherwise); its payment hash, read on
    the device from the tagged field `p` (`decodeBolt11`, `bolt11PaymentHash`: exactly one `p` of 52 words, in fields
    that fill the invoice), is one the device's own signer made for this very receive in its
    `prepareLightningReceive` answer (`payment-hash` otherwise: an invoice of another hash, an invoice shown without
    the device having been asked, the hash of another receive); and its amount is exactly the `amountSats` the user
    asked for, compared in millisatoshis, or none when the user gave none (`amount`). The preimage of that hash is
    made on the device and split for the operators, so a payment to it can only be claimed by this wallet. The
    signature of the invoice, its description and its expiry are not checked;
  - `bolt11` asked for in fiat (`amountFiat` instead of `amountSats`; refused with `spark-amount-invalid` before
    wallet-api is asked when it is malformed, comes with `amountSats`, or with `sparkAddress`): wallet-api converts the
    amount with its current price. The answer must carry the fiat amount the user entered, a price of its currency
    (`rate`) and `amountSats` that are that amount at that price, rounded up as wallet-api does (`checkSparkFiatQuote`,
    the check of a send in fiat; `fiat` otherwise), and the invoice must ask for exactly those `amountSats`
    (`amount`). The device cannot know the market price: it checks that amount, price and sats fit together, and the
    app shows all three. It needs no key of its own, so a password session gets it exactly as a PRF session;
  - `sparkAddress`: the payment request is the Spark address of this wallet's identity key on the session's network
    (`address` otherwise).

  `followReceive` of a receive this session checked hands on no row that shows another payment request than the
  checked one (`payment-request`). A receive of an earlier page load, or of the session before a `disconnect` or a
  pause, has no payment hash on the device any more (nothing is stored): its rows are read as wallet-api answers
  them, so an app shows the payment request from the answer of `receive()` and not from a later read. The answer
  carries `invoiceExpiresAt`, `paid` (`false`, then `true`; `null` for a Spark address), `paidAt` and `paymentId`.
  `followReceive(id, { intervalMs?, stopped?, onUpdate? })` reads `GET receive/:id` every 5 s
  (`SPARK_RECEIVE_FOLLOW_MS`; wallet-api stores a payment with its sync every 30 s) and answers
  `{ receive, outcome }`: `paid`; `expired` once the invoice ran out and a read 60 s later
  (`SPARK_RECEIVE_FOLLOW_GRACE_MS`) still shows it unpaid; `stopped` when `stopped()` says so; `none` for what cannot
  be followed (a Spark address, a receive that is not ready, a wallet-api without `paid`). It reads nothing while the
  page is hidden or offline, as the session does.

- **Sending (spike 6.1):** `send({ destination, amountSats? | amountFiat?, maxTotalSats?, clientRequestId? }, confirm,
{ onProgress? })` reads the destination on the
  device (`parseSparkDestination`: plain Spark address or BOLT11 invoice of the session's network, the two
  destinations wallet-api accepts; a destination of the other network, Lightning addresses, LNURL strings, Bitcoin
  addresses, Spark invoices and BIP-21 URIs are refused, as wallet-api refuses them), creates the send, waits until the sync service has prepared it, and checks the
  package with `checkSparkSend` before it is signed: the target equals the confirmed destination; the receiver
  of the transfer is the identity inside the confirmed Spark address, or for Lightning the SSP identity pinned in the
  client for the session's network
  (`SPARK_NETWORKS[network].sspIdentityPublicKey`, from `defaultConfig(network)` of SDK 0.28.3); a BOLT11 amount is read from the
  invoice on the device (`decodeBolt11`), an amount-less invoice takes the amount the user entered, a Spark address
  exactly the requested `amountSats`; a send to a Spark address has no fee (`fee` otherwise: every leaf of such a
  transfer goes to the receiver, so a "fee" would be more money for the receiver, and SDK 0.28.3 builds such a package
  with a fee of 0, `build_spark_package`); amount plus fee stay within `maxTotalSats` when the caller gave one; the
  package has not expired. Then `confirm` shows amount, fee and total, the device signs
  `package.prepareTransfer` and posts the signature. A mismatch throws `SparkSendMismatchError`; nothing is signed.
- **What binds the total:** `maxTotalSats` is optional on every send. Without it the bound is what the user confirms:
  `confirm` gets `amountSat`, `feeSat` and `totalSat` of the prepared package, and the device signs only that package;
  a package renewed after the yes is never signed with a higher fee (next point). The amount is checked on the device as
  above, and so is the fee of a send to a Spark address, which must be 0. The fee of a Lightning payment is not:
  without `maxTotalSats` the fee is whatever wallet-api prepared, the package applies no limit
  of its own, and the user's confirmation of the shown fee is its only guard. So the screen must show the fee and the
  total before `confirm` answers `true`. With `maxTotalSats` a total above it is refused (`total`) before the user is
  asked.
  A prepared send the device does not sign (mismatch, declined, signing failed) is closed at once with
  `POST send/:id/refusal` (`policy`, `user-declined` or `invalid-request`), so it no longer counts as open.
  **The package comes with its sign context** (`signContext` of the send, `WalletSparkSignContext` of
  `@dfx.swiss/core`): for every leaf the package gives away its node transaction, its direct transaction, the
  sequence of its refund and its verifying key. Before the user is asked, the device rebuilds the refunds of these
  leaves ([FROST rule](#frost-rule)) and checks that the leaves are worth exactly `amountSat + feeSat`, by the
  values in the node transactions whose hashes it will sign. A package without a context the device can read, with
  the data of other leaves, or with leaves worth more or less is not signed and not shown (`SparkSighashError`, code
  `spark-sighash-mismatch`, with `mismatch`; the send is closed with `policy`). A BOLT11 invoice whose payment hash
  the device cannot read beyond doubt is not paid (`SparkSendMismatchError` `payment-hash`).
- **A send that needs a leaf swap (wallet-api `docs/spark-spike.md`, 6.4):** when the wallet's leaves do not add up
  to amount plus fee, wallet-api answers the send as `prepared` **without a package**: `package` and `signContext`
  are `null`, and `amountSat`, `feeSat` and `swap: { sats, confirmedAt: null }` are set (`WalletSparkSendSwap` of
  `@dfx.swiss/core`). `swap.sats` is the value of the leaves that go to the service provider, which sends leaves of
  the same total back in the denominations the payment needs. `send()` treats such a row as a swap to confirm:
  1. **Checked before the user is asked** (`checkSparkSwapSend`): the amount is the one the user entered or the
     invoice carries, for an amount in fiat the quote fits (`checkSparkFiatQuote`), a send to a Spark address has no
     fee, amount plus fee stay within `maxTotalSats`, and `swap.sats` is whole sats above zero
     (`SparkSendMismatchError`: `amount`, `fee`, `total`, `fiat`, `rate`, `amount-invalid`, `swap`). A swap above `SPARK_SWAP_MAX_SATS` (1 000 000 sats) is refused here, before
     the question, with `SparkSwapTooLargeError` (code `spark-swap-too-large`, with `swapSats` and `maxSwapSats`; its
     message is the sentence `SPARK_SWAP_TOO_LARGE_MESSAGE` for the user). The send is closed with `policy`.
  2. **One confirmation.** `confirm` gets `amountSat`, `feeSat`, `totalSat` and `swapSats` (`null` for a send
     without a swap). The screen must show all of them: with the yes the user trusts the service provider with up
     to `swapSats` in this payment. The passkey confirmation (wallet-api's `transactionPasskeyConfirmation`) applies to
     this confirmation exactly once: the challenge is prepared before the step is offered, `approval.approve()` opens
     the prompt in the click, and wallet-api takes the assertion of that click with the confirmation of the swap.
  3. **After the yes** the device binds the send for one swap of exactly `swapSats` and one package of exactly
     `amountSat + feeSat`, and calls `POST send/:id/confirm` (`sparkConfirmSend`, with the assertion while wallet-api asks for one; repeating it changes
     nothing at wallet-api, so a lost answer is asked again, `SPARK_SEND_CREATE_ATTEMPTS` times). 410
     `SparkRequestExpired`: the send is renewed, and what is prepared then needs a new confirmation. Stage
     `swapping`: the sync service runs the swap as sign requests of the send (`prepareTransfer` with the `swap`
     context, then the claim of the leaves that come back), and `send()` waits for the next status ("Waiting for the
     next status" below), for up to `timeoutMs` (default `SPARK_SEND_PREPARE_TIMEOUT_MS`), until the package is stored
     or the send is final.
  4. **The package** that follows is checked like every package (`checkSparkSend`, its sign context, its value) and
     signed **without a second question** when its amount and fee are the confirmed ones. Any other package is
     refused, not offered again: `SparkSwapChangedError` (code `spark-swap-changed`, with the confirmed and the new
     amount and fee; the send is closed with `policy`).
  5. **One swap and one package per confirmation.** A renewal of the send (it ran out during the swap, or its
     package ran out before or after the signature) ends the yes: what is prepared next is shown and confirmed
     again, also with the same amount and fee. A row that shows a swap to confirm again is a new question, and the
     yes before it covers nothing of it. A swap wallet-api calls confirmed (`swap.confirmedAt`) that this session did
     not confirm is only waited for; the device answers none of its sign requests and asks before it signs the
     package.

  A send that failed on the way carries wallet-api's `errorCode`: `sign-context`, `package-value`, `swap-cap`,
  `swap-not-minimal`, `swap-changed`, `swap-incomplete` or `swap-interrupted`
  (`WalletSparkSendSwapErrorCode`, `sparkSendSwapError(send)` of `@dfx.swiss/core`); `send()` answers it as
  `{ outcome: 'failed', mayPayAgain: true }`. With `swap-interrupted` the outcome of the swap is unknown and the
  payment was not sent; what the swap moved comes back with a later sync and is claimed in the same session ([Held
  leaf rule](#held-leaf-rule)). The wallet state carries `claim-sign-context` while a claim had no leaf
  data to hand over (`sparkStateSignError(state)`).

- **The cap of a swap and what it costs (owner decision of 2026-12-15: the cap stays at 1 000 000 sats, with the
  minimal-set rule):** a swap gives away whole leaves, and no leaf the payment does not need. So **a wallet whose
  only leaf that covers a payment is worth more than 1 000 000 sats cannot make that payment** until the cap
  changes: wallet-api ends the send `failed` with `swap-cap`, or the device refuses it with `spark-swap-too-large`.
  Typical case: a wallet funded by one large deposit (one leaf of, say, 5 000 000 sats) that wants to pay 20 000
  sats. An app maps both codes to one text (`SPARK_SWAP_TOO_LARGE_MESSAGE` is a ready sentence); a smaller wallet
  balance per leaf, or a change of the cap, are the ways out, and neither is the user's to take on the confirm
  screen.
- **The confirmed fee is binding (owner decision Q5 of 2026-12-14):** what is signed carries exactly the amount and
  the fee the user confirmed. The device signs only a package whose `amountSat` and `feeSat` are the ones `confirm`
  showed. When a package has to be prepared again after the user's yes (it ran out while they decided, or on its way:
  410 `SparkRequestExpired`) and the new one costs more, the send is rejected with `SparkFeeIncreasedError` (code
  `spark-fee-increased`, with `confirmedFeeSat` and `feeSat`): nothing is signed for it, the user is not asked a
  second time, and the send is closed (`POST send/:id/refusal`, `policy`). There is no cap and no tolerance: one sat
  more is rejected. A lower fee is not signed silently either: the existing rule shows and confirms it again, and the
  fee confirmed last is the one that binds from then on. A package the user asked for with `'renew'` is not confirmed
  yet and is shown with whatever it costs. For Bitcoin (`BitcoinSend`) the same holds by construction: `confirm`
  shows amount and fee read from the PSBT on this device, exactly that PSBT is signed (the signed transaction must
  have its txid), `send()` prepares once, and a transaction that is not the one shown, dearer or cheaper, is refused
  with `confirmed-payment-changed` before the key signs; a fee that no longer holds is a new `send()` with a new
  review.
- **One payment intent, one send:** every send carries a `clientRequestId` (a UUID). The caller makes it once per
  payment intent, or the session does and reports it with the first `onProgress`; wallet-api answers the same id with
  the same destination and amount with the same send, in whatever state it is. So a lost answer is asked again with
  the same id (the session does that itself, `SPARK_SEND_CREATE_ATTEMPTS` times), and a `send` repeated with the id
  after a failure or a reload takes the send up where it stands: prepared again, checked and confirmed while it is
  unsigned, only followed once it is signed. It is never signed twice. With `sendRecords` the id, in upper or lower
  case, stays bound to that payment on this device: a `send` that names it with another destination, amount, lookup or
  swap ends with `spark-send-mismatch` before anything is stored or posted, so the first payment can still be continued.
  Of two such calls at once in one session the first binds the id and runs.
- **Two ends wallet-api defines, each with its own code:**
  - **429 on `POST send`:** creating a send takes from the budget of the destination check (60 requests per account
    and minute for both together). The request after the last one answers 429 `DestinationRateLimited`, and `send`
    throws `SparkSendRateLimitedError` (code `spark-send-rate-limited`, `retryable` true, wallet-api's `userMessage`
    when it sends one, and the `clientRequestId` of the intent). wallet-api stored nothing and nothing was signed;
    the session does not repeat the request. The same intent can be sent again a little later with the same id.
  - **A send that is no longer stored:** wallet-api removes a send 30 days after it became final (`published`,
    `failed`, `refused`, `expired`); a send that is not final is never removed. After that `GET send/:id` and the
    other routes of the send answer 404 `SparkRequestNotFound`, and `readSend`, `followSend`, `renewSend` and
    `declineSend` throw `SparkSendGoneError` (code `spark-send-gone`, `gone` the id). It is never an open payment;
    the payment of a published send stays in `payments()`. Its `clientRequestId` is free again from then on: a
    request with it stores a new send. So repeat a payment intent only while its send is known (an answer of this
    session, or a row of `sends()`), never an id kept for more than 30 days.
- **Amount in fiat:** with `amountFiat: { amount: '10.50', currency: 'chf' | 'eur' | 'usd' }` instead of `amountSats`
  wallet-api converts once at its current price. The sats exist only when the send is prepared, so the device checks
  the quote then (`checkSparkFiatQuote`: the send carries the fiat amount the user entered, a price of that currency,
  and sats that are this amount at this price, rounded up; mismatch `fiat` or `rate`) and `confirm` gets
  `amountSat`, `feeSat`, `totalSat`, `amountFiat` and `rate`. The user confirms the sats: the device signs only a
  package with exactly the amount and fee it showed, never a total above it, and not above `maxTotalSats` when one
  was given. An invoice with its own amount takes no fiat amount.
- **Confirmation:** `confirm(prepared, approval)` is the confirmation of a send. It answers `true` (sign),
  `false` (decline) or `'renew'` (ask wallet-api for a current package and confirm that one). The handler of the
  confirming click calls `approval.approve()` first: while wallet-api asks for the passkey
  (`approval.passkeyRequired`), that opens the passkey prompt inside the click, and the device signs the package only after
  wallet-api took the assertion (stage `verifying`), see
  [Passkey confirmation of a Spark send](#passkey-confirmation-of-a-spark-send).
- **Renewal:** a package that ran out before the signature (before or while the user decided, or when the confirmation
  arrives: 410 `SparkRequestExpired`), a send that expired unsigned, and an unsigned send that already holds the invoice (409
  `SparkInvoiceSendOpen` with `sendId`) are renewed with `POST send/:id/renew` and go through prepare, check and
  confirm again, at most `SPARK_SEND_MAX_RENEWALS` times (`spark-send-expired` then). Rule, once the user has
  confirmed and the device has signed nothing yet: a renewed package with exactly the confirmed amount and fee is
  signed without a second question (while wallet-api asks for the passkey it is confirmed again, for its own
  passkey prompt); one with a higher fee is rejected (see "The confirmed fee is binding"); one with a lower fee or
  another amount is shown and confirmed again.
- **One signed package per confirmation:** a yes of the user signs one package, and a package that has left the
  device is the only one of its `send()`. When wallet-api answers the posted signature with 410 `SparkRequestExpired`,
  the device treats it like a lost answer: wallet-api may hold the package and may have collected the shares of its
  refunds meanwhile, so nothing is renewed and nothing is signed again in that `send()`; the send is only followed
  (a package that really ran out ends `expired`), and the signed mark of the payment holds. The device signs a package
  only while a yes for that send stands (`spark-send-unconfirmed` otherwise, for example for a send declined between
  the yes and the signature). What the user confirmed is kept in the memory of the session only: the app stores no
  wallet data on the device. The rule holds without storage, because a confirmation is never restored, only given:
  after a reload (a new `SparkDeviceSession`), and after `disconnect()`, a pause or a stop of the session, the device
  knows no send, answers no signing request of any send job, and signs a package only inside a `send()` call, which
  asks the user before every package it signs. A send signed before a reload is only followed.
- **When nothing is renewed:** nothing is renewed once wallet-api holds a signature or may hold one
  (the answer of the signature was lost, or it answered 410 after the signature): such a send is only followed. An invoice whose send is already signed
  throws `SparkSendOpenError` with its `sendId`.
- **Waiting for the next status:** while a send is prepared, swapped or followed, the device reads it with a long poll,
  `GET send/:id?waitSeconds=20&knownStatus=<status>` (`SPARK_SEND_WAIT_SECONDS`): wallet-api answers as soon as the send
  changes, otherwise after `waitSeconds` with the send unchanged. The first read is made at once. The reads run beside
  the loop of the sign requests and hold nothing of it up, and every answer passes the same checks as before.
  - **A wallet-api without the long poll** ignores both values and answers at once. After an early answer that shows
    nothing new the device pauses for a second (`SPARK_REQUEST_POLL_MS`), so it reads once per second. An early answer
    that shows a change (`status` or `updatedAt`) is followed at once, but never twice in a row.
  - **While a leaf swap runs** every wait is one second long: the package that follows it keeps the status `prepared`,
    and wallet-api ends a wait for such a change only when the change comes during the wait.
  - **Lost answers:** a read without an answer counts as lost after `SPARK_SEND_READ_TIMEOUT_MS` (30 s, longer than the
    wait). During a leaf swap and while following it is asked again after a second; during the preparation it ends the
    call with its error, except for a send the user cancelled, whose reads are asked again ("Cancel before the yes"). An
    answer lost while the page was hidden or offline is always asked again.
  - **The deadlines hold:** a wait ends a second before `timeoutMs` or `followTimeoutMs` is over, and a read or a pause
    still running then ends with it. A cancelled send waits up to `SPARK_SEND_CANCEL_CLOSE_MS` instead of `timeoutMs`
    ("Cancel before the yes").
  - **Offline** ends a waiting read, and nothing is read until the page is online again. **A hidden page** leaves the
    read running; when the page is shown again, a new read replaces it.
  - **The session stops** (`disconnect`, a new `connect`, a lock): a `send()` that waits for its preparation or its swap
    ends with `spark-session-not-running` and refuses nothing, so the next session lists the send as open. A signed send
    is still followed, because following only reads.
- **Following:** after the signature `send` waits for the end of the send (up to `SPARK_SEND_FOLLOW_TIMEOUT_MS`) and
  answers `{ send, outcome, final, mayPayAgain }`: `published`; `failed`,
  `refused`, `expired` (not paid, a new payment may be made); `unknown` (wallet-api could not tell whether the payment
  went out and settles it later: it must not be paid again); `pending` (signed, still on its way when the wait
  ended). `readSend(id)` reads a send, `followSend(id)` follows one to its end, both for example after a reload;
  `renewSend(id)` renews one by id. They only read or renew: a send of an earlier page load is not bound to the new
  session, so the device still refuses sign requests of it.
- **Open sends after a reload (owner decision of 2026-12-11: wallet-api lists open payments, the client keeps no
  storage of its own as the source of truth):** `sends({ open? })` reads `GET sends`: the sends that are not final
  and, without `open: true`, those that became final in the last 24 hours, newest first. `sparkSendResume(row)` of
  `@dfx.swiss/core` names what to do with each row:
  - `follow` (`signed`, `publishing`, `unknown`, any row with `signedAt`): `followSend(row.id)`. It is only read; it
    is never signed, renewed, declined or paid again while it is not final.
  - `takeUp` (`requested`, `prepared` with a `clientRequestId`): `send(sparkSendRequestOfSend(row), confirm)`. The row
    carries everything `send()` needs: `destination`, the amount as it was entered (`amountFiat`, else `amountSats`;
    none for an invoice without a stored amount), the swap through DFX it pays (`dfxSwap` of the row, `swap` of the
    request), if any, and `clientRequestId`, which makes wallet-api answer the same send.
    It is prepared, checked and confirmed again like a new one. `maxTotalSats` is not stored and not needed (the
    confirmation binds the total).
  - `declineOnly`: an unsigned row without `clientRequestId` (a send made without one) cannot be taken up through
    `send()`; decline it or let it expire.
  - `declineSend(id)` closes a prepared send as refused with `user-declined` (409 `SparkRequestClosed` from
    wallet-api for a send that is not `prepared`).
  - **A signed send after a reload, as it is today:** the new session did not confirm it, so it is not bound to that
    session, and a sign request the sync service still makes for it (job `send` with its id) is refused with
    `policy`. Following only reads. The sign policy is unchanged by this; whether such a send still needs a device
    signature after its transfer signature is a question for the sync service.
- **History:** `payments({ offset?, limit? })` reads `GET payments`, the history list of the wallet, and answers it
  unchanged (`WalletSparkPayments` of `@dfx.swiss/core`): `{ payments: [{ id, direction: 'in' | 'out', kind:
'lightning' | 'spark', status: 'pending' | 'completed' | 'failed', amountSats, feeSats, time, invoice, address,
description }] }`, newest first, every field always present (`invoice`, `address` and `description` are `null`
  where there is none). `offset` 0 to 10000 (default 0), `limit` 1 to 100 (default 20); a page shorter than `limit`
  is the last one. The device derives nothing from it. `paymentId` of a send and of a paid receive is the `id` of its
  payment in this list, and the payment of a published send stays here after wallet-api removed the send itself.
- **For a screen:** `SparkDeviceSession` implements `SparkWalletSession` of `@dfx.swiss/core`, the shape
  `useSparkWallet` of `@dfx.swiss/react` takes; neither package imports the other.
- **Reports:** a failed SDK load throws `SparkSdkUnavailableError` with only the kind of the cause (`causeKind`), never
  the original error. Sign request outcomes (`signRequest` event) carry id, job, method and refusal code only.

```typescript
import { DfxApiClient } from '@dfx.swiss/core';
import { SparkDeviceSession, sparkNetworkOf } from '@dfx.swiss/wallet';

const api = new DfxApiClient({ apiUrl }).wallet; // after WalletApiAuth login
const config = await api.config();
// `regtestEnvs` only where a DEV or STG build runs on regtest; LOC admits regtest by default, PRD never.
const network = sparkNetworkOf(config, { env, regtestEnvs }); // 'mainnet' | 'regtest'; throws for refused regtest
// `accountId` and `token` are those of the WalletApiAuth login: the session proves its Spark identity for that account.
const spark = new SparkDeviceSession({
  enabled: config.families.spark,
  api,
  token,
  accountId,
  network,
  env,
  regtestEnvs,
});
await spark.connect(keys); // stays `stopped`/`disabled` while families.spark is false

const { wallet } = await spark.state(); // balance from wallet-api's database
const invoice = await spark.receive({ method: 'bolt11', amountSats: 1000 });
const result = await spark.send(
  { destination, amountFiat: { amount: '10.50', currency: 'chf' }, clientRequestId }, // or amountSats; maxTotalSats is an optional bound
  (prepared) => confirmOnScreen(prepared.amountSat, prepared.feeSat, prepared.amountFiat, prepared.rate),
  { onProgress: ({ stage, sendId }) => showStage(stage, sendId) },
);
if (!result.final) await spark.followSend(result.send.id); // `unknown` and `pending` are never paid again
await spark.disconnect();
```

### Cancel before the yes

An app starts preparing a payment right after the scan, so the user may leave while the send is still checked or
prepared. `send(request, confirm, { cancelled })` takes the user's cancel as a function the session asks at every step
until `confirm` answered `true`, and never after that (`useSparkWallet` of `@dfx.swiss/react` passes it for
`cancelSend()` and for the unmount).

- **What a cancel does:** once `cancelled()` answers `true`, `confirm` is not asked (a confirm step being made ready is
  not offered, also when making it ready fails; one that is asking counts as answered `false`, whatever it answers),
  nothing is confirmed at wallet-api and nothing is signed, not even the renewal of a leaf in the job of its send (also
  not once the call has ended, when it sent a refusal, until a call that is not cancelled takes the send up again or the
  session ends). The call only closes its send: wallet-api refuses only a prepared send (`POST send/:id/refusal`;
  `requested` answers 409 `SparkRequestClosed`), so the call keeps reading the send while it is `requested` and refuses
  it as `user-declined` as soon as it is `prepared`. Only the record of the call's own request id is removed, as
  for a declined send (a record marked signed always stays, and so does the record while another call of the same
  request id goes on with it), so a send that stays open is listed decline-only. For a send taken up through
  `SparkInvoiceSendOpen` the call removes no record, neither its own nor the one of the payment that made the send,
  whose request id is only wallet-api's word: `sends()` removes them (Retention), and such a send that stays open is
  listed to take up or decline while the device holds its record.
  The call ends with
  `SparkSendCancelledError` (code `spark-send-cancelled`, `sendId` when a send was created), except as the races below
  name: a read that fails other than with a lost answer ends with that error, a preparation that runs out with
  `spark-timeout`, and a session that ends or stops meanwhile with `spark-session-not-running` while the call still
  waits for or reads the send, or with `spark-send-cancelled` once it is `prepared` and being closed; in either case it
  is not bound to the other key ring, nothing is signed, and no refusal is posted after the stop.
- **The races:**
  - cancelled before the send is created, also while its record is written, or during a create that names no send: the
    call removes no record (an unsigned record of a send that was never created goes with `sends()` after
    `SPARK_SEND_RECORD_KEEP_MS`, 24 hours, and one stored for a send that is still open stays for it); a send another
    send holds for the invoice (409 `SparkInvoiceSendOpen`) is not taken up, also when the cancel comes while it is
    read, and nothing is posted again;
  - the create answer is still on its way: the send it names is closed as soon as it is prepared, and
    its record removed; an answer that names another send than the one posted ends the call with `spark-send-mismatch`
    ("One send, one send id"), nothing is refused, and no record is removed;
  - a lost create answer: the request is not posted again; the send the lost answer may have stored is looked up by its
    request id in `GET sends` (`SPARK_SEND_CREATE_ATTEMPTS` reads, one second apart) and closed only when it names what
    was posted (destination, amount, lookup); no such send there: the call ends cancelled, and a send wallet-api stored
    all the same stays open with its record; any other refusal of the create: nothing was stored, and the call ends
    cancelled too; a session that stops meanwhile (see below) ends the lookup (`spark-session-not-running`), and
    nothing is bound or removed;
  - a lost read while it waits, and a lost answer of the refusal: asked again (the refusal
    `SPARK_SEND_CREATE_ATTEMPTS` times, never once this device signed a package of the send meanwhile); any other
    refusal ends the closing, the record goes all the same (unless another call of the same request id goes on with
    it, or the send was taken up);
  - the preparation fails, or the send is refused or expires meanwhile: it is closed already and never renewed;
  - the preparation runs out: a cancelled send is waited for up to `SPARK_SEND_CANCEL_CLOSE_MS` (5 minutes) from the
    cancel, beyond `timeoutMs`; then the call ends with `spark-timeout` and the send stays open at wallet-api until it
    expires there, listed decline-only (a send taken up: to take up or decline, while the device holds its record);
  - the session stops (`disconnect`, a new `connect`, also with the same key ring, a lock, or a stop by wallet-api): the
    call stops waiting and posts no refusal from then on, while the send is still `requested` or once it is `prepared`
    and before its refusal was sent, because a stop is no decision about the payment, and without its key ring the
    device can no longer read the records of this wallet that would name a package it signed; a refusal already
    sent is neither withdrawn nor sent again. The record stays, and the next session lists the send as open (take it
    up or decline it) only when no refusal reached wallet-api;
  - wallet-api answers the send as signed (for example signed by an earlier call of its request id), also a `prepared`
    send with a signature the user cancels while asked: it is never refused or unbound, only followed, and the call
    answers its result; the cancel itself removes no record of it, and the ordinary cleanup at its final result still
    applies in the same session;
  - a renewal of the send on its way when the user cancels: after a lost answer the send is read again and refused
    only once it is read as `prepared`; after any other refusal it is closed as it was read; an answer that names
    another send ends the call with `spark-send-mismatch` ("One send, one send id"), and no record is removed.
- **A new `send` while the cancelled one is closing** never takes the cancelled send over. Only a send of the same
  payment meets the cancelled one: the same request id (`resumeSend`, `retrySend`), or the same invoice, which
  wallet-api answers with 409 `SparkInvoiceSendOpen` naming the cancelled send. Such a call waits until the close of
  the cancelled call has ended (the send refused, the close failed, the session stopped or `SPARK_SEND_CANCEL_CLOSE_MS`
  run out), before it posts its request, or, when the other call was cancelled during its create, after the create
  answered. When the cancelled call has ended already and the send the 409 names reads `refused` or `failed`, unsigned,
  there is nothing to wait for. Then it posts again (for a send read closed at most until `SPARK_SEND_CREATE_ATTEMPTS`
  requests are used up; `SparkRequestClosed` then) and goes on with what wallet-api answers: a send of its own for the
  invoice; for the same request id the closed send, which ends `refused`, `mayPayAgain`, or, when the refusal did not go
  through, the send still `prepared`, shown and confirmed like any send taken up. The new call can be cancelled itself
  while it waits: it stops waiting, and nothing is posted, asked or signed for it; a send its create answered before
  goes the way of any cancel, with one read first (refused once `prepared`, also as answered when that read does not
  return, only followed when signed). When the session stops during the wait (also when it is started again, for
  another key ring or with the same one), it stops waiting and ends `spark-session-not-running`, and nothing is posted,
  asked or signed for it. The request id matches in any case. A send of another payment starts at once and never waits
  for a cancelled one.
- **From the yes on** (`confirm` answered `true`) the cancel is no longer asked: the payment is confirmed, signed and
  followed as before. The rules on signed marks, bindings, request ids and records are unchanged: a send this device
  signed, or may have signed, is never refused, only followed.

### Claim signature rule

Owner decision of 2026-12-14, binding: **the device signs only the claim message it built itself, and rejects
everything else.** This section is the rule. Its tests are two files: `src/__tests__/spark/spark-claim-rule.test.ts`
(the rule end to end, through the real session, policy and rule) and `src/__tests__/spark/spark-claim-payload.test.ts`
(which requests and answers give a message at all: the shape rejections and the size limit). The operator pins have
their own file, `spark-operators.test.ts`, and the facts about the SDK's signer are shown with the real SDK in
`spark-real-sdk.test.ts`. The code is `SparkClaimRule` (`src/spark/device/spark-claim-rule.ts`),
`sparkClaimSigningPayload` (`spark-claim-payload.ts`), `checkSparkClaimRequest` (`spark-operators.ts`), the
`prepareClaim` and `signMessage` branches of `decideSignRequest` (`spark-sign-policy.ts`) and `handle` of
`SparkDeviceSession`.

**Why a rule.** `signMessage` signs given bytes with the Spark identity key (ECDSA over SHA-256). It is the one
signer call that could sign anything: a login text, a statement, a message for another service. Breez SDK Spark 0.28.3
needs it for exactly one thing: it ends every claim of a transfer with a signature over the signing payload of the
claim package, which the operators check. Without that signature nothing is received.

**The rule.** The device never signs a message because a sign request carries it. It reads the message for two
things only: to compare it, byte for byte, with a message it built itself, and (before anything else, for every call
that signs given bytes) to refuse bytes that contain the title of the identity proof.

1. **Which `prepareClaim` the device answers.** Only in the job `claim`, and in a `send` this device started (the
   leaf swap of a send ends with the claim of the leaves that come back), and only when the request
   - has the shape of the SDK's request: a transfer id as a lower-case UUID, the sender's identity key as bytes, at
     least one leaf with its node id, sender signature and key ciphertext as bytes (`invalid-request` otherwise);
   - names exactly the pinned operators: the pinned number of recipients, each pinned operator once, each with its
     pinned id, identifier and public key (`policy` otherwise), and the pinned threshold (`policy` otherwise).
     See "Pinned operators" below for why.
2. **The open claim.** When the device has answered such a `prepareClaim`, it builds the message of that claim
   itself, from the request it answered and from its own answer, and keeps it as the _open claim_ of that transfer,
   together with the job it was prepared in. There is one open claim per transfer: a new `prepareClaim` for the same
   transfer replaces it (the older message can no longer be signed, whatever job it was prepared in). The older
   claim is closed as soon as the newer request is decided, not only when it is answered: a `prepareClaim` the
   device refuses, one its signer fails and one whose answer gives no message close it as well. Only a request that
   is held back while this device is still creating the send it names is not decided yet. The claim is opened after
   the signer has answered and is still the session's: an answer that arrives after the signer was closed opens
   nothing.
3. **Which `signMessage` the device signs.** Only when all of this holds:
   - its bytes are the open claim of a transfer: equal in every byte and in length, nothing before, between or
     after (`policy` otherwise);
   - it comes in the job the claim was prepared in: `claim`, which has no reference, or the same send, `send` with
     the id of that send, which must be a send of this device. Another kind of job, a send of another device and a
     claim prepared in another job are refused with `policy`; a job reference that does not fit its job (`claim` with
     a reference, `send` without one) with `invalid-request`;
   - the call has exactly one argument (`invalid-request` otherwise), and it is bytes (`policy` otherwise).
4. **Once.** The open claim is used up before the signer is called. The same message again is refused, also when the
   signer failed or the answer with the signature did not reach wallet-api. A new signature needs a new
   `prepareClaim` answered by the device. That is also what the SDK does: it tries a failed claim again up to five
   times, and every attempt prepares the claim and asks for its signature anew (`claim_transfer_with_retries` and
   `prepare_claim_package` in `crates/spark/src/services/transfer.rs` of the SDK, tag 0.28.3, commit `a2732768`), so a
   transfer whose message was signed can be prepared and signed again; what cannot happen is two signed messages
   from one prepared claim, or a signature for a message that a newer one replaced.
5. **Open claims end with their signer and their session.** They live in the session object, and the session
   starts with a new, empty rule whenever it closes its signer (`disconnect`; `connect`, which disconnects first,
   also with another key ring on the same object; a pause while the page is hidden or offline; a stop) and whenever
   a round failed and the session is announced again with the signer kept. A claim prepared with one signer, key
   ring or announced session is never signed with another.

**What is not checked, and cannot be.** The transfer id and the leaves of a `prepareClaim` are the server's word. The
device talks to no operator, so it knows no transfer before it is asked to claim it and cannot tell a real transfer
id from another one; "the claim message the device built itself" therefore means a message for the transfer the
server named. What bounds a wrong one: a leaf key is usable only if its ciphertext was encrypted to this wallet's
identity key (the signer decrypts it with that key), the shares of its tweak go to the pinned operators only, and the
signature is over a message that names that transfer id and those packages and nothing else. The sender's signature
of a leaf is not checked by the SDK's signer either.

**Pinned operators.** `prepareClaim`, `prepareTransfer` and `prepareLightningReceive` take `operatorRecipients`
(`{ id, identifier, publicKey }` per operator) and a `threshold` from their request. The signer of SDK 0.28.3 splits a
secret with that threshold (the key tweak of each leaf, or the preimage of a Lightning receive) and encrypts one
share to each public key it is given. It checks none of it: any keys, any number of recipients and any threshold are
answered, which `spark-real-sdk.test.ts` shows with the real signer (a key made up in the test decrypts the package of
a claim). In the SDK the values come from its own configuration; on the device they arrive from the server. So the
device pins the operator set per network, `SPARK_NETWORKS[network].operators` (`{ threshold, operators: [{ id,
identifier, identityPublicKey }] }`), read from `defaultConfig(network).sparkConfig` of SDK 0.28.3 and compared with
the installed SDK by the same test: three operators with threshold 2, the same for mainnet and regtest. All three
calls are answered only for exactly that set and threshold (`checkSparkOperatorRecipients`), as sign requests and for
the transfer the device signs for its own send (`checkSparkSend`, mismatch `operators`). No server can name other
operators: a network whose operators are not the pinned ones (a local one of its own) gets no claim, transfer or
Lightning receive signed.

**The message**, every field in order; every length is 8 bytes, big-endian:

| #   | Field              | Bytes       | Source                                                                                                                 |
| --- | ------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| 1   | tag                | 32          | constant: SHA-256 of the words `spark`, `claim`, `signing payload`, each with its length before it (`2c808446…b808de`) |
| 2   | tag                | 32          | the same constant again                                                                                                |
| 3   | length of field 4  | 8           | 16                                                                                                                     |
| 4   | transfer id        | 16          | `transferId` of the `prepareClaim` request the device answered, a lower-case UUID, as its 16 bytes                     |
| 5   | length of field 6  | 8           | 8                                                                                                                      |
| 6   | operator count     | 8           | number of `operatorPackages` in the device's own answer (at least 1)                                                   |
|     |                    |             | then fields 7 to 10 once per operator, sorted by field 8                                                               |
| 7   | length of field 8  | 8           | 64                                                                                                                     |
| 8   | operator id        | 64          | `operatorIdentifier.bytes` of the answer (32 bytes, each operator once) as lower-case hex text                         |
| 9   | length of field 10 | 8           | length of the package                                                                                                  |
| 10  | encrypted package  | as answered | `encryptedPackage` of the answer                                                                                       |

A request or answer of another shape (no UUID, no package, an identifier that is not 32 bytes, an operator twice,
values that are no bytes) gives no message and opens no claim; `spark-claim-payload.test.ts` pins each of them. So
does an answer whose message would be longer than 512 KiB (`SPARK_MAX_ANSWER_BYTES`), counted over the whole message
(tags, transfer id, count, and per operator its identifier, the lengths and the package), as the proxy signer of the
sync service counts it: that is the limit wallet-api stores an answer up to, so packages beyond it never reached
wallet-api and no claim for them needs a signature. The message carries no amount and no network of its own: the amount of a claim is in its leaves, and other
leaves give other packages (field 10); open claims belong to one session, which has one network and one signer. At
most `SPARK_MAX_OPEN_CLAIMS` (16) transfers have an open claim; beyond that the one prepared longest ago is dropped
and then never signed (preparing a transfer again makes it the newest). The proxy signer of wallet-api's sync service
keeps the same number. A `prepareClaim` whose answer wallet-api did not take (413) opens none.

**The tests** (`spark-claim-rule.test.ts`) run the real session, policy and rule; only wallet-api and the SDK's signer
are fakes, and the expected message is built in the test with Node's own primitives. They cover: the message of a
real claim recorded from SDK 0.28.3; every field changed in turn, left out, or with another length; another transfer
id; another amount (the packages of other leaves); operators in another order, one missing, one more; an extra field,
a trailing byte, the message twice, every proper prefix of the message and the message with more bytes after it; a
second use; the message of another claim; the claim of one job in another job, of one send in another send, in a
send of another device and in the jobs `session` and `receive`; a transfer prepared again (the older message), many
times, and across jobs; a `prepareClaim` with another operator key, identifier, id, count or threshold, or of another
shape; a reconnect, a second key ring on the same session object, a pause and a failed round; another session and
another network.

Each test must fail when the rule is loosened, not only when it is removed. Measured on this code (six test files:
`spark-claim-rule`, `spark-claim-payload`, `spark-operators`, `spark-sign-policy`, `spark-device-session-too-large` and
`spark-real-sdk`, 519 tests; red tests per loosened version, each applied alone):

| Loosened version                                                                                | Red tests    |
| ----------------------------------------------------------------------------------------------- | ------------ |
| compare only a prefix: the message is the start of an open claim                                | 5            |
| compare only a prefix: the message starts with an open claim                                    | 4            |
| compare only the first 80 bytes (tags and transfer id)                                          | 25           |
| skip a field of the built message: second tag / transfer id / operator count                    | 50 / 51 / 50 |
| skip a field: operator ids / encrypted packages / length prefixes                               | 51 / 51 / 51 |
| do not sort the operators                                                                       | 2            |
| allow reuse: the session does not use the claim up / using up does nothing                      | 5 / 6        |
| allow reuse: the claim is used up only after the signer answered                                | 1            |
| accept any job: the rule does not compare the job / compares only its kind                      | 5 / 1        |
| accept any job: the policy does not check the kind of job / does not bind the job               | 6 / 6        |
| accept any job: all three checks of the job removed together                                    | 21           |
| open a claim in any job                                                                         | 1            |
| accept every `signMessage`                                                                      | 74           |
| open a claim for a `prepareClaim` the device refused                                            | 14           |
| operators: do not compare the public key / the identifier / the id                              | 14 / 2 / 3   |
| operators: do not compare the number of recipients                                              | 3            |
| operators: do not compare the threshold                                                         | 18           |
| operators: do not check them for `prepareClaim` / `prepareTransfer` / `prepareLightningReceive` | 27 / 6 / 4   |
| operators: do not check them for the transfer of the device's own send                          | 5            |
| operators: take a server's set outside a local build / on mainnet                               | 6 / 2        |
| claim request: do not check its shape (transfer id, sender, leaves)                             | 16           |
| keep open claims when the signer is closed / when a round failed                                | 3 / 1        |
| one per transfer: keep the older message open next to the newer one                             | 7            |
| one per transfer: do not close the open claim first when the transfer is prepared again         | 3            |
| bound: do not drop the oldest claim / keep 50 instead of 16                                     | 2 / 1        |
| size: build a message for packages beyond 512 KiB                                               | 2            |

No loosened version passes all tests.

### Login challenge rule

**The device signs with `signAuthenticationChallenge` only a login challenge of a Spark operator or of the SSP, in
its one encoding, issued to the identity key of its own session, with a timestamp of now. Everything else is refused
with `policy`.** The code is `sparkLoginChallengeRefusal` (`src/spark/device/spark-login-challenge.ts`) and the
`signAuthenticationChallenge` branch of `decideSignRequest`; the tests are
`src/__tests__/spark/spark-login-challenge.test.ts`, and `spark-real-sdk.test.ts` for the real signer.

**Why a rule.** `signAuthenticationChallenge` signs the bytes it is given with the Spark identity key, ECDSA over
SHA-256: the scheme of `signMessage` and of the identity proof. Whoever chooses the bytes chooses what the identity
key signs, and a sign request comes from the server. Breez SDK Spark 0.28.3 calls it in exactly two places:

- **Login at a Spark operator** (`crates/spark/src/operator/rpc/auth.rs` of the SDK): the SDK asks `get_challenge`
  and signs the protobuf encoding of `protected_challenge.challenge`, the message `spark_authn.Challenge`
  (`protos/spark_authn.proto` of buildonspark/spark, commit `467d3893`). The operator verifies the signature over
  `proto.Marshal` of the same message and refuses another version and a challenge older than its timeout
  (`spark/so/grpc/spark_authn_server.go`).
- **Login at the service provider** (`crates/spark/src/ssp/auth.rs`): the SDK signs the bytes of the SSP's
  `protected_challenge` as they came, the message `ssp_authn.ProtectedChallenge`
  (`crates/spark/protos/ssp/ssp_authn.proto` of the SDK).

**The two forms.** Numbers are protobuf varints in their shortest form; `T` is the timestamp, 5 bytes today.

An operator challenge, 72 bytes plus `T`:

| Bytes (hex)  | Field           | Value                                                             |
| ------------ | --------------- | ----------------------------------------------------------------- |
| `08 01`      | 1, `version`    | the number 1                                                      |
| `10` `T`     | 2, `timestamp`  | Unix time in seconds, at most 300 seconds from the device's clock |
| `1a 20` + 32 | 3, `nonce`      | 32 bytes of the operator's choice                                 |
| `22 21` + 33 | 4, `public_key` | the identity public key of this session, compressed, 33 bytes     |

An SSP challenge, 113 bytes plus `T`:

| Bytes (hex)     | Field                         | Value                                                             |
| --------------- | ----------------------------- | ----------------------------------------------------------------- |
| `08 01`         | 1, `version`                  | the number 1                                                      |
| `52` `L`        | 10, `challenge`               | `L`, one byte: the length of the next four rows (74 plus `T`)     |
| `08 01`         | 1, `version` of the challenge | the number 1                                                      |
| `50` `T`        | 10, `timestamp`               | Unix time in seconds, at most 300 seconds from the device's clock |
| `a2 01 20` + 32 | 20, `nonce`                   | 32 bytes of the SSP's choice                                      |
| `f2 01 21` + 33 | 30, `public_key`              | the identity public key of this session, compressed, 33 bytes     |
| `a2 01 20` + 32 | 20, `server_hmac`             | 32 bytes of the SSP's choice (its HMAC over the challenge)        |

The fields come in exactly this order, each once, with nothing before, between or after them. Refused: another
field, order, version or length, a number that is not in its shortest form or is zero, a public key that is not
compressed, a missing or an extra byte (reason `login-challenge`); a challenge issued to another public key than
the one of this session's signer, compared as its 33 bytes (`login-identity`); a timestamp more than
`SPARK_LOGIN_CHALLENGE_MAX_SKEW_SECONDS` (300) from the device's clock, earlier or later (`login-stale`); any
challenge in another job than `session` (`wrong-job`). The refusal code of all of them is `policy`. The parser is
written out in this package, without a protobuf library, and accepts the same bytes as the proxy signer of
wallet-api's sync service (`src/sync/spark/login-challenge.ts` there), which applies the rule before it writes a
sign request; both are tested against the same captured challenges.

**The window.** The operators accept a challenge for 60 seconds, and the proxy signer forwards one only within 120
seconds of its own clock. Both judge by clocks that are kept right; the clock of the device is the user's. A device
that refuses a login for its own wrong clock has no Spark at all, so the device allows five minutes either way, the
usual allowance for a client clock. The window is not what makes a signed challenge harmless (an operator refuses an
old one itself, and the form below does that work); it removes the server's choice of the timestamp bytes beyond
these seconds and refuses a challenge kept from another day. A device whose clock is off by more than five minutes
refuses every login until the clock is set.

**Why such bytes are nothing else.** In a challenge the device signs, a server chooses the nonce, 32 bytes, in the
SSP form the HMAC, 32 more, and the second within the window. Every other bit is fixed by the form, the identity key
and the clock (`spark-login-challenge.test.ts` changes every bit of both forms in turn). The bytes begin with `08 01`
and name the wallet's own key, and so they are none of the other messages a Spark identity key signs or a service
verifies:

| Message                                  | Begins with                                 | Length                   | A challenge (77 or 118 bytes, begins `08 01`) |
| ---------------------------------------- | ------------------------------------------- | ------------------------ | --------------------------------------------- |
| claim message (Claim signature rule)     | the 32-byte tag `2c 80 84 46 …`, twice      | at least 184 bytes       | other first byte, shorter                     |
| identity proof                           | the text `DFX wallet: prove Spark identity` | text                     | other first byte; `08` and `01` are no text   |
| LNURL statement of a Breez LNURL server  | `breez-lnurl:`, or a name, `transfer:`, …   | text                     | other first byte; `08` and `01` are no text   |
| DFX login text                           | `By_signing_this_message,…` or `[env]_By_…` | text                     | other first byte; `08` and `01` are no text   |
| transfer payload (leaf id, transfer id…) | the text of a UUID (hex digits)             | 72 bytes plus ciphertext | other first byte                              |

A signed challenge opens a session of this wallet at the operator or the SSP that issued it and nothing else; such a
session moves no funds without the transfer signatures the other rules guard. What the device cannot check is who
issued a challenge: the HMAC is the issuer's own, and the nonce is random.

**The tests.** `spark-login-challenge.test.ts` runs the policy and, for the inputs a review got signed before this
rule, the real session: a claim message forged for a made-up transfer, an LNURL registration, a DFX login text, a
legacy `transfer:` text and bytes shaped like a transfer payload are refused and the signer is not called. The
fixture `src/__tests__/fixtures/spark-login-challenge.json` holds what SDK 0.28.3 asked its signer to sign at one
login on the hosted Spark regtest (three operators and the SSP; a fresh wallet without funds) and the two SSP
challenges the SDK pins in its source; each is accepted for the identity it was issued to at its time, and refused
for another identity or another time. Every field of both forms is changed, left out, doubled, moved, given another
length or a longer encoding; a field, a byte before and a byte after are added; every proper prefix is tried.
`spark-real-sdk.test.ts` lets the real signer sign an accepted challenge and verifies the signature with
`@noble/curves`.

### FROST rule

**The device gives a FROST share (`signFrost`) only for a hash it computed itself in the same job, each hash once,
and never in the job `session`. `signLeafRefundSpend` is refused.** Everything else is refused with `policy` (deny
by default). The code is `spark-refund-tx.ts` (the transactions and their hashes), `sparkExpectedSighashes` and
`SparkSighashRule` (`src/spark/device/spark-sighash-rule.ts`), the `signFrost` branch of `decideSignRequest`, and
`handle`, `send`, `packageRefunds` and `requestRefunds` of `SparkDeviceSession`; the tests are
`src/__tests__/spark/spark-refund-tx.test.ts`, `spark-sighash-rule.test.ts`,
`spark-dishonest-server-sighash.test.ts` and, for the leaf swap, `spark-device-session-swap.test.ts` and
`spark-dishonest-server-swap.test.ts`.

**Why a rule.** A FROST job carries 32 bytes to sign, the key to sign with and no transaction. A device that signs
the bytes because a request names them signs whatever the sync service asks for: the refund of a leaf to a key of
the server, or the HTLC of a Lightning payment for an invoice the user never saw. So the device does not take the
hash from the request. It builds the transaction behind it itself and signs only on equality of all 32 bytes.

**What the device builds.** Every FROST job of SDK 0.28.3 that moves a leaf signs the BIP341 signature hash
(key path, `SIGHASH_DEFAULT`) of a refund transaction: version 3, one input (output 0 of the leaf's node
transaction, or of its direct transaction), one output plus, for the cpfp variant, the pay-to-anchor output. The
device rebuilds each of them byte for byte as the SDK does (`create_refund_txs`, `create_lightning_htlc_refund_txs`,
`sighash_from_tx`; `crates/spark/src/utils/transactions.rs`, `utils/htlc_transactions.rs`, `core/constants.rs`,
`bitcoin/service.rs` at tag 0.28.3, commit `a2732768`), in the three variants the SDK signs:

| Variant          | Spends                             | Sequence            | Pays                                  |
| ---------------- | ---------------------------------- | ------------------- | ------------------------------------- |
| `cpfp`           | output 0 of the node transaction   | the cpfp sequence   | the whole value, and the anchor       |
| `direct`         | output 0 of the direct transaction | the direct sequence | the value less 955 sats (if above it) |
| `directFromCpfp` | output 0 of the node transaction   | the direct sequence | the value less 955 sats (if above it) |

The sequences count from the sequence of the leaf's refund as it is: a transfer goes one step of 100 blocks down
(direct: 50 blocks above), a Lightning payment 70 and 85 blocks above that step, a claim keeps the step it stands
on. `fixtures/spark-refund-vectors.json` holds transactions and hashes recorded from the SDK's own builders at tag
0.28.3 (plain and HTLC refunds, all three variants, mainnet and regtest, with and without a direct transaction,
values at the fee boundary, and 88 sequences); `spark-refund-tx.test.ts` compares every byte. The generator is an
external test module, not part of this package and not run in CI: appended to `crates/spark/src/utils/transactions.rs`
of the SDK at that tag, it is kept on the branch `test/spark-mutation-sets-and-kat-generators` of this repository; the
fixture's `provenance` names the commit and the commands.

**Where the data comes from: the sign context.** The device needs the bytes of each leaf, and the sync service
hands them over (`WalletSparkSignContext` of `@dfx.swiss/core`, read strictly with `decodeWalletSparkSignContext`:
one shape, nothing corrected, nothing ignored):

| Field            | Type                            | Source (the `TreeNode` of the leaf in the SDK)             |
| ---------------- | ------------------------------- | ---------------------------------------------------------- |
| `purpose`        | `'send'`, `'swap'` or `'claim'` | which request the context belongs to                       |
| `leaves[]`       | 1 to 48 entries, each leaf once | the leaves the request names, no other                     |
| `leafId`         | string                          | `id`: the id the signing key is derived from               |
| `nodeTx`         | lower-case hex                  | `node_tx`, raw                                             |
| `directTx`       | lower-case hex, optional        | `direct_tx`, raw; absent for a leaf without one            |
| `refundSequence` | unsigned 32-bit number          | `refund_tx.input[0].sequence`, as it is before the request |
| `verifyingKey`   | lower-case hex, 33 bytes        | `verifying_public_key`                                     |

It travels as `signContext` of a send (purpose `send`, with the package), and as `request.context` of a
`prepareTransfer` (purpose `swap`) and of a `prepareClaim` (purpose `claim`) sign request, next to `args`. A
`signFrost` request carries none, with one exception: the renewal of leaves, whose context (purpose `renew`,
`WalletSparkRenewContext`) travels on the `signFrost` request itself ([Renewal rule](#renewal-rule)). Without a
context the device can read, it does not sign: it fails closed.

The device trusts none of it. Each node and direct transaction must have exactly one input and pay the taproot
script of the leaf's verifying key (so the verifying key of a FROST job is the key of the output its hash spends).
Nothing proves that the bytes are those of a real leaf, and nothing has to: the hash commits to the outpoint, to the
value and to the script of the spent output, so a share over a hash built from false data fits no existing output.
The value the device reads from the bytes it hashed is the value that moves, or nothing moves.

The value rules read the value of the node transaction, and the direct refund spends the direct transaction. So the
direct transaction must be the twin of the node transaction, as the SDK builds both (`create_node_txs`): it spends
the same outpoint (txid and vout) as the node transaction, and its output 0 pays the node transaction's value less
the fee of a direct transaction (`maybe_apply_fee`, "The fee" under [Renewal rule](#renewal-rule)); otherwise the
request is refused with `direct-tx` (`checkSparkDirectTx`). Without this a sync service could name a made-up node
transaction worth exactly what the user confirmed next to the real direct transaction of a much larger leaf, and
the device would sign the direct refund of that leaf, past the value rule, the cap and the minimal set of a swap.
Every pair of node and direct transaction in the SDK's vectors is such a twin, and both spend one output, so only one
of them can confirm and the direct one is worth no more. The renewal applies the same check to the leaf it renews.
`spark-dishonest-server-direct-tx.test.ts` runs it against a dishonest sync service, with the real SDK's signer.

Each leaf of a `prepareTransfer` (the package of a send, a leaf swap) names two ids: `nodeId`, the leaf whose key
the signer tweaks away to the receiver, and `signingKey.derivedFrom`, the id the key it is held under is derived
from, by which the device finds the leaf's data in the context and checks its value and its refunds. Both must be the
same id (`sparkTransferLeafKeysBound`), otherwise the request is refused with `leaf-key`: a leaf whose ids differ
would give away another leaf than the one the device checked. SDK 0.28.3 sends and swaps only leaves held under the
key of their own node id (`leaves_to_send` and `with_node_id_keys`, `crates/spark`), so no honest transfer is refused.

**What the refunds pay, and when the device expects them.** The output script is never taken from a request:

| The device                                                                                     | Refunds it builds, per leaf                                                                                                                                                             | Further checks                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| signs the package of a send to a Spark address, after the user's yes                           | pay the identity key inside the confirmed address                                                                                                                                       | the leaves of the context are exactly those of the package; their values add up to exactly `amountSat + feeSat`                                                         |
| signs the package of a Lightning send, after the user's yes                                    | pay the HTLC of the payment hash the device decodes from the confirmed invoice: the pinned SSP takes it with the preimage, the wallet's own identity key gets it back after 2160 blocks | the same; an invoice without exactly one payment hash is not paid                                                                                                       |
| answers a `prepareTransfer` sign request: a leaf swap inside a send the user confirmed with it | pay the pinned SSP; only the cpfp refund may be signed with an adaptor                                                                                                                  | once per confirmation; the leaves are worth exactly the swap value the user confirmed; no leaf the confirmed total does not need; at most `SPARK_SWAP_MAX_SATS` (below) |
| answers a `prepareClaim` sign request (jobs `claim`, confirmed `send`)                         | pay the wallet's own key of the leaf, which the signer derives from the leaf id (`getPublicKeyForLeaf`)                                                                                 | the leaves of the context are exactly those of the claim; [Held leaf rule](#held-leaf-rule)                                                                             |

The hashes of these refunds are the expected set of the job (`claim`, or `send` with the id of that send). `signFrost`
answers a call only when every job of it names a leaf, a hash and a verifying key of one entry of that set, with an
adaptor only where the entry allows one, and no entry twice. One job that is not expected refuses the call. The
entries are used up before the signer is called: each hash is signed once.

- Hashes count from the moment the signer has answered the request that named the leaves (for a package: signed
  it). A request the device refused, one its signer failed and one whose answer wallet-api did not take (413) expect
  nothing.
- The hashes of sign requests end with the signer and with the announced session. The hashes of a package come from
  the user's confirmation and stay while the send is bound: until the signer is freed, the send is declined or its
  package ran out.
- A `receive` job names no leaf: nothing is signed for a leaf in it.
- Bounds: `SPARK_MAX_JOB_SIGHASHES` (4096) hashes per job and `SPARK_MAX_SIGHASH_JOBS` (64) jobs; beyond them the
  oldest is dropped and then refused.

**The leaf swap.** When the wallet has no leaves of the right values, the SDK swaps leaves with the SSP
(`swap_leaves`, `crates/spark/src/services/swap.rs`): it transfers leaves to the SSP, which transfers leaves of the
same total back. The device answers the `prepareTransfer` of a swap only in the job of a send the user confirmed
together with its swap ("A send that needs a leaf swap" above), once per yes, to the pinned SSP and the pinned
operators, and only when

- the yes named a swap: a send the user confirmed as a package gets none (`swap-unconfirmed`),
- the leaves are worth exactly the value the confirmation showed, by the node transactions whose hashes the device
  signs: one sat more or less is another swap (`swap-value`),
- no leaf is given away that the confirmed total (`amountSat + feeSat`) does not need: without its smallest leaf
  the others do not reach that total (`swap-not-minimal`), and
- the leaves are worth at most `SPARK_SWAP_MAX_SATS` (1 000 000 sats) together (`swap-cap`; a larger value is not
  even shown to the user).

Nothing lets the device, or the operators, enforce that the SSP returns the full value, so what the swap gives away
is what a dishonest sync service and a dishonest SSP can take together inside a confirmed send. The rules bound it,
and the user has seen and confirmed that value. A swap the device refused uses the confirmation not up; one its
signer was asked for does, whatever became of it. No other job moves leaves away: a `prepareTransfer` in the jobs `session`, `claim` and `receive` is refused
(`wrong-job`), so the SDK's leaf optimization outside a payment gets no signature.

**What this refuses in real flows of SDK 0.28.3.**

- **A leaf swap before the user's yes, or one the yes did not name.** A sync service that swaps while it prepares
  a send gets no signature; the swap has to follow the confirmation of the send with its value (wallet-api stores
  such a send without a package and swaps after `POST send/:id/confirm`).
- **A swap of another value than the one shown.** A sync service whose leaves changed between the prepared send and
  the swap gets no signature for the new swap; wallet-api ends such a send with `swap-changed` itself.
- **A send that needs a swap of more than 1 000 000 sats, or whose swap gives away a leaf it does not need.** The
  first is the wallet whose only fitting leaf is larger than the cap: it cannot pay until the cap changes ("The cap
  of a swap and what it costs" above).
- **A second swap in one send.** When the leaves still do not add up after the one swap of a confirmation, the send
  fails (`swap-incomplete`); a new payment asks again.
- **A timelock renewal the device cannot rebuild.** The SDK renews a leaf whose refund timelock runs low, or which
  came back from a failed Lightning payment (`timelock_manager.rs`), with `signFrost` jobs over new node
  transactions and refunds. The device signs the four kinds of SDK 0.28.3 under the
  [Renewal rule](#renewal-rule); a renewal without its context, of another kind or shape, or in a job that gets none is
  refused, and such a leaf stays unspendable (not lost) until it is renewed. A send of this device gets its renewals
  also before the user confirmed it. The list is in that section ("What stays refused").
- **The refund fee ladder** (`sign_refund_ladder`): `signLeafRefundSpend` is refused; the SDK keeps the anchored
  refund then. The ladder of a renewed direct node transaction stays off as well ([Renewal rule](#renewal-rule)).
- **An update of the SDK or of the operators that changes a refund by one byte.** The device then computes other
  hashes and refuses every share: it fails closed, and the vectors show it before a release.

### Renewal rule

Owner decision D of 2026-12-15, binding: **the device signs the renewal of a leaf only when it has itself built
every transaction of it, with the builder of the refund hashes, and each of them stays with the wallet's own key: no
other receiver, and the value unchanged but for the fee the SDK takes off a direct transaction. No confirmation of the
user is needed. Everything else stays refused.** No request gets a hash signed twice; across requests one signer signs
the same hash of a leaf at most five times as long as the device keeps its count: it counts 4096 hashes, and beyond them
it forgets the one signed longest ago, which can then be signed again ("A bounded repeat" below). The code is `buildSparkRenewal` and
`sparkRenewalSighashes` (`src/spark/device/spark-renewal.ts`), `buildSparkNodeTxs` (`spark-refund-tx.ts`),
`decodeWalletSparkRenewContext` of `@dfx.swiss/core`, and `handle` and `renewalHashes` of `SparkDeviceSession`; the
tests are `src/__tests__/spark/spark-renewal.test.ts` (every byte against the SDK), `spark-renewal-rule.test.ts` and
`spark-dishonest-server-renewal.test.ts`.

**Why a rule.** Breez SDK Spark 0.28.3 renews a leaf whose refund timelock is at or below 100 blocks, and every leaf
that came back from a failed Lightning payment (status `Returned`; `TreeNode::needs_renewal`). Until then the leaf is
unspendable. A renewal makes no `prepareTransfer` and no `prepareClaim`: it is one `signFrost` call per leaf over
new node transactions and new refunds (`crates/spark/src/services/timelock_manager.rs`, tag 0.28.3, commit
`a2732768`). A FROST job carries 32 bytes and no transaction, so the device does here what it does for a refund: it
builds the transactions itself and signs on equality only.

**The four kinds.** The SDK takes one of four arms for a leaf (`RenewalArm::for_leaf`); the device builds all four:

| Kind (`renew_leaf` job)                 | When the SDK takes it                                     | Transactions, each one FROST job, in the SDK's order                                                                                                                              |
| --------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refund` (`RenewRefundTimelock`)        | the default: the node transaction's timelock is above 100 | node and direct node on output 0 of the parent, one step of 100 blocks lower (direct: 50 above); cpfp, direct and direct-from-cpfp refund on them at 2000 and 2050                |
| `node` (`RenewNodeTimelock`)            | the node transaction's timelock is 1 to 100               | split node and direct split node on output 0 of the parent at 0 and 50; node and direct node on the split node at 2000 and 2050; the three refunds on them at 2000 and 2050       |
| `zero` (`RenewNodeZeroTimelock`)        | the node transaction's timelock is 0                      | node and direct node on output 0 of the leaf's own node transaction at 0 and 50; cpfp and direct-from-cpfp refund on the node at 2000 and 2050 (the SDK signs no direct refund)   |
| `decrement` (`DecrementRefundTimelock`) | a returned leaf whose refund timelock is above 300        | no node transaction; the refunds the leaf has, on its node and direct transaction as they are, at the step of 100 blocks at or below one step lower (direct: 50 above), flag kept |

Every node transaction spends output 0 of the transaction it builds on and pays **the script of that output**, the
taproot script of the leaf's verifying key; a cpfp transaction pays the whole value and carries the anchor, a direct
one pays the value less the fee. Every refund pays **the wallet's own key of the leaf**: the taproot script of the
public key the device's own signer derives for the leaf id (`getPublicKeyForLeaf`). No field of a request names that
key. `fixtures/spark-renewal-vectors.json` holds 35 leaves with the arm the SDK took for each and every transaction
and hash of its renewal, recorded from the SDK's own builders at tag 0.28.3 (an external test module, not part of
this package and not run in CI, kept on the branch `test/spark-mutation-sets-and-kat-generators` of this repository and
appended to `timelock_manager.rs`: `RenewalArm::for_leaf`, `decrement_refund_signing_jobs`, and the builder calls of
`renew_refund`, `renew_node` and `renew_zero_timelock` in their order; the fixture's `provenance` names the commit);
`spark-renewal.test.ts` compares every byte.

**The fee.** A direct transaction leaves 955 sats to the miner: `DEFAULT_FEE_SATS`, which is `ESTIMATED_TX_SIZE`
(191) times `DEFAULT_FEE_RATE` (5) in `crates/spark/src/utils/transactions.rs`. `maybe_apply_fee` takes it off only
when the value is above 955 sats, else the direct transaction pays the whole value. It applies to the direct node,
the direct split node, the direct refund and the direct-from-cpfp refund, once each (a direct refund on a direct
node pays 1910 sats less than the leaf is worth), and never to a cpfp transaction. `SPARK_DIRECT_FEE_SATS` pins it.
No other value leaves a renewal.

**The context.** A renewal has no request of its own that names its leaves, so the sync service hands the data over
on the `signFrost` sign request: `request.context` next to `request.args`
(`WalletSparkRenewContext` of `@dfx.swiss/core`, read strictly with `decodeWalletSparkRenewContext`). A `signFrost`
request with a context is a renewal and nothing else; one without is judged by the [FROST rule](#frost-rule).

| Field            | Type                                          | Source (the `TreeNode` of the leaf in the SDK, before the renewal)                                         |
| ---------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `purpose`        | `'renew'`                                     | fixed                                                                                                      |
| `leaves[]`       | 1 to 48 entries, each leaf once               | the leaves whose FROST jobs the request carries                                                            |
| `leafId`         | string                                        | the id the signing key is derived from (`LeafSigningKey.derived_from`): `derivation.leafId.id` of the jobs |
| `kind`           | `'refund'`, `'node'`, `'zero'`, `'decrement'` | `RenewalArm::for_leaf(leaf)`                                                                               |
| `nodeTx`         | lower-case hex                                | `node_tx`, raw                                                                                             |
| `directTx`       | lower-case hex, optional                      | `direct_tx`, raw; absent for a leaf without one                                                            |
| `refundSequence` | unsigned 32-bit number                        | `refund_tx.input[0].sequence`                                                                              |
| `verifyingKey`   | lower-case hex, 33 bytes                      | `verifying_public_key`                                                                                     |
| `parentNodeTx`   | lower-case hex; for `refund` and `node` only  | `node_tx` of the node `parent_node_id` names, raw; absent for `zero` and `decrement`                       |

**What the device checks before it signs one hash**, from the bytes alone (`SparkSighashError` otherwise; the
request is refused with `policy`):

- the context is readable: one shape, nothing corrected, nothing ignored (`context`);
- the leaf's node transaction, and its direct transaction when one is named, has exactly one input and pays the
  taproot script of the verifying key (`transaction`, `leaf-script`), and the direct transaction is the twin of the
  node transaction: the same outpoint, the node's value less the fee (`direct-tx`);
- for `refund` and `node`: the parent's node transaction has one input, its output 0 pays that same script
  (`leaf-script`), the leaf's node transaction spends exactly that output (`renew-parent`), and both are worth the
  same, so the renewed leaf keeps its value (`renew-value`);
- the timelocks are Spark sequences, the low 16 bits with or without the Spark flag (`sequence`), and the kind is
  the one the SDK takes for them (`renew-kind`). So a node transaction's timelock only moves as the SDK moves it:
  one step of 100 blocks down, never below 1 that way; to 0 on a split node; or back to 2000 on a new node above
  one at 0. A refund is reset to 2000, or, in a decrement, goes down to the next step, never below 200;
- its own signer answers a public key for the leaf (`renew-own-key`);
- every FROST job of the request is the hash of one of the transactions the device built, for the leaf id the key
  is derived from and for the leaf's verifying key, without an adaptor, no hash twice (`renew-hash`), and none the
  device counts as signed five times already (`renew-replay`; "A bounded repeat" below);
- the request comes in a sync (job `claim`) or in the job of a send this device started or took up (`renew-job`;
  a receive and the session job get none). In a send it is answered also before the user's confirmation, the one
  request besides the public keys that is: SDK 0.28.3 renews the leaves it selects for a package while it prepares
  it (`select_leaves_for_package`, `renew_leaves_timelocks`), before the user sees the package, and a renewal moves
  nothing. Refused there, the send could not be prepared at all once a leaf of it was due (a leaf passed on 18 times,
  whose refund timelock is 100, is renewed with the kind `zero` in the next send).

**Live vectors.** `spark-renewal-live-vectors.json` holds renewals the SDK made on a local Spark network (the
Full-Stack harness's operators and SSP; the SDK as wallet-api runs it, npm `@breeztech/breez-sdk-spark` 0.28.3 with a
remote signer): two wallets passed one leaf of 4,096 sats back and forth, and after 18 and after 37 transfers the
receiving wallet renewed it with the kind `zero`, once without and once with a direct transaction. Each vector holds
the leaf as the wallet held it, the wallet's own public key of the leaf, the four hashes the SDK asked its signer for
and the transactions the SDK stored afterwards; `spark-renewal.test.ts` builds them all byte for byte. The kinds
`refund`, `node` and `decrement` did not occur there and have no live vector.

**How the device ties a renewal to its own key, and what it cannot know.** The device talks to no operator, so
nothing tells it which leaves exist or that the operators hold the other half of a key; a context is the server's
word. What it knows by itself is its own key of a leaf id: `k`, which its signer derives, and its public key `K`.
The verifying key of a leaf the wallet holds is `V = K + S`, with `S` the operators' share (the SDK's test leaves are
built so: `create_test_leaf_held_under`). The device cannot check that equation: `S` would come from the server,
and for any `V` and `K` a fitting `S` exists. It ties the renewal to its key in the two ways that need no trust:

1. **It signs with `k` only, and only transactions that stay with `V` or go to `K`.** The share of a FROST job is
   made with the key of the leaf id the job names, which must be the leaf of the context; the job's verifying key
   must be the context's, and the device checks that it is the key of every output a node transaction spends and
   pays. Refunds pay `K`. So whatever the server states, a signature that comes of it moves no value to anyone but
   the holders of `V` (where it was) and the wallet's own key.
2. **A leaf that is not the wallet's yields nothing.** For a `V` that is not built on `K` the operators hold no
   share that completes a share made with `k`: no signature results. And the refunds of such a leaf as its owner's
   SDK builds them pay the owner's key, not `K`: the device does not sign them, so it cannot be used to re-sign the
   refunds of another wallet's leaf to that wallet or to anyone else.

What is not refused, and cannot be: a context that names a leaf id of the wallet with the transactions and the
verifying key of a leaf that is not the wallet's. The device then gives shares, made with its own key, for node
transactions that pay that leaf's own script and for refunds that pay the wallet itself. They complete no signature
and move nothing.

**A bounded repeat.** The SDK tries a renewal the operators did not take again on its next pass, with the same
transactions, so the same hashes are asked for again. The device signs the same hash of a renewal up to
`SPARK_RENEWAL_MAX_SIGNATURES` (5) times per signer, the number of attempts the SDK makes for a claim, and refuses
a sixth (`renew-replay`). A repeat is no shortcut: the request is built and checked anew from its context each
time, and a hash is never signed for having been signed before. Signing it again weakens nothing. The transaction
is the same one, which pays the leaf's own script or the wallet's own key; the signer draws fresh nonces for every
share (`spark-dishonest-server-renewal.test.ts` shows it with the real signer: no commitment comes twice), and a
FROST share binds its nonces to the message and to the commitments of all signers, so several shares over one
message say nothing about the key and complete nothing but signatures of that one transaction. The bound only keeps
a sync service from asking without end. A hash is counted before the signer is called, by leaf and hash, also when
the signer failed or wallet-api did not take the answer. The count belongs to one signer: it ends when the signer is
freed (`disconnect`, a new `connect`, a pause while the page is hidden or offline, a stop) and survives a failed
round. `SPARK_MAX_RENEWED_SIGHASHES` (4096) hashes are counted; beyond them the one signed longest ago is
forgotten. Within one request no hash comes twice.

**What stays refused.**

- A `signFrost` request with a context the device cannot read, of another purpose, or with one job that is no hash
  of the renewal it built: the whole request.
- A kind the SDK does not take for the timelocks of the leaf, and any kind a later SDK adds.
- A leaf whose node transaction does not spend output 0 of the parent it names, a parent or node with more than one
  input, a parent of another value than the leaf, and timelocks that are no Spark sequences.
- A renewal in the job `session`, in a receive, in a send this device does not know (also one the user declined), and
  in a send the user cancelled before the yes ([Cancel before the yes](#cancel-before-the-yes)). A send that only
  waits for the user's confirmation gets it (`renew-job` above).
- A share with an adaptor, with another derivation than the leaf's signing key, or for another verifying key.
- A hash of a leaf its signer has signed five times, as long as the device keeps that count: until the signer is opened
  anew, or until the hash is the one signed longest ago and a further one exceeds the 4096 the device counts. It can
  then be signed again ("A bounded repeat" above).
- **The fee ladder.** With the ladder on, the SDK signs further versions of the renewed direct node transaction
  with higher fees (`DirectNodeLadderRung` jobs of `renew_refund`, `direct_node_ladder_txs`), which pay less than
  955 sats under the leaf's value to the leaf's script; the device builds none of them, and `signLeafRefundSpend`
  stays refused. It stays off: the SDK itself keeps `fee_ladder_enabled` false for a remote signer
  (`finalize_spark_wallet_config`, `crates/breez-sdk/core/src/sdk_builder.rs`: asking for it with a remote signer is
  an error), so the sync service's instance asks for no rung. What it means: the transactions a watchtower can
  broadcast for a leaf while the user is offline, the direct node transaction and the direct refunds, carry the
  fixed fee of 955 sats and cannot be raised; in a mempool that asks for more they may not confirm in time. The
  user's own exit, the cpfp transactions with their anchor, is not affected.

### Held leaf rule

**The device prepares no claim (`prepareClaim`) that names a leaf it knows the wallet to hold.** Such a request is
refused with `policy` (reason `held-leaf`). The code is `SparkHeldLeafRule`
(`src/spark/device/spark-held-leaf-rule.ts`), the `prepareClaim` branch of `decideSignRequest`, and `handle` and
`send` of `SparkDeviceSession`; the tests are `src/__tests__/spark/spark-held-leaf-rule.test.ts`.

**Why a rule.** `prepareClaim` takes a leaf id and a key ciphertext from the request. The SDK's signer opens the
ciphertext and hands the pinned operators the shares of "that key minus the wallet's own key for the leaf id"
(`prepare_claim`, `crates/spark/src/signer/spark_signer_adapter.rs` of SDK 0.28.3). For a leaf that comes in, the own
key is new. For a leaf the wallet holds, it is the key the leaf is held under: a forged claim that names such a leaf,
with a key ciphertext the forger made (anyone can encrypt to the wallet's identity key), makes the device send out
shares of a value that gives the leaf key to whoever collects a threshold of them.

**What the device can know by itself.** The device stores no wallet data and talks to no operator. The list of leaves
wallet-api could give is the word of the party the rule is to bind, and a leaf carries nothing the device could check
its ownership with: the claim request names it by id only, and the same id is a leaf that comes in or a leaf that is
held. What the device does know is what passed through its own signer since `connect`:

| The signer answered                                                                                                                                                                           | The device knows                                                                          | A claim that names the leaf                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a `prepareClaim` (by `nodeId` of each leaf)                                                                                                                                                   | the wallet holds the leaf since then                                                      | is answered only when it is that claim again: the same transfer id, key ciphertext and sender signature for the leaf (the SDK repeats a claim that did not go through); refused otherwise |
| a `prepareTransfer` of a confirmed send that went out: its package, once wallet-api took the signature (or the answer was lost), or a leaf swap (by `nodeId` and by `signingKey.derivedFrom`) | the device gave the leaf away: the wallet holds it no longer, and the leaf leaves the set | is answered like the claim of any leaf that comes in                                                                                                                                      |

The set holds only the leaves the wallet holds: a leaf leaves it when the device signed it away, and only the leaves of
that transfer leave it. A package that wallet-api did not take (it ran out, its answer was too large, or the account
asks for the passkey first) went nowhere, and its leaves stay held. A request that names one leaf twice with different
bytes is refused as well. A leaf counts from the moment the signer answered, so a request the device refused or its
signer failed teaches nothing.

**A leaf that comes back.** A leaf the device signed away can come back to the wallet in the same session: a leaf swap
an operator outage interrupted, which the service provider hands back, or a payment back from another wallet. It comes
with a new transfer, and its claim is prepared at once (owner decision of 2026-12-16); until then the sats of such a
leaf stayed unclaimed until the wallet was opened again.

**Its limits.** The memory lasts for one `connect` (a pause and a failed round keep it; `SPARK_MAX_HELD_LEAVES`, 8192,
leaves, the one known longest is dropped first). A leaf the wallet held before this `connect` is not known, and for it
the rule does not bind: there is no check of it that does not trust the server. Nor does it bind for a leaf whose
transfer the device signed and the operators did not take: the device cannot tell that from a transfer that went
through. What the forged claim yields then goes to the pinned operators only, encrypted to their keys
(`checkSparkClaimRequest`), so it needs the operator threshold to be used.

### What the device signs

**The identity key** signs exactly five things, and nothing else:

| #   | What                                                                    | Where                                                                                            | Rule                                                                                                       |
| --- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| a   | the claim message the device built itself                               | sign request `signMessage`, jobs `claim` and `send`                                              | [Claim signature rule](#claim-signature-rule)                                                              |
| b   | a validated login challenge of an operator or the SSP, of this identity | sign request `signAuthenticationChallenge`, job `session`                                        | [Login challenge rule](#login-challenge-rule)                                                              |
| c   | the device's own identity proof                                         | the device's foreground flow (`signSparkIdentityProof`), never a sign request                    | "Identity proof" above                                                                                     |
| d   | the signatures inside the transfer packages it built                    | inside `prepareTransfer`: the SDK's signer signs the package it builds (`transferUserSignature`) | only inside a confirmed send: its package, or the leaf swap with the pinned SSP the user confirmed with it |
| e   | the register message of the wallet's own Lightning address              | sign request `signMessage`, job `address`                                                        | "Lightning address" above                                                                                  |

In (d) the signed bytes are built by the SDK's signer itself (`prepare_transfer`,
`crates/spark/src/signer/spark_signer_adapter.rs` of SDK 0.28.3): per leaf the leaf id, the transfer id and the
ciphertext of the new key it just encrypted for the receiver, and once the tagged payload of the key packages it
just encrypted for the operators. No request carries them.
Every other call that could sign with the identity key is refused: the static-deposit and watchtower calls with a
`userStatement`, the token calls, `signSparkInvoice`, a FROST job with the derivation `identity`, and every call of
the Breez signer, whose root is the identity key.

`signSparkInvoice` is refused in every job, also for a receive the user started. It is a BIP340 signature of the
identity key over 32 bytes the request brings (`invoiceHash`), the operation of `prepareTokenTransaction`: the
device cannot tell the hash of a Spark invoice from the hash of a token transaction or of a token allowance, and
operators take such a signature as the owner's authorization of those. No flow of the wallet needs it. A
Spark-address receive (`receive({ method: 'sparkAddress' })`) answers the plain address, which SDK 0.28.3 derives
from the identity public key without a signer call (`receive_payment`, `ReceivePaymentMethod::SparkAddress`,
`crates/breez-sdk/core/src/sdk/payments/receive.rs`); the SDK asks for the signature only when it creates a Spark
invoice (`ReceivePaymentMethod::SparkInvoice`, `create_spark_invoice`), which wallet-api does not offer.

**Every signer method the device answers, and what it checks.** A method not listed is refused: the static-deposit
methods, watchtower recovery, `prepareTokenTransaction`, `signSparkInvoice`, `signLeafRefundSpend` and the whole Breez
signer with `policy`, an unknown method with `unknown-method`. Every request must name a known job, and a `receive`
or `send` job must be one this device started (`policy` otherwise). In the job of a send the user has not confirmed
yet, only the two public-key methods and the renewal of a leaf (`signFrost` with a renewal context) are answered;
`send` in the table below means a send the user confirmed, except for a renewal.

| Method                        | Jobs                             | What the device checks before the signer is called                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | What it cannot check                                                         |
| ----------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `getIdentityPublicKey`        | all                              | no argument                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | public data                                                                  |
| `getPublicKeyForLeaf`         | all                              | one leaf id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | public data                                                                  |
| `signAuthenticationChallenge` | `session`                        | the bytes are a login challenge in its one encoding, issued to this session's identity key, with a timestamp within 300 s of the device clock; no identity-proof title                                                                                                                                                                                                                                                                                                                                               | who issued the challenge                                                     |
| `signMessage`                 | `claim`, `send`, `address`       | the bytes equal the open claim the device built itself, in the job it was prepared in, once; in `address` the register message of the own Lightning address                                                                                                                                                                                                                                                                                                                                                          | whether the transfer exists                                                  |
| `prepareClaim`                | `claim`, `send`                  | the shape of the request; exactly the pinned operators and threshold; no leaf the device knows the wallet to hold ([Held leaf rule](#held-leaf-rule)); a sign context for exactly its leaves, from which the device builds refunds to the wallet's own keys                                                                                                                                                                                                                                                          | the transfer id, leaves held before this `connect`, that the leaves exist    |
| `prepareTransfer`             | `send`                           | the receiver is the pinned SSP of the session's network; exactly the pinned operators and threshold; a confirmation of the user that named a swap, and one swap per confirmation; a sign context for exactly its leaves; leaves worth exactly the confirmed swap value, a minimal set of at most `SPARK_SWAP_MAX_SATS` ([FROST rule](#frost-rule))                                                                                                                                                                   | that the SSP returns the value                                               |
| `prepareLightningReceive`     | `receive` (BOLT11, started here) | exactly the pinned operators and threshold; at most `SPARK_MAX_RECEIVE_PREPARATIONS` (3) calls of the signer per receive                                                                                                                                                                                                                                                                                                                                                                                             | nothing is signed; a preimage is split                                       |
| `signFrost`                   | `claim`, `receive`, `send`       | every job: `adaptorV2` false; derivation `signingLeaf`; leaf, hash and verifying key are a hash the device computed itself in this job and has not signed yet; an adaptor only on the cpfp refund of a leaf swap ([FROST rule](#frost-rule)). With a context (`claim`, `send`): every job is the hash of a renewal transaction the device built from it, which pays the leaf's own script or the wallet's own key of the leaf; no adaptor; no hash it still counts as signed 5 times ([Renewal rule](#renewal-rule)) | the operators' commitments; that the leaf exists (a false one moves nothing) |

For `signFrost` the job `receive` is listed because the job is not refused as such; no request of a receive names a
leaf, so nothing is signed there. The transfer of a send the user confirmed is not a sign request: the device signs
`package.prepareTransfer` itself after `checkSparkSend`, the check of its sign context and the confirmation
("Sending" above).

**What remains, and who would have to work together.** With these rules a dishonest sync service alone gets nothing
it can move funds with: every share signs a transaction the device built for the confirmed receiver, for the
confirmed invoice or for the wallet itself, and every key share goes to the pinned operators. What the device cannot
check:

- **The operator threshold.** A user share alone signs nothing; a FROST signature needs the operators' shares, and
  the operators hold their half of every leaf key. The sync service together with the pinned threshold of operators
  (and a receiver) can move any leaf. This is the trust of Spark itself and holds for an honest client as well. That
  the operators validate each refund against the request (the receiver's key, the payment hash) and release a
  Lightning transfer only for the preimage was read in their source, not tested against a live operator.
- **The SSP, for the value of a swap.** Inside a send the user confirmed with its leaf swap, the sync service and
  the SSP together can keep what the swap gives away: exactly the value the user was shown and confirmed, at most
  `SPARK_SWAP_MAX_SATS`, and no leaf the payment does not need. The operators do not compare the two values of a
  swap.
- **The server holds an operator session.** The device signs the login challenges of the operators and the SSP for
  the sync service ([Login challenge rule](#login-challenge-rule)). With that session the server reads the wallet's
  leaves and transfers (privacy) and can cancel or withhold transfers; it moves no funds without the signatures
  above.
- **Fake receipts and refusal of service.** Balances, the history and the state of a send are the server's word. A
  forged claim costs nothing (its refunds pay the wallet itself) but can show a receipt that did not happen, and the
  server can refuse to prepare, submit or claim anything.
- **An update of the SDK.** The rebuild is byte-exact. When an SDK or operator update changes a refund transaction,
  the device computes other hashes and refuses every share until its builders follow: it fails closed.

### Scan to pay

A scanned LNURL-pay, Lightning address or OpenCryptoPay link (a DFX payment link) is resolved by the sync service of
wallet-api at a listed host (`WalletApi.lnurlCreateLookup`, `lnurlLookup`, `lnurlRenewLookup`; wallet-api
`docs/spark-scan-to-pay.md`). The app pays a lookup resolved to an invoice with `send({ lookupId, scanned }, confirm)`;
the request names no destination and no amount, the invoice fixes both. Before anything is created the device reads
the lookup and checks its offer itself (`checkSparkLnurlOffer`, `spark-lnurl-check.ts`), and refuses with
`SparkLnurlMismatchError` unless:

- the invoice is a BOLT11 invoice of the session's network (`lnurl-network`, `lnurl-invoice`), decoded on the device;
- its amount is whole sats and the amount of the offer (`lnurl-amount`): the sats the user confirms are the invoice's;
- its description hash is the SHA-256 of the offer's metadata (`lnurl-description`); the confirmation shows the
  `text/plain` entry of that metadata as `lnurl.description` of the prepared send, so the merchant and amount text the
  user reads is the one the invoice commits to;
- it carries exactly one payment hash, the one the offer names (`lnurl-payment-hash`);
- neither the invoice nor the offer's quote has run out (`lnurl-expired`); `lnurl.expiresAt` is the earlier of the
  two.

**What the confirmation shows.** Only fields the device verified, never wallet-api's word: the
invoice's sats (the headline), the bound description, and `host`, the host of the scanned text (`scanned`), never the
offer's `host`. `merchant` (the payee, `displayName` only) and `fiat` are read from the bound description, and only
where it is the DFX API's text of a payment link, `<payee> - <CCY> <amount>` (`DFX_PAYMENT_TEXT`, for example
`Coffeeshop - CHF 4.5`), of a scanned link the device reads as the DFX API's of its `env` (`sparkLnurlDirectHost`);
otherwise both are `null`, whatever the offer's `merchant` and `fiat` say. The offer's `recipientName` is never shown.

The quote id of the direct check (D1) is wallet-api's (`offer.quote.id`), and so is the amount, the invoice's sats
the user confirmed. Neither needs the device's trust: the DFX API answers the callback of the scanned link with the
invoice of that quote for that amount, and the device signs only when that invoice is exactly the one it is about to
pay (`lnurl-direct`). A quote id or amount wallet-api made up gets no invoice or another one from the DFX API, and
nothing is signed; the DFX API binds the payment of the link to its own quote, whose amount and currency are the text
the invoice's description hash binds. The sats stay the headline of the confirmation.

The send is bound to this invoice: wallet-api must prepare the send of this lookup with exactly this invoice as its
destination and in its stored offer (`lnurl-send`), the package must pay it (`target`, as every send) and its refunds
are the HTLC of its payment hash, so the package can pay nothing else. Before the user is asked and again before the
signature the device checks the send and the expiry once more: a quote that ran out while the user decided signs
nothing, and the prepared send is refused.

**The direct check (owner decision D1 of 17.12.).** All of the above is checked against data that came through the
sync service. A dishonest sync service can make an invoice of its own with the genuine amount and the description hash
of the genuine metadata and put its payment hash into the offer: every check above passes. Only the direct check
closes this: from the user's confirming click on and before the signature the device asks the DFX API itself for the
invoice of the scanned link (`GET <origin>/v1/lnurlp/cb/<id>?amount=<msat>&quote=<quote id>`, origin and id read from `scanned`, never
from a server answer) and signs only exactly the invoice it gets (`lnurl-direct`). The host must be the DFX API of the
session's `env` on this package's own list (`SPARK_LNURL_DIRECT_HOSTS`: `prd` `api.dfx.swiss`, `stg`
`stg.api.dfx.swiss`, `dev` `dev.api.dfx.swiss`; https, default port; `loc` has none and takes the local hosts
`SPARK_LNURL_LOCAL_HOSTS` over http or https, in `loc` only). The request is the app's: `lnurlDirectCheck: { get }`
of `SparkDeviceSession`, the app's `fetch`; this package makes no network call itself. It is the second exception to
rule 8 of wallet-api's REVIEW.md. The compact `plp` form names no id and is refused by the direct check.

**When it runs.** `approval.approve()` opens the passkey prompt first and then, in the same click, starts the request,
so both run at the same time and the request delays no prompt. When no prompt opens because its challenge has run out,
the request still starts, and the send ends unsigned with `passkey-challenge-expired`. An app that answers yes without `approve()` while no
passkey is asked gets the request right after its yes. Nothing is asked while the payment is only shown, or when the
user declines it. The device takes the answer, and then checks the expiry of the invoice and the quote again, directly
before it confirms a leaf swap and before it signs the package; no answer, a failure or another invoice ends the send
there, unsigned. One request counts once, for the lookup, scanned text and invoice of this send: a renewed package gets
a new one, and so does the package that follows a leaf swap (asked right before its signature). When the passkey is
declined, an answer that still arrives is dropped.

The direct check is required for every send of a lookup: without `get` the send ends with `spark-lnurl-unreachable`
(`SparkLnurlUnreachableError`) before anything is created; with `get`, a request that gives no answer (offline, a
server whose CORS blocks the request, a 4xx) ends the same way after the yes, unsigned. Lookups are links of the DFX
API only: a lookup that is no OpenCryptoPay link is checked at the DFX API's pay request and callback of the scanned
link, and a lookup whose scanned text names another server is refused (`lnurl-direct`) without asking that server.

**A Lightning address or an LNURL-pay of any other server (owner decision D2 of 17.12.).** The device fetches the
invoice itself, and that fetch is the invoice that is paid; wallet-api neither resolves nor fetches anything for it
(its destination answer only classifies the scanned text). The order:

1. `fetchSparkLnurlPayRequest(scanned, { get }, env)` reads the pay request URL from `scanned` itself
   (`sparkLnurlPayRequestUrl`: a Lightning address as `https://<domain>/.well-known/lnurlp/<user>` (LUD-16), an LNURL,
   an `lnurlp://` URI as https, a link or BIP-21 URI with one of them in `lightning`), asks only a server of
   `sparkLnurlServerHost` (https, the default port, no user info, a public name: no IP literal, not `localhost`, no
   local suffix), and requires a pay request (`tag` `payRequest`) whose callback passes the same `sparkLnurlServerHost`
   rule, on the pay request's origin or on another host (LUD-06 allows any callback URL, and Wallet of Satoshi answers
   on `walletofsatoshi.com` with a callback on `livingroomofsatoshi.com`; owner decision of 21.12.; a local host of
   `loc` only on the pay request's own origin), metadata with exactly one `text/plain` entry, and a range of at least
   one whole sat. The app shows its description, host, address and `minSats`..`maxSats`.
2. The user enters the amount; `fetchSparkLnurlInvoice(payRequest, amountSats, { get }, { env, network })` asks the
   callback with only that amount (no comment, no payer data) and checks the invoice at once
   (`checkSparkLnurlInvoice`): a BOLT11 invoice of the session's network, for exactly the amount, with a description
   hash equal to the SHA-256 of the metadata, one payment hash, and an expiry that has not passed.
3. `send({ lnurlInvoice }, confirm)` with exactly that answer (`SparkWalletLnurlInvoice` of `@dfx.swiss/core`), and
   nothing else of the payment (no lookup, destination or amount). The session checks the invoice again before
   anything is created, so an invoice, amount or metadata changed on the way is refused; it hands exactly that BOLT11
   to wallet-api as the destination; the prepared send must have it as its destination and be no send of a lookup
   (`lnurl-send`), and the package must pay it (`target`). Both are checked before the user is asked and again before
   the signature, with the invoice's expiry. The confirmation shows `lnurl` with an empty `lookupId`, `kind`
   `lightningAddress` or `lnurlPay`, the `address`, the metadata's description and the host. No further request is
   made: the invoice already is the device's own.

OpenCryptoPay stays a lookup with the direct check above: the DFX API answers the same open invoice for a quote, so
the device's request after the yes compares with the invoice the sync service read, and the quote, fiat amount and
merchant of the offer come with it. The reversed order would be no simpler there (the quote handling of the sync
service would move to the device) and no safer.

**The hosts are the package's own.** The hosts the device asks are this package's own list per `env`
(`SPARK_LNURL_DIRECT_HOSTS`, `SPARK_LNURL_LOCAL_HOSTS`) and the public-name rule of `sparkLnurlServerHost`, never a
list of the app: `SparkLnurlDirectCheck` has `get` only; pass `lnurlDirectCheck: { get }` and the session's `env`.

**Accepted limit of the host rule.** `sparkLnurlServerHost` judges the name only. A public name that resolves to a
private or loopback address (for example a wildcard DNS name of an IP address) passes it: the browser then sends the
device's `GET` to that address. The browser can resolve names, the page cannot, so the device has no cheap way to
check the address; the request is a plain CORS `GET` without cookies, login or payer data, its answer is used only
for the payment the user confirms, and a reply that is no pay request or no matching invoice pays nothing. It is an
accepted limit; wallet-api itself sends no request there.

**Scanning contacts the third-party server before the confirmation.** For a Lightning address or
an LNURL-pay of another server (D2) the device asks the scanned server for its pay request as soon as the code is
scanned, before the user confirms anything, and its callback for the invoice once the amount is entered, as other
LNURL wallets do. The callback may be on the scanned host or on another host the pay request names (a public
https name on the default port; a local host of `loc` only on the pay request's own origin). The scanned server therefore learns that someone scanned its code, and when: the IP
address of the device, the time, and the browser's usual request headers (no cookies, no login, no payer data); the
callback host learns the same and the amount. The user does not choose either server beyond scanning the code. The name-based host filter (`sparkLnurlServerHost`, above) is the only
filter before that request: it refuses IP literals, `localhost`, local suffixes and other ports, but not a public name
that resolves to a private address, and it does not judge whether the server is honest; only the checks of the invoice
do (amount, description hash, network, expiry).

### Scanned destination

wallet-api's destination answer (`POST /wallet/destination`) says what a scanned, pasted or typed text is. The device
does not take that answer's word for it: it reads the scanned text itself and pays only what it read
(`spark-scanned-destination.ts`).

- `readSparkScannedDestination(text, { env, bitcoinNetwork })` reads, without any server, a BOLT11 invoice or a Spark
  address (of either Spark network), an LNURL-pay or a Lightning address by the rules of wallet-api's LNURL reader
  (`readSparkLnurlTarget`; `resolver` `service` for the DFX API host of `env`, `device` for a public third-party
  server), a Bitcoin address, or a BIP-21 URI with its address, `amount` and readable `lightning` value. Everything
  else is `SparkDestinationMismatchError` `unreadable`.
- `bindSparkScannedDestination(text, answer, options)` requires the answer to name exactly what the device read: the
  same kind, invoice, Spark address, pay request and Lightning address, the same Bitcoin address (by its output
  script), the amount of the invoice or the URI and no other, and for an LNURL the `resolver` of the device's host
  rules; of a BIP-21 URI the address or the readable `lightning` value. It answers what is paid (`paid`,
  `uriAmountSats`), and the app shows that receiver in full and chooses the path by it: an LNURL-pay or a Lightning
  address only through a lookup of the DFX API with the direct check (D1) or the device's own fetch (D2), never as a
  plain destination.
  `openCryptoPay` of the answer is taken only for a link the device reads as an OpenCryptoPay link itself: on the DFX
  API host of `env`, `/v1/lnurlp/pl_…`, `/v1/lnurlp/plp_…`, `/v1/plp` or `/v1/paymentLink/payment`. Any other text
  marked with it is a mismatch (`kind`).
- Inside the signer: `send({ destination, scanned })` (`sendDestination` of `useSparkWallet` passes the scanned text)
  runs `checkSparkScannedSend` before anything is created: the destination must be the invoice or Spark address the
  device reads in `scanned` (or the `lightning` value of a scanned BIP-21 URI), never a text it reads as an LNURL or a
  Lightning address, and the amount of a BIP-21 URI is the amount sent. An amount of wallet-api's answer
  (`amountFromCode` of the request) goes only when the scanned text names that amount itself. A mismatch is
  `spark-destination-mismatch`; nothing is created, asked or signed.
- Every send is bound to an input this device holds: `scanned` (scanned, pasted or typed text), a lookup with its
  `scanned` text, or an invoice the device fetched itself (`lnurlInvoice`). Anything else is `spark-send-unbound`
  (`SparkSendUnboundError`) before anything is created.
- Resume: with `sendRecords` (a `KeyValueStore` of the device, for example `createDefaultKeyValueStore()`) the session
  stores the bound request of every send under its `clientRequestId`, in a namespace of the wallet's Spark identity,
  before the send is created. A send taken up again (a request without a device-held input, as `sparkSendRequestOfSend`
  builds it from wallet-api's row) runs as that record, never with the row's destination or amount; the lookup and
  the fetched invoice are checked again as at the start. `sends()` lists an unsigned send without a record (another
  device, a reload in a fresh profile, a send wallet-api made up) without its request id, so `sparkSendResume` answers
  `declineOnly`: it can be declined, or paid by scanning the code again.
- One payment, one signed package: before the device signs a package of a send, it marks the
  send's record signed (`signedAt`, `sendId`) and waits until the store holds it; a store that fails ends the send
  unsigned. The session also keeps the mark in memory for the page load, so it holds without `sendRecords` too. A send
  marked signed is never taken up again: `send` with its `clientRequestId` ends with `spark-send-signed`
  (`SparkSendSignedError`) before anything is created or asked, also when the request carries the scanned text again
  ("Try again" in the same page load) and whatever wallet-api lists (`unknown`, `publishing`, or the same payment as
  `prepared` with a new send id). `sends()` lists such a row without its request id and with `deviceSigned: true`:
  decline-only, and the app warns that the earlier payment may still complete. A new payment needs a new scan (a new
  request id); the app says that the earlier one may still complete. What is signed is only followed
  (`followSend`, `readSend`). The mark holds by request id and by send id: a send taken over from another request id
  (`SparkInvoiceSendOpen`) is refused as well, before it is renewed, confirmed or signed.
- One send, one send id: a send is worked on under exactly the id wallet-api created (or the device took up) for it.
  The answer of a create must name the request id and the payment that were posted (destination, amount, lookup).
  Otherwise the call ends with `spark-send-mismatch` (`mismatch` `send`): that send is neither bound nor refused, and no
  record is removed. A send answered as signed under the posted request id is only followed. Before the signature, an
  answer of a renewal, a read or a confirmation that names another send ends the call with `spark-send-mismatch`
  (`mismatch` `send`), the send unsigned and refused when it is prepared, so no other send is ever confirmed or signed
  on the user's yes. A send taken up whose first renewal names another send is left as it is, not refused. While a
  signed send is followed (`send`, `followSend`), such an answer is ignored and the send is read again until the
  deadline (`pending` then), so the call never ends with an error that says nothing was signed after the signature. The
  yes is used up by the package it signed: it still covers the FROST shares of that package's refunds, but no second
  package, no leaf swap and no new yes of the same send.
- Retention: a record goes when its send is final (`send`, `readSend`, `followSend`, `sends`), when
  it is declined, an unsigned record a day after wallet-api stopped listing it (`SPARK_SEND_RECORD_KEEP_MS`), and every
  record at the latest a week after its last activity (stored or signed; `SPARK_SEND_RECORD_MAX_MS`), whatever
  wallet-api lists. A `send` that ends after its session stopped, or that took up a send of another payment
  (`SparkInvoiceSendOpen`), removes no record: `sends()` does, by the same rules. After that week a signed send that
  wallet-api still lists unsigned is decline-only without the `deviceSigned` warning (its invoice has long run out).
  `forgetSparkSendRecords(store)` removes the records of every wallet on the device (an index `spark-send-records` names
  the wallets); the app calls it at the sign-out and when the user switches to another passkey on the device, not at the
  idle lock, after which the same wallet resumes.

### Spark network

The Spark network is not compiled into the app: the device follows wallet-api, whose sync service runs the SDK.
`GET /v1/wallet/config` names it in `sparkNetwork` (`'mainnet'` or `'regtest'`, type `WalletSparkNetwork` of
`@dfx.swiss/core`), also while the spark family is off; a wallet-api that does not send the field yet is on mainnet.

- **One table:** `SPARK_NETWORKS[network]` is `{ sdkNetwork, sspIdentityPublicKey, addressHrp, bolt11Hrp }` and the
  only place that pins what differs: the SDK network of the signers, the SSP identity (read from
  `defaultConfig(network)` of SDK 0.28.3; `spark-real-sdk.test.ts` compares both keys with the installed SDK), the
  address prefix (`spark1…`, on regtest `sparkrt1…`, 70 characters) and the invoice prefix (`lnbc…`, `lnbcrt…`).
- **From the config to the session:** `sparkNetworkOf(config, { env, regtestEnvs? })` reads and checks the field
  (`WalletApiAuth.sparkNetwork()` does the same with the config it already loaded); pass the result as `network` of
  `SparkDeviceSession`, together with `env` and `regtestEnvs`. Without `network` a session is on mainnet, as before.
- **Regtest never in production:** `regtest` is allowed exactly where Bitcoin regtest is (`isRegtestAllowed`: LOC
  by default, a DEV or STG build only where it names itself in `regtestEnvs`, never PRD, and not without an `env`).
  So an app whose DEV or STG wallet-api names regtest passes `regtestEnvs` with that environment. `sparkNetworkOf`,
  `checkSparkNetwork`, the constructor of `SparkDeviceSession` and `SparkDeviceSigner.open` throw
  `network-not-allowed` otherwise, and `invalid-network` for any value that is not one of the two names (also `null`
  or another spelling); nothing is loaded, derived or sent then. So a production build never signs on a test network,
  whatever a server answers.
- **One network per session:** a session reads only destinations of its network (`parseSparkDestination(text,
network)`), checks a prepared package against it (`checkSparkSend(..., { network })`: mismatch `network` for a
  confirmed destination of the other network, `receiver` for a Lightning transfer to the SSP of the other network)
  and signs a leaf swap only to the SSP of its network (`decideSignRequest` with `network` in its context).
- **The SSP is pinned per network:** the session signs Lightning transfers and leaf swaps only to the SSP of
  `SPARK_NETWORKS[network]`; no server can name another one.
- **Address:** the identity key is the same on every network; only the prefix of its address differs.
  `encodeSparkAddress(publicKey, network)` and `decodeSparkAddress(address, network)` take the network (default
  mainnet; an address of the other network is refused). `WalletApiAuth` registers the Spark address of the config's
  network and compares a stored or cached Spark address on the network its prefix names, as it does for Bitcoin; an
  address of a network this environment may not use counts as another seed. The regtest address of every vector of
  the known-answer fixture is in `fixtures/spark-regtest-addresses.json`, not in the frozen fixture
  `derivation-v1.json`; it was made with the Spark SDK and the Breez SDK on regtest by an external generator
  (`scripts/kat/generate.mjs` on the branch `test/spark-mutation-sets-and-kat-generators`, not run in CI).
- **The key ring carries the network (owner decision of 2026-12-11):** like `bitcoinNetwork`, a `KeyRing` has a
  `sparkNetwork` (option `sparkNetwork` of `KeyRing.fromMnemonic` and `fromImportedSeed`, default mainnet; `regtest`
  is gated by `env` and `regtestEnvs` exactly as Bitcoin regtest, `network-not-allowed` or `invalid-network` otherwise).
  `keys.sparkIdentity().address`, `seedPublicData(keys).spark.address` and so everything an app shows are of that
  network; the identity key and every mainnet known-answer value are unchanged. `keys.forSparkNetwork(network, gate)`
  gives a ring of the same seed on another Spark network, `forBitcoinNetwork` keeps the Spark network. The rings
  `WalletApiAuth` answers (`login`, `register`, `unlock`) are on the Spark network of wallet-api's config. The DFX
  login with a Spark address stays on mainnet: `LoginAutoSigner` and the deprecated `PasskeyAuth` use the mainnet
  address of the identity, whatever network the ring is on.
- **A refused network fails the sign-in (owner decision of 2026-12-11, fail closed):** when wallet-api's config names
  a Spark network this device refuses (an unknown value, or `regtest` where the environment does not allow it),
  `login()` and `register()` reject with `invalid-network` or `network-not-allowed` instead of going on without
  Spark, also while the spark family is off. `register()` fails before the passkey is created; `login()` fails after
  the passkey prompt (the prompt must start inside the user's click) and before anything is derived from the PRF
  output, read, registered or cached. `unlock()` reads the same config (loaded once per page load) and fails the same
  way; `exportRecovery()` calls nothing and is not affected.

## Watch-only descriptor

`bitcoinAccountDescriptor(keys)` returns the public output descriptors of the BIP-84 Bitcoin account of a `KeyRing`,
so another wallet can show the balance without being able to spend: the BIP-389 multipath descriptor
`wpkh([fingerprint/84h/0h/0h]xpub…/<0;1>/*)#checksum` and the two single-chain descriptors (`…/0/*`, `…/1/*`) for
wallets that do not read `<0;1>`. Test networks give `tpub` and `84h/1h`. Every descriptor carries its BIP-380 checksum
(`descriptorChecksum`). `bitcoinSegwitAccountKey(keys)` returns the same account key in its SLIP-132 form (`zpub…`,
`vpub…` on test networks): Electrum and BlueWallet read a plain `xpub` as a legacy account and would show other
addresses. Both functions are pure: they read only the public account data and open no connection.

```typescript
import { bitcoinAccountDescriptor, bitcoinSegwitAccountKey } from '@dfx.swiss/wallet';

const { multipath, receive, change } = bitcoinAccountDescriptor(keys);
const zpub = bitcoinSegwitAccountKey(keys);
```

## Environments

The app build selects the environment (`'prd'`, `'dev'`, `'stg'` or `'loc'`). The WebAuthn RP ID, the DFX login message prefix
and the networks follow from it and are compiled-in constants:

| Environment | RP ID               | Login message prefix | Bitcoin  | EVM chains | Spark   |
| ----------- | ------------------- | -------------------- | -------- | ---------- | ------- |
| `prd`       | `app.dfx.swiss`     | none                 | mainnet  | mainnets   | mainnet |
| `dev`       | `dev-app.dfx.swiss` | `[dev]_`             | testnet4 | testnets   | mainnet |
| `stg`       | `stg-app.dfx.swiss` | `[stg]_`             | testnet4 | testnets   | mainnet |
| `loc`       | `localhost`         | `[loc]_`             | testnet4 | testnets   | mainnet |

The Spark column is the network of a wallet-api that names none. Outside PRD wallet-api may name regtest in its
config, and the device follows it where the build admits regtest (LOC by default, DEV or STG through `regtestEnvs`;
section [Spark network](#spark-network)); PRD is always mainnet.

DEV and STG are not subdomains of the PRD RP ID `app.dfx.swiss`: a page may run a ceremony for any registrable
parent of its own host, so code served below `app.dfx.swiss` could request the PRF output of a PRD passkey.

The Bitcoin column is the receive and change network of the DFX API passkey path (`PasskeyAuth`). Linking a Bitcoin
address, and the Bitcoin login address, stay on mainnet BIP-84 receive index 0 in every environment. The API verifies
only a mainnet address, so a testnet receive address cannot be linked. The wallet-api wallet does not use this column;
its network follows the next section. Nor does it use the EVM column: outside PRD its EVM payments run on simulated
chains (section [EVM transactions](#evm-transactions)).

```typescript
import { RP_IDS, SIGN_MESSAGE_PREFIX, WALLET_NETWORKS } from '@dfx.swiss/wallet';

RP_IDS.prd; // 'app.dfx.swiss'
SIGN_MESSAGE_PREFIX.dev; // '[dev]_'
WALLET_NETWORKS.dev.bitcoin; // 'testnet4'
```

## Network of the wallet-api wallet: Mainnet and Mutinynet

DEV, STG and PRD use the same networks. The wallet's network follows the account's network mode
(`WalletSettings.networkMode` of `@dfx.swiss/core`, `testnet` only with `expertMode`):

| Environment | `mainnet` mode | `testnet` mode |
| ----------- | -------------- | -------------- |
| `prd`       | mainnet        | mutinynet      |
| `stg`       | mainnet        | mutinynet      |
| `dev`       | mainnet        | mutinynet      |
| `loc`       | regtest¹       | mutinynet      |

¹ testnet4 when the app passes a `regtestEnvs` list without `loc`.

A hosted environment never gets regtest or testnet4 here, whatever `regtestEnvs` says. Mutinynet is the public custom
signet of [mutinynet.com](https://mutinynet.com); `MUTINYNET` holds its identity (signet challenge, block time of 30 s,
checkpoint height 2 000 000), its wallet-api blockchain is `BitcoinMutinynet`. It uses the testnet HRP `tb`, BIP-84 coin
type `1'` (`m/84'/1'/0'`, the path testnet4 and regtest use as well) and tpub. A seed therefore has the same `tb1q…`
addresses on Mutinynet and testnet4, and the v1 derivations of mainnet, testnet4 and regtest stay as they are. Signet
signs with the standard segwit v0 signature hash, so `signBitcoinPsbt`, `BitcoinSend` and the hardware signers sign a
Mutinynet payment as on every other network (Trezor coin `test`, BitBox02 `tbtc`, Ledger app "Bitcoin Test").

```typescript
import { walletApiBitcoinNetworkForMode } from '@dfx.swiss/wallet';

const settings = await api.walletSettings(token); // { currency, expertMode, networkMode }
const network = walletApiBitcoinNetworkForMode(env, settings.networkMode); // 'mainnet' or 'mutinynet'
// The ring of the session is the mainnet ring; the testnet mode takes a sibling of the same seed.
const ring = network === keys.bitcoinNetwork ? keys : keys.withBitcoinNetwork(network);
const send = new BitcoinSend({ api, keys: ring, token }); // wallet-api blockchain BitcoinMutinynet
```

`keys.withBitcoinNetwork(network, gate?)` derives a sibling ring of the same seed for another Bitcoin network, without
the seed being entered again. Its EVM and Spark keys (and so Lightning on Spark) are the ring's own. The sibling is
bound to the ring it was made from: wiping that ring wipes every sibling made from it (and theirs), so no copy of the
key material outlives the ring the user locked; wiping a sibling wipes only the sibling. It passes the same network
gate as a new ring (regtest only where `isRegtestAllowed` admits it). `keys.forBitcoinNetwork` still makes an
independent ring that the caller wipes itself. Both work alike for the ring of a PRF, a password and an e-mail session
and for an imported seed; neither needs a key of the session.

A `tb1` address names testnet4 or Mutinynet; the prefix alone cannot tell. `bitcoinNetworkOf(address)` answers
`testnet4` for it; `bitcoinNetworkOf(address, expected)` answers `expected` (e.g. `'mutinynet'`, the ring's
network) whenever the prefix allows it, and `bitcoinNetworksOf(address)` lists every candidate. The package has no
explorer links; an app builds them from `MUTINYNET.url` (`/tx/<txid>`, `/address/<address>`).

## Bitcoin regtest (test builds only)

A local build can use a local Bitcoin regtest chain: HRP `bcrt`, coin type `1'`, BIP-84 paths `m/84'/1'/0'/0/i` and
`m/84'/1'/0'/1/i` (the derivation v1 labels are unchanged). Regtest is for local development and isolated tests, so it
is gated per environment: only LOC is enabled by default (`DEFAULT_REGTEST_ENVS`), PRD is always refused, and an app
build may pass its own list with `regtestEnvs`. A DEV or STG build admits regtest only through such a list, for a
regtest experiment of its own. A list opens regtest for everything it is passed to, so an app that names `dev` or `stg`
for `WaystoneTripleWallet` alone passes that list to nothing else. The network of the wallet-api wallet is never regtest
in a hosted environment. The sole
exception to the refusal of regtest on PRD is no Bitcoin regtest ring: `WaystoneTripleWallet` below, which derives keys of
the Waystone test network only, has a gate of its own and opens on DEV, STG and PRD where `regtestEnvs` names the
environment. The rule is about regtest alone: rings of testnet4 and Mutinynet pass no such gate in any environment.

The example below is the deprecated direct route (`EsploraClient` / `walletData`, local PSBT build). New code sends
through `BitcoinSend` on wallet-api, see [Passkey wallet on wallet-api](#passkey-wallet-on-wallet-api).

```typescript
import { DfxApiClient } from '@dfx.swiss/core';
import { EsploraClient, buildBitcoinSendPsbt, signBitcoinMessageBip322, signBitcoinPsbt } from '@dfx.swiss/wallet';

const regtest = keys.forBitcoinNetwork('regtest', { env, regtestEnvs }); // throws 'network-not-allowed' on PRD
// Deprecated route. STG: the backend forward walletData/esplora/BitcoinRegtest (deprecated, being removed);
// DEV/LOC: a configured Esplora endpoint.
const esplora =
  env === 'stg'
    ? new DfxApiClient({ apiUrl }).walletData.bitcoinRegtest
    : new EsploraClient(configuredRegtestEsploraUrl, { network: 'regtest', env });

const address = regtest.bitcoinAddress(0, 0).address; // bcrt1q…
const proof = signBitcoinMessageBip322(regtest, address, 'confirmed by the user'); // BIP-322 simple
// Every UTXO needs its full previous transaction (raw hex, Esplora `GET /tx/:txid/hex`): it goes into the PSBT
// as nonWitnessUtxo, and signBitcoinPsbt refuses an input whose amount it does not prove.
const utxos = await Promise.all(
  (await esplora.utxos(address)).map(async (utxo) => ({
    ...utxo,
    address,
    rawTransaction: await esplora.transactionHex(utxo.txid),
  })),
);
const { psbt } = buildBitcoinSendPsbt(regtest, { to, amount: 10_000, feeRate: 1, utxos, changeIndex: 0 });
const { hex } = signBitcoinPsbt(regtest, psbt); // after the user confirmed describeBitcoinPsbt(regtest, psbt)
await esplora.broadcast(hex);
regtest.wipe();
```

This applies only to the deprecated `EsploraClient` / `walletData` route: on STG it reads regtest balance and
history and broadcasts through the backend Esplora forward (`walletData/esplora/BitcoinRegtest`, deprecated), on
DEV/LOC through a user-configured endpoint that `EsploraClient` calls directly from the browser (HTTPS with CORS;
plain HTTP only on `localhost`). `BitcoinSend` does not use that route: account (balance, UTXOs, history), fees,
prepare and submit (broadcast) go through wallet-api (`/v1/wallet/bitcoin/:blockchain/*`) in every environment —
`Bitcoin`, or `BitcoinMutinynet` in testnet mode, on DEV, STG and PRD, `BitcoinRegtest` on LOC. On PRD these
endpoints never answer for `BitcoinRegtest`, with one exception: the payment confirmation of a Waystone prepare, which
names `BitcoinRegtest` as its chain (`WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN`, below).

## Waystone test network

The wallet glue for Waystone. The standard and all its details are defined by waystone.info alone:
<https://waystone.info/standard/>. This package follows it and defines no rule, version or chain parameter of its own.
The code that applies it is `@dfx.swiss/waystone`; this package re-exports what an app shows (`WAYSTONE_SPECS`,
`WAYSTONE_PROPOSAL_URL`, `WAYSTONE_UNSUPPORTED`). Waystone is a test network: its rules are drafts and not active Bitcoin
consensus, and its coins have no value. Never send bitcoin to one of these addresses.

Everything here runs only while wallet-api reports its switch `waystoneRegtest` on (`features.waystoneRegtest` of
`GET /v1/wallet/config`), and each only in its environments. `WaystoneTripleWallet` opens on DEV, STG and PRD, and only
where the app names the environment in `regtestEnvs`; without a list it opens nowhere. `WaystoneLiveWallet` and
`WaystoneRegtestExperiment` follow the regtest rule above: without a list they run on LOC alone (`DEFAULT_REGTEST_ENVS`),
with one in the environments it names, and on PRD they are refused in code whatever the list says.

### Which wallet-api the wallets work with

`WAYSTONE_RULES_VERSION` is a copy of the rules version that waystone.info names. wallet-api names its own as
`rulesVersion`. The two wallets below send `WAYSTONE_RULES_VERSION` in every registration and prepare, and compare the
`rulesVersion` of every answer with it. A wallet-api that answers another one, or none, has no Waystone for them: the call fails with `waystone-node-unavailable`,
the same code as for 503 `WaystoneNodeUnavailable`, which an app shows as "not available" and not as an error. `address()`
reads the account before it registers, so nothing is registered, signed or submitted at such a wallet-api. `send` fails
with the same code while the account it reads names its `node` as anything but `ok`: nothing is confirmed or signed then. A
submit whose answer does not name the expected `rulesVersion` is an open outcome (below). `WaystoneRegtestExperiment` reads
it from the prepare answer in the same way. Entries with a lower `rulesVersion` in `payments`, `faucet.requests` and
`welcomeGrant` are history: their chain has ended.

A submit has three outcomes, and none is guessed:

- **sent**: the answer names the expected `rulesVersion`, a `paymentId`, `status` `queued` and exactly the txid the device signed;
- **refused, nothing sent**: wallet-api itself refused it, a 4xx with its error code or 503 `WaystoneNodeUnavailable`;
- **open**, `waystone-live-submit-unknown`: everything else, such as a lost connection, another 5xx, 408, an error without
  a code of wallet-api, an incomplete answer or another txid, and an error whose status is malformed or whose body names
  another `statusCode` than the HTTP status (`ApiException.statusConflict`, with the HTTP status in `httpStatus`). 409 `WaystonePrepareUsed` belongs here as well: a payment of
  this prepare is queued already. The payment may be sent, so an app says that its state is open, points to `payments` of
  `account()`, and never says that nothing was sent. The wallets never submit again by themselves.

Of the key types of the standard, both wallets use one only, the one that needs all three signatures
(`WAYSTONE_TRIPLE_KEY_TYPE`), in a single leaf; the form of the key, the address and the signature is in the
[standard](https://waystone.info/standard/). SHRINCS signs statelessly only, because a wallet on several devices cannot
guarantee that a counter is never used twice.

### `WaystoneTripleWallet`

`WaystoneTripleWallet.open({ api, keys, env, regtestEnvs, config, confirmPayment }, { signal })` is the wallet's stable
identity on the shared test network: one address per wallet, the same after a lock and unlock, a reload and a recovery.
There is no key-type option (another type given anyway is `waystone-triple-key-type`).

Its three keys come from the ring's BIP-39 seed by the frozen derivation `WAYSTONE_TRIPLE_V2` (`WAYSTONE_TRIPLE_VERSION`,
`waystone-triple/v2`): HKDF-SHA-512 with salt `dfx.swiss/waystone-triple/hkdf/v2` and one info per key
(`regtest|secp256k1+secp521r1+shrincs|secp256k1|0`, `...|secp521r1|0`, `...|shrincs-seed|0`), the first two reduced to
scalars with `mapHashToField`, the third the 48-byte SHRINCS seed. `scripts/waystone-triple-v2-kat.py` computes the vectors
independently (`src/__tests__/fixtures/waystone-triple-v2.json`). No key of a real chain is used.

What changed for an existing wallet: its seed and its three secret keys stayed the same, but the encoding of the public
key did not, so its address changed once. The address before belongs to the ended chain, and its coins stay there.

`open()` is asynchronous because it loads the SHRINCS WebAssembly module embedded in `@dfx.swiss/waystone`. It refuses
outside `WAYSTONE_TRIPLE_ENVS` (`dev`, `stg`, `prd`) or where `regtestEnvs` does not name `env`
(`waystone-triple-unavailable`), while the switch is off (`waystone-feature-disabled`), without `api` or `confirmPayment` (`waystone-request-failed`), for a wiped
ring, also one wiped meanwhile (`waystone-triple-locked`), when the module does not instantiate
(`waystone-triple-shrincs-unavailable`) and when `signal` aborts (`waystone-triple-aborted`); nothing is derived then.
Every secret exists only during one synchronous call and is wiped right after; the object keeps the public key, the
address, the module and the ring. Once the ring is wiped (the lock) or after `dispose()` every call fails with
`waystone-triple-locked`.

- `address()` registers the address with `stableAddress: true` (wallet-api creates a new account's once-only welcome
  grant then) and answers `{ address, scriptPubKey, keyType, welcomeGrant }`, `welcomeGrant` `null` without one; call it
  on every open of the wallet;
- `account()` answers wallet-api's account unchanged, `waystone-live-address-mismatch` when it lists another address or
  key type;
- `send({ destination, amountSats })` takes only a regtest P2MR address (`waystone-live-destination-invalid`) and whole
  sats of at least `WAYSTONE_LIVE_MIN_AMOUNT_SATS` (1000, `waystone-live-amount-invalid`). It has wallet-api prepare the
  payment and checks it before anything is signed: at most 8 inputs, only coins of the own address that the account
  lists, exactly the destination and the change to the own address, a fee of at most max(1000 sats, 2 sat/vB
  (`WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB`) of the exact signed size, `waystoneTripleSignedVsize`), the own leaf and control
  block, the wallet's own key type and hash type, and every amount a whole, not negative and exact number of sats that adds up;
  otherwise `waystone-live-prepare-mismatch`. Then it asks the established payment
  confirmation: `confirmPayment(payment)` gets a `ConfirmableBitcoinPayment` with `blockchain` `BitcoinRegtest`
  (`WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN`), the `prepareId` and the txid computed on the device, plus `version`,
  `from`, `destination`, `amountSats`, `feeSats` and `changeSats` for the review screen. So
  `(p) => walletApiAuth.transactionConfirmation(token, p, credentialId)` and `emailPasswordConfirmer(...)` serve as the
  gate unchanged. It answers the standard confirmation, which goes with the submit, or `undefined` only while `config`
  reports `transactionPasskeyConfirmation` off; a rejection, a cancelled ceremony, `undefined` while the switch is on, or
  an answer that is no confirmation is `waystone-triple-confirmation-refused`, and nothing is signed. It then signs every
  input with all three keys, checks every witness by the rules of the drafts and that the txid is unchanged, submits, and
  answers `{ paymentId, txid, status, confirmedTxid }`. wallet-api's refusal of the confirmation is
  `waystone-triple-confirmation-rejected`.

A PRF session and a password session open the same ring and get the same identity; no key of the secrets slot is needed.
Its codes are `WaystoneTripleErrorCode`: those above and the codes of `WaystoneLiveWallet` except
`waystone-faucet-limited` and `waystone-live-disposed`.

### `WaystoneLiveWallet`

`WaystoneLiveWallet.open({ api, env, regtestEnvs, config })` is the same path with disposable keys on wallet-api's
isolated regtest node, with a faucet. It refuses while the switch is off (`waystone-feature-disabled`) or the environment
admits no regtest (`waystone-regtest-unavailable`), before it makes a key. It then makes the three keys from the CSPRNG
(never from the wallet seed), keeps them only in memory and zeroes them on `dispose()`; it needs no key of the wallet, so a
password session and a PRF session use it alike.

- `address()` registers its address (`ownAddress`) and answers `{ address, scriptPubKey, keyType }`; it never sends
  `stableAddress`, so a disposable address gets no welcome grant;
- `faucet()` asks wallet-api's faucet for regtest coins and answers `{ requestId, status: 'queued' }`; `account()`
  answers wallet-api's account unchanged (`WaystoneLiveAccount`);
- `send({ destination, amountSats })` checks and signs as `WaystoneTripleWallet` does, without a confirmation, and
  answers `{ paymentId, txid, status: 'queued' }`.

`faucet()` and `send()` before a successful `address()` fail with `waystone-live-no-address`, every call after
`dispose()` with `waystone-live-disposed`. Its `WalletError.code`s, complete (`WaystoneLiveErrorCode`):
`waystone-feature-disabled`, `waystone-regtest-unavailable`, `waystone-node-unavailable` (503 `WaystoneNodeUnavailable`,
an answer without the expected `rulesVersion`, or a payment while the account names its node not `ok`),
`waystone-faucet-limited` (429; `cause` is the `ApiException` with `retryAfter`), `waystone-live-address-mismatch`, `waystone-live-no-address` (also 409 `WaystoneAddressMissing`),
`waystone-live-destination-invalid`, `waystone-live-amount-invalid` (also 400 `WaystoneAmountInvalid`),
`waystone-live-insufficient-funds` (422), `waystone-live-utxo-locked` (409), `waystone-live-prepare-expired` (410, also
404 `WaystonePrepareNotFound` and 409 `WaystonePrepareStale`),
`waystone-live-submit-refused` (400 `WaystoneTransactionMismatch` or `WaystoneWitnessInvalid`),
`waystone-live-submit-unknown` (the outcome of a submit is open, also 409 `WaystonePrepareUsed`),
`waystone-live-prepare-mismatch`, `waystone-live-disposed`, and `waystone-request-failed` for anything else (also a
SHRINCS module that does not load).

### `WaystoneRegtestExperiment`

One synthetic spend with a disposable secp256k1 key; nothing is broadcast, and there is no route
for it. `run()`:

1. makes the key from the CSPRNG; it is never derived from the wallet seed, never stored and never sent, and it is zeroed
   when the run ends. The experiment needs no key of the wallet, so a password session and a PRF session run it alike;
2. has wallet-api (`POST /v1/wallet/waystone/regtest/prepare`) answer the P2MR output of a two-leaf tree over the public
   key and an unsigned spend of a synthetic output that is not on any chain;
3. computes all of it itself (`waystoneRegtestSpend` of `@dfx.swiss/waystone`) and signs only when wallet-api's answer is
   exactly that; otherwise it signs nothing (`waystone-prepare-mismatch`);
4. checks its witness and a witness with a tampered signature with `checkP2mrInput` of `@dfx.swiss/waystone`, and has
   wallet-api check both (`POST /v1/wallet/waystone/regtest/verify`).

Its errors (`WalletError.code`): `waystone-regtest-unavailable` (environment, or wallet-api serves no regtest),
`waystone-feature-disabled` (wallet-api's switch is off), `waystone-node-unavailable` (wallet-api works with another
`rulesVersion`: its prepare names another one or none, or it refuses the form of the key with 400; an app shows "not available"),
`waystone-prepare-mismatch` and `waystone-request-failed`.

## Passkey wallet on wallet-api

`WalletApiAuth` runs register, login, unlock and revoke against wallet-api (`/v1/wallet/*` on the DFX API host).
The WebAuthn options come from the server; the credential goes back with PRF results stripped; the seed is derived
from the PRF output on the device. Only the families `GET /v1/wallet/config` turns on are registered (no address or
proof of a family that is off is sent). When the config carries the `networks` table (`WalletConfig.networks` of
`@dfx.swiss/core`, read with `isWalletNetworkEnabled`), each address also needs its own network to be exactly `true`:
the Bitcoin address of a ring only on the wallet-api network of that ring's `bitcoinNetwork` (no fallback to another
Bitcoin network), the EVM address on any EVM network (it is the same on all of them), the Spark identity on `Spark` or `Lightning`; with only `Waystone` on,
the sign-in opens the wallet and writes no address. The result's `networks` holds the table as read. Without the table
(an older wallet-api) the families decide alone. The Waystone wallets run only while `Waystone` is `true` as well
whenever the table is there. The table holds the effective values of wallet-api's per-network switches; the packages
have no switch or network list of their own, so switching a network there needs no change here. While the Spark
address is registered, it is stored with the proof of its identity (section [Spark device signer](#spark-device-signer),
"Identity proof"): the key ring signs it, nothing of the Breez SDK is loaded for a sign-in, and
`syncAddresses(token, keys, families, accountId)` needs the account id of the session for it. On login, every stored address wallet-api holds is checked
against the seed, whether or not its family is on: a stored address of another seed is a seed mismatch and
nothing is registered, so the account's stored addresses (`passkey_address`) never belong to two seeds. Imported seeds
add the descriptors and addresses of further seeds to the account, kept apart per import (`importId`); they never write
to the stored addresses, and the seed check stays limited to them. A stored Bitcoin address is compared
with this seed's receive index 0 on the network its prefix names (`bc1` mainnet, `tb1` testnet4, whose receive
addresses are those of Mutinynet, `bcrt1` regtest),
also when that is not the wallet's own network; an unknown prefix, or a network this environment may not derive
(regtest on PRD), is a seed mismatch as well. The same rule applies to the cached seed check address of `unlock()`
and `exportMnemonic()`. When `register()` recovers a finish whose answer was lost (or a 409
`PasskeyCredentialAlreadyRegistered`) by logging in, it reads the account's stored addresses first and returns
`seed-mismatch` without registering anything when one belongs to another seed. The Bitcoin network is
`walletApiBitcoinNetwork` (mainnet on DEV, STG and PRD, regtest on LOC) unless the app passes `bitcoinNetwork`, e.g.
`walletApiBitcoinNetworkForMode(env, settings.networkMode)`. The wallet-api token is a wallet session, not a DFX customer session.

`revoke(token, credentialId?, { confirmLast })` revokes a passkey of the account. wallet-api revokes the last active
passkey of an account only with `confirmLast: true`; without it `revoke()` throws a `WalletError` with code
`last-credential`, the passkey stays active and the credential cache is unchanged. Pass `confirmLast` only after the
user saw that nothing opens this wallet in the app afterwards and that only the recovery words remain.

`register({ walletName })` names the new passkey (`user.name` and `user.displayName`); without it the name is
`DFX Wallet <yyyy-mm-dd hh:mm>`. The name is trimmed and must be non-empty and at most 64 UTF-8 bytes (the length
WebAuthn guarantees for `user.name`, e.g. 16 emoji), without control characters, line/paragraph separators, lone
surrogates or bidi controls (`normalizeWalletName`); otherwise `register()` throws
`InvalidWalletNameError` (code `invalid-wallet-name`) before wallet-api or the authenticator is called.
`PasskeyCeremonies.createCredential` takes the same name as `userName`. The user handle is still the one wallet-api
chooses.

`exportRecovery(credentialId?)` is the emergency export: the 12 words, the first receive address of the seed
(`firstAddress`, Bitcoin receive index 0 on the wallet's network) and `seedChecked`. It runs one local ceremony with
a random challenge and never calls wallet-api, so it needs no wallet session and works while wallet-api is
unreachable. Unlike `exportMnemonic()` it does not pin the only cached passkey: without `credentialId` the
authenticator offers every passkey of the RP ID. The seed check is the one of `exportMnemonic()`: only the cache
entry of the passkey used counts. If that entry holds a seed check address of another seed, the export is
`seed-mismatch` and returns no words; if it matches, `seedChecked` is true. Every passkey derives its own seed, so a
passkey that never opened a wallet on this device has no entry: it is not refused (that would lock the user out of
the words of a wallet opened elsewhere), `seedChecked` is false and the caller shows `firstAddress` so the user can
compare it with the wallet's receive address.

`BitcoinSend` sends Bitcoin on-chain: `prepare` on the server, verify the PSBT against the request and the reported
inputs, outputs and fee (`verifyBitcoinPrepare`), show `prepared.summary`, sign input `i` with the key of
`inputs[i].address` (`signBitcoinPsbt`), then `submit`. The signed txid must equal the prepared txid.

**Signers.** `BitcoinSend` takes either `keys` (a `KeyRing`: the passkey wallet or an opened imported seed, unchanged)
or a public-only `account` and a `signer` (`BitcoinPsbtSigner`: `signPsbt(psbtBase64, context)` returns the PSBT with
its signatures). `KeyRingPsbtSigner` is the key ring as such a signer; the hardware wallets of
`@dfx.swiss/wallet/hardware` are the others (section [Hardware wallets](#hardware-wallets)). `BitcoinWatchAccount`
is the public-only account: an account xpub (`xpub`, `tpub` on test networks), the master fingerprint and the
BIP-84 account path `m/84'/coin'/account'`, from which it derives the receive and change addresses; `originKey()`
gives `[fingerprint/84'/coin'/account']xpub…` for wallet-api's `xpub` wallets. Only BIP-84 P2WPKH so far (BIP-86,
BIP-49 and BIP-44 accounts are open). With a `signer`, a `KeyRing` given as `account` counts as this public-only account
too: the checks follow from who signs, never from the class of the account. Against such an account every check below runs unchanged, and in addition every
input and every output to the account's change chain must carry a BIP-32 derivation with the account's fingerprint
and a path below its account path that derives to the script (`missing-derivation`); the change must be named on the
change chain. A payment to an own receive address (`allowOwnDestination`) carries no derivation, as wallet-api builds
it, and is shown and signed like any other destination; one to an own change address, which a device would take for
change and not show, is refused (`prepare-mismatch`). After `confirm`, `send()` (or `signAsync`) passes a PSBT and its
context (network, account, summary, the path and public key of every input and of the change) to the signer. That PSBT
is built anew from what was checked: the same transaction, the proven derivation of every input and of the change, and
nothing else, so a further derivation wallet-api named never reaches a device. `send()` takes from the answer only the
signature of each input's own key, which must be a low-S DER signature with SIGHASH_ALL that verifies against the
input's BIP-143 digest and proven amount (`finalizeSignedBitcoinPsbt`: `signed-psbt-mismatch`, `signature-missing`,
`invalid-signature`), finalizes the checked PSBT itself and requires the prepared txid; the raw transaction goes
through the same `submit`. A signer therefore cannot change outputs, amounts or the fee. `sign()` stays synchronous
and works with `keys` only (`async-signer` otherwise).

Input amounts are not taken on wallet-api's word: every PSBT input must carry its previous transaction
(`nonWitnessUtxo`) next to the `witnessUtxo`. Its hash must be the input's txid and its output `vout` must equal the
`witnessUtxo` in script and amount; otherwise `describeBitcoinPsbt` and `signBitcoinPsbt` refuse with
`missing-previous-transaction`, `previous-transaction-mismatch` or `previous-output-mismatch`, and nothing is signed.
Both checks run on the PSBT as `@scure/btc-signer` decodes it, for every previous transaction. The library refuses
a `witnessUtxo` that differs from the spent output, and a final previous transaction (every input with a scriptSig
or witness) of another txid, but only as an undecodable PSBT; the wallet then compares the raw PSBT so that such a
refusal keeps its own code. Only PSBT version 0 is accepted. `invalid-psbt` means any other PSBT that cannot be
decoded, a PSBT of version 2, one without inputs or outputs, one with two inputs that spend the same output, one
with an input that already carries signature data, or one that pays out more than its inputs. The fee checks below
thus run on proven amounts. (A segwit v0 signature commits only to its own input's amount; without this, two
prepares of the same transaction that each understate another input would yield signatures that combine into one
transaction with a far higher real fee.)

The device also bounds the fee: it estimates the vsize from the PSBT (P2WPKH inputs, outputs from their scripts;
`ceil(weight / 4)` for both the smallest and the largest signature size) and refuses when the fee exceeds `ceil(rate × vsize) + changeAddedToFee` (a dropped change below 294 sat) or is
below `floor(rate × (vsize − 1)) + changeAddedToFee`. The upper bound uses the largest estimated vsize and the
reported vsize + 1, the lower bound the smallest estimated vsize − 1 and the reported vsize − 1 (the same 1 vB
tolerance on both sides of the reported vsize, which itself may differ from the estimate by at most 1 vB), so an
underpaid fee or a remainder not contained in the fee is refused. `rate` is the reported `feeRate`, a multiple of
0.1 sat/vB of at least 0.1 (`FEE_RATE_STEP`, `MIN_FEE_RATE`: the relay fees of Bitcoin Core since 29.1, as wallet-api
reports rates; anything else such as 0.05 or 0.15 is refused, `bitcoinFeeRateSteps` tells), which must equal
`feeRateSatPerVb` or, for `fast`/`normal`/`slow` (default `normal`), be at most the `fees()` rate of that choice. The
bounds are computed in integer steps of 0.1 sat/vB, so no floating-point error moves them. Only the explicit
`feeRateSatPerVb` is limited to 0.1..1000 in steps of 0.1 (refused before the server is called); a `fees()` class rate
is such a multiple without that cap, so a class above 1000 sat/vB is the bound itself and only a prepare above it is
refused. The reported `feeRate`, `vsize` and `changeAddedToFee` must fit the PSBT. `maxFee`
adds an absolute cap. `send()` requires a `confirm` callback; show the fee there.

A custom fee rate (wallet-api feature `customFeeRate`): `fees()` passes wallet-api's `custom: { min, max }` through,
the bounds of `feeRateSatPerVb`, absent while the feature is off. The bounds are wallet-api's: this package checks
only 0.1..1000 in steps of 0.1 itself, and a rate outside the bounds is refused by wallet-api with 422 `FeeRateOutOfRange`, an
`ApiException` whose refusal (`walletApiRefusal`) carries `userMessage`, `retryable: false`, `min` and `max`. A
prepare with such a rate carries `feeRateLimits` from wallet-api in `prepare`.

While wallet-api's feature `fiatValues` is on, the prepare answer carries `fiat` (`prepared.prepare.fiat`): the
values of `amount` and `fee` in CHF, EUR and USD at wallet-api's stored prices, with `sourceTime`, `stale` and
`testValue` (a test network valued at the BTC mainnet price). The
package passes it through unchanged for the review and the confirmation to show next to the sats; it is no part of the
checks above, which decide on the sats of the PSBT alone. It is absent while the feature is off or no price is stored.

A prepared payment has no time limit: the customer may review and confirm it however long ago it was prepared. No clock
of the device decides anything about it (only the quote of an [OpenCryptoPay payment](#opencryptopay-on-bitcoin) ends by
it), and `expiresAt` of a prepare answer is neither required nor read (wallet-api
sends it for released apps only). wallet-api alone says when a prepared payment can no longer be sent: 410
`PrepareExpired`, whose `reason` says why (`released`, `superseded` by a newer prepare, also of another device,
`inputsSpent`, `feeTooLow`, and any later one: `WalletPrepareExpiredReason`), or 404 `PrepareNotFound` (its record is gone). A
wallet-api from before this rule answers 410 without a `reason`, also once 10 minutes are over (DFX Ultra: 60). Either
way nothing more is signed or sent for that `prepareId`; the package never prepares again by itself, so the app prepares
a new payment and shows it for a new confirmation. The app gets it as

- `WalletError` `prepare-expired` before the signature, with wallet-api's refusal as `cause`: read it with
  `walletApiRefusal(error.cause)` (`userMessage`, `reason`). Right before each signature (each signer of a multisig
  wallet) the package asks `POST prepare/:prepareId/check` (`WalletApi.bitcoinCheckPrepare`), also after a confirmation,
  whose begin checked the same. Any other refusal of the check stops the payment as wallet-api's `ApiException`: a final
  one (409 `PrepareAlreadySubmitted`) ends it. 409 `PaymentUnresolved` can pass: resolve the payment it names
  (`prepareId`) first. `BitcoinSend` keeps the unsigned payment prepared until then, so the app goes on with the same one
  (`transactionConfirmation`, `signAsync`, `submit`) or releases it with `cancel`. The error does not carry the payment: the
  app keeps the `prepared` object its `confirm` was called with; `MultisigSend` keeps a first signature
  ([Multisig wallets of own keys](#multisig-wallets-of-own-keys)). No answer, a 5xx or 429, and a wallet-api without
  the route stop nothing: the submit checks the same again. The package waits at most `checkTimeoutMs` (option, default
  10 s) for an answer; that limits the one request, not the payment. It then aborts the request, which still counts
  against wallet-api's limit of checks when it arrived there. `signAsync` called by itself asks as well, with
  `keys` as with a `signer`; `sign` answers at once and cannot ask;
- `BitcoinSubmitError` or `MultisigSubmitError` `submit-refused` at the submit, with `refusal` (`refusal.reason`).

A prepared payment holds no coins on wallet-api (an older one reserves them until the release): of two that spend the
same coin the first submit wins, and the other one is refused (`inputsSpent`). A payment that will not be submitted is released with
`send.cancel(prepareId)` (`POST prepare/:prepareId/cancel`): it ends at once, and a later submit of it answers 410
`PrepareExpired`. A repeat answers the same; wallet-api
refuses with 404 `PrepareNotFound` (not this wallet's, or unknown) and 409 `PrepareAlreadySubmitted` (a submitted
payment is never released); 503 `SpendLockBusy` means try again. `send()` and `prepare()` release by themselves,
best-effort, every payment they will not submit: the `fees()` rate of the chosen class is missing or cannot be read,
this device refuses the server's PSBT (`prepare-mismatch`), the user declines or `confirm` throws, or signing fails
(`txid-mismatch`). A failed release never hides that outcome; another `cancel(prepareId)` or a later payment then ends
the prepared one on wallet-api.

An unconfirmed payment of the wallet can be cancelled (wallet-api feature `bitcoinCancel`, 403 `WalletFeatureDisabled`
while it is off): `send.cancelPayment(txid, confirm)`, or `send.prepareCancel(txid)` followed by `signAsync` and `submit`.
wallet-api decides whether the payment can be cancelled (the `cancellable` flag of its `outgoing` rows) and builds the
replacement and its fee (BIP 125 / full RBF: every input of the payment, one output back to an own address of the
wallet). This device only checks it (`verifyBitcoinCancelPrepare`, code `cancel-mismatch`): the reported payment, every
input held by the reported own key with amounts proven by the previous transactions, exactly one output to the
reported own `refundAddress`, and refund, fee and vsize as the PSBT proves them, with the reported fee rate being the fee
over the reported vsize rounded up (neither lower nor higher). The fee is wallet-api's, so `confirm` must show
`prepared.prepare.fee` and `refund` before anything is signed; `{ maxFee }` adds an absolute cap of this device.
When wallet-api sends the signed payment with the cancellation (`originalTransaction`), the device proves that payment
instead of taking `originalFee` on wallet-api's word: the transaction must hash (without witnesses) to the payment's
txid and spend exactly the inputs of the replacement, whose amounts the PSBT proves; its fee is those amounts minus its
outputs and must be the reported `originalFee`. The wallet must have signed it: every input needs an empty scriptSig and
a P2WPKH witness of the key of the output it spends, with a low-S SIGHASH_ALL signature over its BIP-143 digest with the
proven amount, so wallet-api cannot name a transaction it made up with another fee. Its size is bounded from its witness-free bytes and one P2WPKH witness
per input (`vsize` with 68-byte, `maxVsize` with 72-byte signatures), never from the witnesses it carries. The
cancellation must then keep the replacement rules against it: at least the payment's fee plus
`INCREMENTAL_RELAY_FEE_RATE` (0.1 sat/vB) for its own largest vsize, and a fee rate above the payment's. `confirm`
receives the proven payment as `prepared.replaced` (`fee`, `vsize`, `maxVsize`), from which the app bounds the fee it
signs; without `originalTransaction` nothing about the payment is proven and `replaced` is absent (the recovery of an
[OpenCryptoPay payment](#opencryptopay-on-bitcoin) is refused then, and its fee bounded here). It is released, signed and
submitted like a payment (`send-cancelled`, `txid-mismatch`, `BitcoinSubmitError`); only a ring of keys cancels
(`async-signer` otherwise). The state of the replacement is wallet-api's: `cancellation` of the outgoing row and its
status `replaced`.

An unconfirmed transaction can be sped up (wallet-api feature `bitcoinSpeedUp`, 403 `WalletFeatureDisabled` while it
is off): `send.speedUp({ direction, txid }, confirm, { feeRateSatPerVb, addresses, maxFee })`, or `send.prepareSpeedUp`
followed by `signAsync` and `submit`. `outgoing` replaces a payment of the account with the same amount to the same
destination and a higher fee (replace-by-fee; `addresses` may offer confirmed coins when the change does not cover it,
and only coins of these addresses are accepted: without `addresses` the replacement must spend exactly the inputs of
the version it replaces); `incoming` spends the wallet's outputs of a transaction that pays it to one own address with a
fee that lets child and parent together pay the rate (child pays for parent; `addresses`, required, names those
outputs' own addresses, and the child may spend only outputs of the transaction at these addresses). wallet-api tells
which rows can be sped up (`speedUp` of its `outgoing` and `history` rows). This device checks the answer before
anything is signed (`verifyBitcoinSpeedUpPrepare`, `verifyBitcoinChildPaysForParentPrepare`, code `speed-up-mismatch`)
and bounds every fee by the requested rate, never by a rate wallet-api reports. Outgoing: the replaced version comes as
its signed transaction (`originalTransactionHex`), which must hash to `currentTxid`; the replacement must spend each of
its inputs, so their amounts and own keys are proven by the previous transactions of the PSBT, and so is its fee; every
further input must be held by an address of `addresses` ("Input i spends an address that was not offered"), as
wallet-api adds coins only from there. The
replaced version must carry this wallet's own signature on every input, as the package signs: an empty scriptSig and
the witness `[signature, public key]` with the key of the own P2WPKH output it spends, the signature a low-S DER
signature with SIGHASH_ALL that is valid for its BIP-143 digest with the proven amount (`bitcoinSignatureFault`);
anything else (no witness, another key, another sighash, an input of another script type) is refused. Such a signature
commits to every output, so destination and amount are read from a transaction this wallet signed: every other output
of it must be the wallet's own, and the replacement must pay the destination exactly that amount once, with at most one
other output, the change, to an own address the replaced version already uses: one of its own outputs, or the address
of its first input (where wallet-api sends the change of a version without change). A payment to itself is the one
exception: when the destination is an own address and is also where the change may go (the address of the replaced
version's first input, or the replaced version already paid it twice), the honest replacement pays that address twice,
and exactly two outputs to it and no other are accepted, one with exactly the amount and one the reported change (a
signed version may likewise pay an own destination twice, one of them with the amount). Both stay in the wallet at an
address the replaced version already uses, and the fee bounds and `maxFee` are unchanged, so a hostile wallet-api gains
nothing from it; a foreign destination paid twice, a third output or another own address stay refused. The fee must be
above the replaced fee and at most
`max(ceil(rate × vsize), replaced fee + ceil(0.1 × vsize))` plus a dust remainder and `packageFee`, with the vsize of a
replacement with change, as wallet-api prices it. The check result names the proven recipient and amount
(`destination`, `amount`) and the txid of the replaced version (`originalTxid`); the review shows them. wallet-api also
sends the chain of versions of the payment (`versionTransactionsHex`): the signed transactions from the payment the
caller named (txid `replacesTxid`) to the replaced version (txid `currentTxid`), both inclusive, one element for a first
speed-up. The device requires 1 to 25 (`MAX_SPEED_UP_VERSIONS`) elements, the txid of the first to be the named one,
the last to be `originalTransactionHex` byte for byte, no version twice, and of every version: it spends every input of
the version before and only inputs of the replaced version (whose amounts and keys the PSBT proves), it carries this
wallet's own signature as above, and it pays the destination exactly once with the same amount (an own destination
also twice, one of them with that amount) and nothing else but own addresses. So the replaced version is the end of a chain of transactions this wallet signed that starts at the
payment the customer named and never changed recipient or amount. What stays wallet-api's word: that the last element
is the version currently live in the network (a stale but genuine version changes neither recipient nor amount, and the
fee stays within the bounds above and `maxFee`); that a coin it adds from `addresses` is confirmed and unspent (the
device sees no confirmations; a replacement with an unconfirmed new input is refused by the network, BIP 125 rule 2);
which of the offered coins it adds, within the fee bounds; and the unconfirmed ancestors `packageFee` reports, whose fee
the replacement may carry on that claim alone (at most `ceil(rate × ancestorVsize)`, 24 ancestors and 101,000 vB at
most, capped by `maxFee`). Incoming: the parent comes as its transaction and must
be the one named; `addresses` must name at least one address; the child spends at least one input, and every input is
an output of the parent at an address of `addresses` ("Input i spends no output of the parent", "Input i spends an
address that was not offered"), so its amount is proven by the parent; it has exactly one output, to the address of its
first input (where wallet-api pays a child, so an offered own address); `packageFee` must be there and pay something for
the parent, within the bounds of a payment that spends unconfirmed outputs; the fee is at most
`ceil(rate × vsize) + packageFee.fee`. What stays wallet-api's word there: that the parent is unconfirmed, the ancestors
`packageFee` reports (within those bounds), and which of the parent's outputs at `addresses` the child spends. Both
take `{ maxFee }` as an absolute cap, are released on a refusal, a decline or a failed signature, and are signed and
submitted like a payment (`send-cancelled`, `txid-mismatch`, `BitcoinSubmitError`); only a ring of keys speeds up
(`async-signer` otherwise), a PRF session and a password session alike.

`BitcoinSend` reads its options when it is made, and the parameters of a payment when it is called, each once and by its
name: an instance of a class with methods and getters works like a plain object (`submitBackoffMs`,
`confirmTransaction` and `beforeSign` are called on it), and a later change of either has no effect. A new session token
therefore needs a new `BitcoinSend`, or no `token` option: then the token stored on `api` counts. The option `now` is
deprecated: it is still accepted, and neither read nor called.

An answer of wallet-api is read once as well, before it is checked (a prepared payment, cancellation or speed-up, the
begin of a confirmation, the answer to a submit): what was checked is what is shown, signed and sent. `prepared.prepare`
is therefore a copy, with every field wallet-api sent, also one this package does not know.

`send`, `cancelPayment` and `speedUp` confirm, sign and submit through one private method of `BitcoinSend`
(`confirmSignSubmit`): a check that must hold before every signature of the wallet belongs there. Everything they do to
the outside (the review, the gate, the check, the signature, the submit, the release) asks one guard (`may`) immediately
before it. So `end()` and `cancel(prepareId)` may be called at any time, also out of a callback or a getter:
either the submit had started and the result is the submit's, or nothing was sent and the error says so
(`sign-check-refused` after `end()`, `send-cancelled` after `cancel()`). A new step belongs behind that guard as well.

Three rules hold for every public method that prepares, confirms, signs or submits, also when the app calls it by itself:

- It registers its call before it reads any property of an argument, so `end()` and `cancel()` reach it from then on, also
  out of a getter of its own arguments.
- What the caller's code was given (the review, the gate, `beforeSign`, a signer, the methods of `api`) is a copy, or is
  not read again: ids, txid and amounts are kept privately before. The one exception is the comparison
  `prepare-changed` below, which can only refuse.
- A payment has one owner, the call that has it. Only the owner submits and releases it; a call that lost it does neither.

The flows ask for each step through the public method of the instance (`prepare`, `prepareCancel`, `prepareSpeedUp`,
`fees`, `transactionConfirmation`, `sign`, `signAsync`, `submit`, `cancel`), so an app that replaces one
(`send.submit = …`) sees their calls too. What the replaced method answers or throws is what the flow goes on with. When it
calls the package's own method before it answers, at once or later, with the object it got or a copy, that is still the
step of this flow: after an `end()` or a `cancel()` it does nothing, however long the method waited otherwise it goes
on, and it submits only the payment that was confirmed. A replaced `submit` that answers without calling
the package's one leaves the outcome open: later calls for the payment are `submit-unknown`.

A prepare the device refuses and a payment whose gate failed are released before the error is thrown, inside a flow too. A
replaced prepare method that catches the error can ask for another payment, and the flow goes on with that one; a gate
asked again for the released payment is `send-cancelled`. The same holds for a `submit` asked again after wallet-api refused
the confirmation and the payment was released.

When two calls wait for the same payment, a replaced method that passes on copies, for `submit` of both the payment and the
signed transaction, counts as a step of the newer call. The same transaction can then be handed to wallet-api twice, which
broadcasts it at most once. Passing on the objects the method got avoids it.

`end()` ends every such call that has not started its submit, `prepare()`, `transactionConfirmation()` and `signAsync()`
included, and releases what the call had prepared or asked to confirm. The signed transaction lives in the call alone: once
that is over, ended or given up, the instance holds nothing of it, only whether and how the payment was submitted.

**What an error says about the payment.** An instance keeps, per `prepareId`, whether it ever handed a submit off and
what came of it, and every statement follows that record (`notSent`). "Nothing was sent" is said only while it never did.
After a submit wallet-api refused, the message is "wallet-api refused its submit". When wallet-api may have the payment
(an answer was lost or is still open, or the submit was accepted), a call that ends without a submit of its own is
`submit-unknown`, whatever ended it (`end()`, `cancel()`, a declined review or confirmation): ask `outcome(prepareId)` or
`submit` the same payment again, never prepare a new one. It is a `BitcoinSubmitError` with `prepared` and `signed` when
the call had the signed transaction, else a plain `WalletError` without them. Such a
payment is not released by itself either, and a refusal that proves nothing then (a 4xx without `retryable`, a refused
confirmation) is `submit-unknown` too.

"The payment was released" is said only when wallet-api confirmed a `cancel(prepareId)`. While it has not answered, or
when it refused (503 `SpendLockBusy`) or its answer was lost, the message is "The payment was cancelled here: nothing was
sent", and that the release is not confirmed: another `cancel(prepareId)` or a later payment ends it on wallet-api. The
call ends in either case, and `cancel()` itself rejects with wallet-api's error.

A payment belongs to one call. A later `confirmAndSubmit` or `transactionConfirmation` of it takes it over only before a
submit was handed off (the earlier call ends with `send-cancelled`, "A later call has the payment", records no success of
its gate and releases nothing, also when its gate rejects). After that the later
call asks for no confirmation, sends nothing and is `submit-unknown` ("Another call submits this payment"): the result of
the call that submits counts. `submit` itself sends the same payment again at any time, as before.

**Re-check before the signature.** The review and the passkey ceremony can take long, and the transaction can end or
change meanwhile. `send()`, `cancelPayment()` and `speedUp()` therefore copy the prepared transaction as `confirm` is
shown it (its `prepare` frozen) and use only that copy for the gate, the check below, the signature and the submit; the
caller's object is only compared with it. After the review (before any ceremony) and again right before the signature,
in the same tick, they refuse to sign:

- `send-cancelled` when the payment was released meanwhile (`cancel(prepareId)`, for example when the customer leaves
  the page during the review, the ceremony or the check); it is not released a second time;
- `prepare-changed` when the caller's `prepared.prepare` is no longer the one shown (same `prepareId`, `txid` and PSBT
  text; a PSBT that is no string counts as changed).

How long the review or the ceremony took is no reason to refuse. The code `prepare-expired` always stands for wallet-api's
own refusal (above), or for the end of the quote of an [OpenCryptoPay payment](#opencryptopay-on-bitcoin).

This re-check runs always, also without the option below. A refusal signs nothing (no key or signer sees the PSBT) and
releases the prepare shown for review on wallet-api, as a decline does. It adds no network call of its own.

**Check before the signature** (option `beforeSign`, a `BeforeSignCheck`, with a `signer` a `BeforeSignAccountCheck`). With it, the three flows also await the
caller's check after `confirm` and the passkey gate and before the re-check above. The check gets an object of its own
with the copied payment (its `prepare` frozen), so what it does to that object, also later, changes neither what is
signed nor what is confirmed again and submitted. It answers `true` while the payment may still be signed. `false` means the transaction has ended: it was confirmed,
replaced or cancelled meanwhile, its offer was withdrawn, or a wallet-api feature was switched off. Any other answer and
a throw refuse as well (fail closed): the prepare is released and `sign-check-refused` is thrown (a throw is its
`cause`). The check can only refuse. A check that never settles is the caller's responsibility: the package sets no
time limit, and nothing is signed while it waits; once the check settles, wallet-api's check and the re-check above still
run. `submit()` of a signed transaction
(a `BitcoinSubmitError` resubmitted after a lost answer) runs neither the re-check nor the check, so a kept payment is
always submitted again.

A failed `send()` must not be repeated: a new prepare spends other UTXOs and can pay twice. `submit` retries the
same `prepareId` on network errors, 408, 429 and 5xx (at most `submitAttempts` times, with backoff); wallet-api
answers a repeat with `alreadySubmitted: true`. When the outcome stays unknown, or the server answers with another
txid, it throws `BitcoinSubmitError` with code `submit-unknown`, carrying `prepared` and `signed`. Call
`send.submit(error.prepared, error.signed)` again on the same `BitcoinSend`, or look for `error.signed.txid` on
chain. For an answer without `retryable` (a wallet-api that does not send it, or a proxy): `submit-refused` (a 4xx,
nothing broadcast) is only reported while no attempt for that `prepareId` had an unknown outcome; the `BitcoinSend`
remembers lost answers per `prepareId`, so such a 4xx on a resume (e.g. 410 `PrepareExpired`) stays
`submit-unknown`. When resuming from a new instance, pass `send.submit(prepared, signed, { outcomeUnknown: true })`.
A refusal with `retryable` is wallet-api's stored outcome and is handled as the list below says.

**Passkey confirmation of a transaction** (wallet-api feature `transactionPasskeyConfirmation`, in
`src/config/environments/<env>.ts` of wallet-api; it is the only switch of this confirmation, and an app has no switch
of its own for it: it reads the feature from `features` of `GET /v1/wallet/config` (`isWalletFeatureEnabled`, an
absent switch counts as off); with the feature off nothing changes and no confirmation request is sent). With the option
`confirmTransaction` (a `TransactionConfirmer`), `send()`, `cancelPayment()` and `speedUp()` run that gate after
`confirm` said yes and before they sign (in `confirmSignSubmit`, their one confirmation point). Before it runs the gate,
`BitcoinSend` computes the txid of the checked PSBT on this device
(`bitcoinPsbtTxid`; another txid than the prepared one is `txid-mismatch`, released, nothing signed) and hands the gate
`{ blockchain, prepareId, txid }`. The gate is usually
`WalletApiAuth.transactionConfirmation(token, { blockchain, prepareId, txid }, credentialId)`:
`POST prepare/:prepareId/confirm/begin`, then one assertion of the session's passkey with user verification and without
the PRF extension: the authenticator evaluates no PRF, so a passkey without PRF confirms exactly like one with it, and
no PRF output exists to read, keep or send. Before the ceremony it checks that the begin names this `prepareId` and this `txid` and
that the challenge is 64 bytes whose last 32 bytes are `transactionConfirmationDigest(payment)`: SHA-256 of the UTF-8
text `dfx-wallet-transaction-confirmation:v1`, blockchain, lower-case `prepareId` and lower-case txid, joined by `\n`
(as wallet-api builds it). It also checks the `kind` of the answer: only `passkey`, or no `kind` (a wallet-api that
does not send it), is confirmed; `password` or any other kind is refused. Otherwise it is `confirmation-mismatch`, no
ceremony runs, and `BitcoinSend` releases the payment. `credentialId` is required: the passkey that opened the session (`WalletApiAuthResult.credentialId`, base64url);
without it `transactionConfirmation` is `credential-required` before anything is sent. Its answer goes with every
attempt of `submit` as `confirmation`. A gate answers `undefined` when wallet-api has the feature off (the gate reads
`features` of the config; one that cannot read it rejects): the payment is then signed and submitted as without a
gate, with no confirmation. There is no confirmation of the device alone. When wallet-api's feature is switched off
after the gate read it as on, the begin answers 403 `WalletFeatureDisabled`: `transactionConfirmation` fails closed
with `confirmation-unavailable` (the refusal as `cause`), no ceremony runs, the payment is released and nothing is
signed; the app shows the error and reads the config again for the next payment. The opposite case is not caught on
this device: when the gate reads the feature as off (a stale, forged or faulty config; an absent switch counts as off)
while wallet-api has it on, `BitcoinSend` signs without a ceremony and submits, and only wallet-api's submit check
stops the payment (403 `TransactionConfirmationRequired`, `submit-refused`, the payment is released, nothing is
queued). The app's reading of the config decides whether a ceremony is asked; wallet-api's check at submit is the only
enforcement. A rejected gate releases the
prepared payment and signs nothing (409 `PaymentUnresolved` of the begin signs nothing either, but keeps it prepared). With a gate, `sign` and `signAsync` sign only a
payment whose gate succeeded on the same instance, once per success: same `prepareId`, and the prepared `txid` and the
txid of the PSBT they are handed are both the confirmed one. They read the PSBT once and sign (or hand the signer)
exactly those bytes, so a `prepared` object whose PSBT changed after the gate is `confirmation-required` before any key
or signer sees it. Every other signature is `confirmation-required`, also while the gate still runs: a success that comes only after `signAsync` was called does not count for that call, also when the one it saw was used meanwhile. `cancel()` drops an unused success. A run of the gate whose
payment is released while it runs (`cancel()` while the passkey dialog is open, or a later run for the same payment
that rejects and releases it), or that a later run for the same payment replaced, records no success when it resolves:
its `transactionConfirmation()` throws `send-cancelled` and nothing is signed. A run that was replaced releases nothing
when it rejects, and the success of the later one stays. A new run also voids an earlier unused
success of the same payment. Another flow that signs a prepared payment (for example a speed-up) calls the gate with one line,
`const confirmation = await send.transactionConfirmation(prepared)`, then `const signed = await send.signAsync(prepared)`
(it asks wallet-api first whether the payment can still be sent) and
`send.submit(prepared, signed, confirmation ? { confirmation } : undefined)`. `BitcoinSubmitError.confirmation` keeps the
confirmation: `send.submit(error.prepared, error.signed, { confirmation: error.confirmation })` resubmits the same signed
payment without a second ceremony. A confirmation lives shorter than the payment, and only wallet-api says whether it
still counts: when it answers `TransactionConfirmationInvalid` (nothing queued), the flows run the gate once more for the
signed payment and submit it again, with `keys` as with a `signer`. The customer is therefore asked twice only after
such a refusal. Declined, failed or refused again, the payment is kept, as described under
[Hardware wallets](#hardware-wallets) ("Second confirmation"). `TransactionConfirmationRequired` (nothing queued)
releases the prepared payment when the instance has a gate or the submit carried a confirmation, and so does
`TransactionConfirmationInvalid` for a submit that carried a confirmation on an instance without a gate; without either a
`BitcoinSend` keeps it, as for every other final refusal. After an
attempt with an unknown outcome for the same `prepareId` (a lost answer, or `{ outcomeUnknown: true }`), these two
refusals prove nothing: the earlier attempt may still reach wallet-api's queue and has used the confirmation up. Then
`submit` throws `submit-unknown` with `refusal`, releases nothing, and the app asks `send.outcome(prepareId)` (409
`PaymentNotSubmitted`: nothing was sent) instead of telling the customer that nothing was sent.
The ceremony is the same for a PRF session and a password session: it asks no password and opens no secret.
`BitcoinSend` with a hardware `signer` runs the same gate before `signPsbt`, and `MultisigSend` before its first signer
([Multisig wallets of own keys](#multisig-wallets-of-own-keys)). An Ultra payment co-signed by DFX has no class of its
own here: its client confirms after the review with
`WalletApiAuth.transactionConfirmation(token, { blockchain, prepareId: preparedId, txid: bitcoinPsbtTxid(psbt) }, credentialId)`,
where `psbt` is the PSBT it checked, and passes the answer as `confirmation` to `WalletApi.ultraSubmit`, which wallet-api
checks like a Bitcoin submit. A Spark or Lightning send is confirmed the same way through the `confirmTransaction` of
`SparkDeviceSession`, before the device signs its package
([Passkey confirmation of a Spark send](#passkey-confirmation-of-a-spark-send)).
`SparkDeviceSession` answers wallet-api's sign requests by itself (`decideSignRequest`,
`src/spark/device/spark-sign-policy.ts`), within the job wallet-api names (`session`, `claim`, `receive`, `send`,
`address`), and asks for no confirmation of their own. None of them pays anyone without the user's confirmation: in the
job of a send the user has not confirmed yet the device answers only public keys and the renewal of a leaf, which stays
with the wallet's own key, and `signFrost` signs only hashes the device computed itself. Every method with its jobs and
checks is in [What the device signs](#what-the-device-signs).
`LoginAutoSigner` signs the DFX login text only and moves no value.

wallet-api owns the life cycle of a payment (its `docs/payment-lifecycle.md`): it stores every submitted payment with
its status, refuses a second payment while one is unresolved, and answers every refusal with a message for the user
and whether a retry can succeed. The client shows what wallet-api answers and keeps no payment state of its own:

- Every refusal with a code that `account`, `prepare` and `submit` raise themselves (wallet-api's catalog) is an
  `ApiException` with `userMessage` and `retryable` (and `prepareId` for 409 `PaymentUnresolved`); codes of every
  route (`BadRequest`, `PayloadTooLarge`, `SessionRequired`, `SessionInvalid`, `WalletFamilyDisabled`) come without
  them; `walletApiRefusal(error)` of `@dfx.swiss/core` reads it as `{ statusCode, code, userMessage, retryable,
prepareId? }`. Show `userMessage`, never the code (`message` stays the code), and offer a retry only when
  `retryable` is true. The one exception: a `BitcoinSubmitError` `submit-unknown` whose `refusal` is
  `TransactionConfirmationRequired` or `TransactionConfirmationInvalid` (below): its `userMessage` says that nothing
  was sent, which is not known then, so it is not shown; the error's own message says the outcome is unknown. A refusal without `userMessage` and `retryable` has a code outside the catalog, or comes from a
  wallet-api that does not send them yet; nothing about a retry is known then (show a generic message).
- An answer to a submit whose body names another `statusCode` than its HTTP status (`ApiException.statusConflict`)
  proves nothing, also with `retryable` false: `submit-unknown` without `refusal`, and `submit` does not repeat it by
  itself. The payments of a multisig wallet and `EvmSend` do the same.
- `submit` takes a final refusal (`retryable` false) as wallet-api's stored outcome of the `prepareId`:
  `BitcoinSubmitError` with code `submit-refused` and `refusal`, also after a lost answer, and a final 5xx such as 502
  `BroadcastFailed` is not retried. Exception: `TransactionConfirmationRequired` and `TransactionConfirmationInvalid`
  after a lost answer for the same `prepareId` are `submit-unknown` with `refusal` (the earlier attempt may have been
  queued and used the confirmation up), and nothing is released; ask `outcome(prepareId)`. A retryable refusal on a status the loop retries (408, 429, 5xx, for example 503
  `SpendLockBusy`) is retried. Any other retryable refusal (409 `PaymentUnresolved`) says nothing about an earlier
  attempt of the same payment: `submit-refused` when no attempt had an unknown outcome, else `submit-unknown`, each
  with `refusal`.
- `prepare` (and so `send()`) answers 409 `PaymentUnresolved` while another payment of the wallet is `queued`; that
  covers the bank sale too. The amount rule is wallet-api's: an amount of 0 is sent and refused there with
  `AmountInvalid` and its user message; only what is no whole number of sats at all (negative, fractional) is refused
  on the device.
- `outcome(prepareId)` reads the stored outcome of a payment by its id alone (after a reload, a new login, or a lost
  answer); 409 `PaymentNotSubmitted` means wallet-api never received it and nothing was sent, and wallet-api ends the
  prepared payment with that answer (a later submit of it answers 410), so start a new payment. A payment this device
  still holds signed is submitted again instead.
- `receiveAccount()` derives the first `RECEIVE_ADDRESS_COUNT` (50) receive addresses on this device and lets
  wallet-api run the gap-limit scan: the answer names `receiveIndex`, `receiveAddress`, `receiveAddressReused`,
  `unresolvedPayment` and `outgoing`. wallet-api watches only the addresses the gap limit needs and never gets a key.

```typescript
import { DfxApiClient } from '@dfx.swiss/core';
import { BitcoinSend, BitcoinSubmitError, PasskeyCeremonies, WalletApiAuth } from '@dfx.swiss/wallet';

const api = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1' });
const auth = new WalletApiAuth({ api: api.wallet, ceremonies: new PasskeyCeremonies('stg'), env: 'stg' });
const { token, keys, state } = await auth.login(); // or auth.register()
if (state !== 'unlocked' || !keys) throw new Error(state);

const send = new BitcoinSend({ api: api.wallet, keys, token }); // Bitcoin (mainnet) on STG
const own = [keys.bitcoinAddress(0, 0).address];
try {
  const { txid } = await send.send(
    {
      addresses: own,
      changeAddress: keys.bitcoinAddress(1, 0).address,
      destination,
      amount: 10_000,
      feeRate: 'normal',
    },
    (prepared) => confirmOnScreen(prepared.summary), // shows destination, amount and summary.fee
  );
} catch (error) {
  // Signed already: keep error.prepared / error.signed and resubmit later, never call send() again.
  if (error instanceof BitcoinSubmitError) await send.submit(error.prepared, error.signed);
  else throw error;
}
```

### OpenCryptoPay on Bitcoin

wallet-api's feature `openCryptoPay` (its only switch) pays an OpenCryptoPay link with a method the link offers and the
wallet serves (`WalletApi.openCryptoPayCreate`, `openCryptoPayPayment`, `openCryptoPaySelect`, `openCryptoPayRenew`).
A payment over Lightning names a lookup (`payment.lightning.lookupId`) and is the Spark send of
[Scan to pay](#scan-to-pay), its direct check included. A payment on Bitcoin on-chain is a `BitcoinSend` over the
payment's own prepare and submit:

```typescript
const send = new BitcoinSend({ api: openCryptoPaySendApi(api.wallet, payment), keys, token, confirmTransaction });
await send.send(openCryptoPaySendParams(payment, { addresses, changeAddress, feeRate: 'normal' }), confirmOnScreen);
```

- The device signs only a transaction that pays `payment.bitcoin.address` exactly `payment.bitcoin.amountSats`, the amount
  of the chosen method, and otherwise only the own change address, with every check of an ordinary payment. A send of
  another address or amount than the payment's is `open-crypto-pay-mismatch`.
- A new transaction is prepared only for a payment that is `ready` with a valid quote, `outcomeUnknown` false and no
  `txid`; anything else is `open-crypto-pay-not-ready`, whatever its `status` says. A signed transaction can always be
  submitted again.
- The merchant's quote ends, although a prepared payment has no time limit of its own: from the quote's end on, by the
  clock of the device, no confirmation is asked for and nothing is signed (`prepare-expired`). The device looks before the
  gate, and before and after wallet-api's check, also when that check got no answer.
- An answer that names another payment is refused before the review and its prepared transaction released
  (`open-crypto-pay-mismatch`). As the answer to a submit it leaves the outcome unknown (`submit-unknown`).
- The transaction of a payment cannot be replaced: a prepared one whose `rbf` is not false, or that signals BIP 125 in an
  input, is refused before the review and released (`open-crypto-pay-mismatch`).
- wallet-api answers `prepare` and `submit` with 410 `OpenCryptoPayExpired` already in the last 15 seconds of the quote,
  and `prepare` with 409 `OpenCryptoPayMethodUnavailable` for a provider that asks for more than 1000 sat/vB. A payment
  that ends `failed` with `amountChanged` is renewed; the user confirms its new amount.
- The provider of the link broadcasts the transaction. A successful submit means that wallet-api stored it (`queued`),
  not that it is paid: `openCryptoPayPayment` says how the payment ends. `outcome()` is refused for the same reason.
- The class rates of `fees()` are never below the provider's minimum (`minFeeRateSatPerVb`); a minimum that is no rate up
  to 1000 sat/vB is `open-crypto-pay-mismatch`.
- While `outcomeUnknown` is true, start no other payment. From `recoverableAt` on the coins can be taken back:
  wallet-api names one hour after the last hand-over while the outcome is unknown, and 14 days after it once the provider
  accepted the payment. The app shows that time and computes none itself.
- The coins are taken back with `cancelPayment(payment.bitcoin.txid, confirm)` of a `BitcoinSend` over
  `openCryptoPayRecoveryApi(api.wallet, payment, { changeAddress, feeRate })`: one output, to that address of this
  wallet. It spends the same coins as the payment, so only one of the two can ever be in a block. It is checked as a
  cancellation (`cancel-mismatch`), and never signed on wallet-api's word alone: `originalTransaction` must be there, hash
  to the payment's txid, be signed by this wallet and spend exactly the coins of the recovery, and `originalFee` must be
  the fee it proves. The payment comes to `confirm` as `prepared.replaced`.
- The fee of a recovery is at least what replaces the payment (its fee plus 0.1 sat/vB for the recovery's own size, at a
  higher rate) and at most the highest of that, the asked rate for its size, as for a speed-up, and one satoshi above the
  payment's rate, as wallet-api prices it. The asked rate is `feeRateSatPerVb`, or the `fees()` rate of `feeRate`
  (`normal` without one, read alongside the prepare), and never above 1000 sat/vB. `maxFee` of `cancelPayment` caps it
  further. A recovery whose asked rate `BitcoinSend` does not know is refused (`cancel-mismatch`) and released.
- After a reload the app finds the payment again in the account answer: `unfinishedOpenCryptoPayIds(account)` of
  `@dfx.swiss/core` lists the ids of the payments still being sent, oldest first by `createdAt` (`openCryptoPayId` of
  `unresolvedPayment` and `outgoing[]`), and the 409 `PaymentUnresolved` that holds back another payment names one
  (`walletApiRefusal(error)?.openCryptoPayId`). `openCryptoPayPayment(id)` then gives its status and `recoverableAt`. A
  payment the provider accepted is found by the `openCryptoPayId` of its row in `outgoing[]`.
- Read `lightning.lookupId` from every answer: once a Spark send of the payment is signed it names the lookup of that
  send, which a renewal of the lookup changes, also while Bitcoin is the chosen method. An offer that names no payment of
  the provider has Lightning not `available` (`providerUnavailable`). On `loc` the method `Bitcoin:BTC` names the network
  `BitcoinRegtest` and the asset `BitcoinRegtest:BTC`.
- It is the same for a PRF account, a password account and an e-mail account: the session's keys sign, and the gate of
  the account confirms.

**Accepted limits.** The device cannot compare address and amount with the DFX API, unlike the invoice of a Lightning
payment: wallet-api's word is what is shown and signed. That neither the mempool nor a block has a payment whose coins are
taken back is wallet-api's word too, and so are the class rates of `fees()` up to 1000 sat/vB. A recovery is compared with
`payment.bitcoin.txid` of wallet-api's answer, not with a txid the device stored: which of the transactions this wallet
signed counts as the payment stays wallet-api's word. No coins can leave the wallet this way, and the fee stays bounded. A
device account (hardware wallet) cannot pay this way yet, since the routes take addresses and no wallet of the list.

### Swap through DFX

wallet-api's feature `dfxSwap` (its only switch) marks the payment of a swap's deposit with the order it pays, so the
wallet shows one swap and not a payment to a third party. `WalletApi.swapAssets()` (public) lists what can be swapped.
The app creates the order at the DFX API and pays its deposit as any other payment, with `swap` in the request:

```typescript
const swap = { orderUid: order.uid, targetAssetId: 'Spark:BTC', targetAmount: '0.00098' }; // DFX's estimate
await send.send({ addresses, changeAddress, destination, amount, swap }, confirmOnScreen); // BitcoinSend
await spark.send({ destination, scanned, amountSats, swap }, confirmOnScreen); // SparkDeviceSession
```

- It changes nothing the device checks, confirms or signs, needs no key, and is the same for a PRF session and a
  password session.
- wallet-api answers it as `swap` of a Bitcoin payment (a speed-up carries the same) and as `dfxSwap` of a Spark send,
  whose own `swap` is the leaf swap. The record of an unsigned Spark send keeps it, so a send taken up again names it.
- An unsigned Spark send that already holds the invoice is taken up only when it pays the same swap (all three fields),
  or none like the new payment. Otherwise `send` ends with 409 `SparkInvoiceSendOpen` and its `sendId`, and the open
  send stays as it is: continue that payment, or decline it (`declineSend`) and start again. An expired one no longer
  holds the invoice, so the payment is created anew.
- While `dfxSwap` is off, wallet-api names no swap of a send. A payment without a swap then takes up an open send only
  when this device's record of that send names none (every record, when an earlier version left several of one request id
  in different cases); without a record it ends with the same 409.
- A request id stays with its swap, or with none, as with its destination and amount ("One payment intent, one send"):
  naming it again without the swap, with another one or with an added one ends with `spark-send-mismatch`. The request
  is copied field by field when `send` is called (getters included); later changes of the caller's objects are neither
  posted nor stored.
- `swapAssets()` leaves out a source or a target whose `payment` or `login` this version does not know, so a newer
  wallet-api can add one (`knownWalletSwapAssets`).
- wallet-api refuses an invalid swap, one next to a `sale` or one on a Bitcoin test network with 400 `SwapInvalid`, and
  every swap with 403 `WalletFeatureDisabled` while the feature is off. Nothing was signed then.

### Sign-in without a click

`login()` asks the passkey only inside a user activation of the page and throws `user-activation-missing` without one.
A page that starts the sign-in by itself, for example when it opens, asks for it explicitly:

```typescript
await auth.login(undefined, { withoutUserActivation: true });
```

The browser then decides alone whether its prompt needs a click. One that refuses rejects with `NotAllowedError`, the
same error as for a prompt the user dismissed, so the page cannot tell the two apart and offers a button that calls
`login()` again. Only the sign-in has this option: `register()` and the confirmations of a payment take none. It is
the same for a PRF account and a password account.

### Passkey confirmation of a Spark send

wallet-api's feature `transactionPasskeyConfirmation` (its only switch) confirms every transaction with the passkey: a
Bitcoin or Ultra payment through `BitcoinSend`'s `confirmTransaction` (above), and a Spark or Lightning send through
`SparkDeviceSession`'s `confirmTransaction`, built by `WalletApiAuth.sparkSendConfirmer` for the passkey of the session
(the same ceremony for a PRF and a password session). An e-mail account has no passkey: its session gets
`EmailPasswordWallet.sparkSendConfirmer` (or `emailSparkSendConfirmer`), which confirms exactly like the e-mail
confirmation of a Bitcoin payment: the begin of the send must be of `kind` `password` with the `keyParameters` of the
account's Ed25519 key, the click asks the wallet password, which is checked on the device, and its key signs the
challenge bound to the send (`{ challengeId, signature }`). wallet-api enforces it: while the feature is on it takes the
user's confirmation of a prepared send (`POST spark/send/:id/confirm`) only with a fresh confirmation of the account's
kind for exactly that send, and it stores no signature of a package whose amount and fee were not confirmed that way.

```typescript
import { SparkDeviceSession } from '@dfx.swiss/wallet';

const confirmTransaction = auth.sparkSendConfirmer(token, credentialId); // WalletApiAuth of the login
const spark = new SparkDeviceSession({ enabled, api: api.wallet, token, accountId, network, env, confirmTransaction });

await spark.send(request, (prepared, approval) => {
  showReview(prepared, { passkey: approval.passkeyRequired });
  return new Promise<boolean>((resolve) => {
    confirmButton.onclick = () => {
      approval.approve(); // FIRST statement of the click handler, nothing awaited before it: opens the passkey prompt
      resolve(true);
    };
    declineButton.onclick = () => resolve(false);
  });
});
```

- **Bound to what is shown.** Before `confirm` is called the gate fetches `POST spark/send/:id/confirm/begin` and checks
  it before any ceremony (`checkSparkSendConfirmationChallenge`): `kind` `passkey` (or none), this send, and a challenge
  of 64 bytes whose last 32 are `sparkSendConfirmationDigest` of the send the device shows: SHA-256 of
  `dfx-wallet-spark-send-confirmation:v1`, the send id, the request id, the destination as stored, the amount, the fee
  and the sats of a leaf swap, one per line. 403 `WalletFeatureDisabled` means no passkey is asked
  (`approval.passkeyRequired` false).
- **The prompt starts in the click.** `approval.approve()` is synchronous: when it returns, `navigator.credentials.get`
  has been called (`PasskeyCeremonies.assert`, which checks the page's user activation), unless the challenge has run
  out: then no prompt opens and the send ends unsigned with `passkey-challenge-expired`. A `true` without the call
  while `passkeyRequired` ends with `passkey-not-started`; a prompt that gives nothing with `PasskeyDeclinedError`.
  While the confirm step is open the challenge is fetched again every 240 s (`SPARK_CONFIRMATION_REFRESH_MS`); a
  challenge lives 300 s (`SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS`) and opens one prompt. For a send of a scanned link
  the same call then starts the direct check ([Scan to pay](#scan-to-pay)), also when no prompt opens or no passkey is
  asked: call it in every click.
- **No package is signed before wallet-api took the confirmation.** (The renewal of a leaf, which moves nothing, needs
  none: [Renewal rule](#renewal-rule).) The order is: prepared and checked -> challenge ->
  `confirm` with `approve()` in the click -> the authenticator answers -> `POST spark/send/:id/confirm` with
  `{ confirmation }` (also without one while the feature is off) -> the key signs -> `POST spark/send/:id/signature`.
  400 `TransactionConfirmationInvalid` (another passkey, a used challenge, another send, a fee that changed) and every
  other refusal of the confirmation end the send unsigned and refused. 403 `TransactionConfirmationRequired` of the
  confirmation (no gate, or the feature was switched on meanwhile) ends it with `SparkConfirmationRestartError`
  (`transaction-confirmation-restart`): nothing was signed, and the app starts the payment again as a new intent. Once
  the signed package has been posted, no refusal is trusted to say that wallet-api stored nothing: a 403, a 413
  `SparkAnswerTooLarge`, a 410 and every other refusal or a lost answer leave the send to be followed only. Its leaves
  count as given away, the signed mark of the payment holds, nothing is renewed, refused or started anew, and the
  passkey is never asked after a signature.
- **One assertion per confirmation.** While the feature is on, a renewed package is confirmed again with a fresh
  challenge, also with the same amount and fee. The package that follows a confirmed leaf swap with exactly the
  confirmed amount and fee is signed without a second question: wallet-api took that confirmation with the swap.
- **E-mail accounts** (begin `kind` `password`) are refused by the passkey gate (`confirmation-mismatch`); their
  session confirms with `emailSparkSendConfirmer` (`EmailPasswordWallet.sparkSendConfirmer`) instead, with the wallet
  password, as described above.

`PasskeyAuth`, `DfxApiClient.passkey` and `DfxApiClient.walletData` still work against the backend routes, which are
being removed; they are deprecated.

## EVM transactions

`signEvmTransaction` signs a prepared transaction on the device, after the device found in it exactly what the user
confirmed. It is synchronous and opens no connection; an app pays with [`EvmSend`](#evm-send-flow), which calls it.
`checkEvmTransaction` runs the same check without a key and returns what the transaction does, for the confirmation
screen.

```typescript
import { checkEvmTransaction, signEvmTransaction } from '@dfx.swiss/wallet';

// What the user confirmed: base units and wei as bigint or decimal text.
const intent = {
  action: 'transfer',
  chainId: 1,
  from: keys.evm(0).address,
  asset: { token: '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB' }, // or 'native'
  recipient: '0x3535353535353535353535353535353535353535',
  amount: 5_000_000_000_000_000_000n,
  maxFee: 3_000_000_000_000_000n,
} as const;
// The unsigned transaction as a server prepared it: every number a JSON-RPC quantity.
const prepared = {
  type: '0x2',
  chainId: '0x1',
  from: intent.from,
  nonce: '0x9',
  to: '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB',
  value: '0x0',
  data: '0xa9059cbb…',
  gasLimit: '0xfde8',
  maxFeePerGas: '0x6fc23ac00',
  maxPriorityFeePerGas: '0x3b9aca00',
} as const;

const summary = checkEvmTransaction(intent, prepared); // call, recipient, amount, token, maxFee, signingHash
const { rawTransaction, hash, from } = signEvmTransaction(keys, { intent, prepared });

// While that payment is pending: the same one with a higher fee, or a cancel. Both are prepared and signed as above.
const replacedNonce = summary.nonce;
const speedUp = { ...intent, action: 'speedUp', replacedNonce, maxFee: 4_000_000_000_000_000n } as const;
const cancel = { action: 'cancel', chainId: 1, from, replacedNonce, maxFee: 1_000_000_000_000_000n } as const;
```

- **Networks.** `EVM_NETWORKS`: Ethereum (1), BNB Smart Chain (56), Polygon (137), Arbitrum One (42161), Optimism (10)
  and Base (8453). All of them take EIP-1559 (type 2). BNB Smart Chain also takes legacy transactions with EIP-155 (type
  `0x0`): its base fee is zero and its nodes quote one gas price.
- **Environments.** `prd` signs for these mainnets only, `dev`, `stg` and `loc` only for `EVM_SIMULATED_NETWORKS`: the
  chains of wallet-api's simulator, whose chain id is 900000000 plus that of the mainnet. Each refuses the chains of the
  other (`evm-unsupported-chain`), and since the chain id is signed, no mainnet takes a transaction of a simulated
  chain. The app names the environment it was built for as `env` (`checkEvmTransaction(intent, prepared, { env })`,
  `signEvmTransaction(keys, { intent, prepared, env })`); without it, it is `prd`. No server answer decides it.
- **Tokens.** `EVM_TOKENS` pins the ERC-20 contracts per network, generated by `scripts/evm/tokens.mjs` from the DFX
  asset list; the file names the state of the list. A token that is not pinned is not signed. On the simulated chains
  the tokens have the same contracts (`EVM_SIMULATED_TOKENS`).
- **Allowed transactions.** A native transfer (no call data) and ERC-20 `transfer(address,uint256)` of a pinned token,
  each also as a speed-up, a cancel, and the calls of [the exchange and of savings](#exchange-and-savings). The device
  decodes the call data itself. The list is a constant of the package
  (`src/evm/evm-calls.ts`); neither a server answer nor a caller adds to it. No function of the public API, which is
  what the package root exports, signs an arbitrary hash, message, typed data or call data with an EVM key; the only
  message it signs is the DFX login text (`LoginAutoSigner`). That is a rule for the use of the package, not a boundary
  against other code in the same app: a deep import of `dist/*` reaches the internal functions.
- **Speed up and cancel.** Of two transactions of a sender with the same nonce the network takes one. Both intents
  therefore name the nonce of the transaction they replace, and the device refuses every other one: a wrong server
  answer cannot turn a replacement into a second payment. `speedUp` has the fields and the checks of `transfer`; a
  `transfer` that names a `replacedNonce` is refused (`evm-unexpected-field`). `cancel` accepts only a native transfer of
  zero from the sender to itself without call data. The app keeps the confirmed intent and `nonce` of the summary with
  every payment it signs and builds the replacement from them, never from a server answer: the package stores nothing
  and cannot tell what the first payment was. Whether the new fee is high enough for the network to take the
  replacement is not checked.
- **Prepared fields.** Every number is `0x` and lower-case hex digits without leading zeros, `0x0` for zero. Addresses
  are lower case or carry the right EIP-55 checksum. `from` names the sender the nonce was read for. `accessList` is
  absent or empty. The nonce is at most 2^64-2 (EIP-2681), and `data` has at most 1,028 bytes before it is decoded.
- **Reading.** Every field the package knows is read exactly once, from the given object itself: a getter, an inherited
  or a hidden property counts like any other, and an object that answers differently later changes nothing. A known field
  that does not belong to the action or type is refused, in the intent as well: a `cancel` with a `recipient`, for
  example. A field the package does not know, such as a misspelt `accountIndex`, is refused when it is an own enumerable
  property with a text as its name and a value other than `undefined`; an inherited or hidden one and one named by a
  symbol are not looked for, and nothing reads them. An object whose getter or proxy throws is `evm-unreadable-input`,
  without the error it threw.
- **Fee.** Gas limit times `maxFeePerGas` (`gasPrice` of a legacy transaction) must not exceed `maxFee`. Optimism and
  Base charge the L1 data fee on top of it, outside the fields of the transaction: the device cannot bound that part,
  and the confirmed `maxFee` does not contain it.
- **Recipient.** The device cannot tell whether an address is a contract: that takes a network call. A native transfer
  to a contract is therefore signed like any other. Only the zero address, the pinned token contracts and the two
  savings contracts of [the exchange and of savings](#exchange-and-savings) are refused as recipients: tokens sent to a
  savings contract are lost, not saved.
- **Wallets.** The seed of a passkey (PRF) session, of a password session and of an e-mail account sign alike, and so
  does the ring of an opened imported seed: each is a `KeyRing`, whose EVM accounts are `m/44'/60'/0'/0/i`. An imported
  private key is a Bitcoin WIF key without a ring, and hardware wallets sign Bitcoin only.

A refusal is a `WalletError` with one of these codes; its message shows neither an unchecked value nor the name of an
unknown field. A replacement is a `speedUp`, `speedUpExchange`, `speedUpSavings` or `cancel`, and a step is one of
[the exchange or of savings](#exchange-and-savings):

| Code                         | Refused                                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `evm-invalid-intent`         | no intent, an unknown action or asset, an invalid number, a payment of zero; a gate payment whose `network`, `prepareId` or `signingHash` is no text |
| `evm-unreadable-input`       | an object whose getter or proxy throws                                                                                                               |
| `evm-missing-replaced-nonce` | a replacement that does not name the nonce it replaces                                                                                               |
| `evm-unsupported-chain`      | a chain id that is none of the environment                                                                                                           |
| `evm-invalid-address`        | a malformed address or a wrong EIP-55 checksum                                                                                                       |
| `evm-invalid-recipient`      | the zero address, a pinned token contract or a savings contract as recipient                                                                         |
| `evm-unsupported-type`       | no transaction, or a type other than `0x0` and `0x2` (access list, blob, …)                                                                          |
| `evm-type-not-allowed`       | a legacy transaction on a network that takes EIP-1559 only                                                                                           |
| `evm-unexpected-field`       | a field the device does not know for this action or transaction type                                                                                 |
| `evm-access-list`            | an access list that is not empty                                                                                                                     |
| `evm-wrong-chain`            | another chain id than the confirmed one                                                                                                              |
| `evm-wrong-sender`           | another sender than the confirmed one, or a sender the key does not belong to                                                                        |
| `evm-missing-nonce`          | no nonce                                                                                                                                             |
| `evm-wrong-nonce`            | a replacement with another nonce than the one it replaces                                                                                            |
| `evm-contract-creation`      | no `to`                                                                                                                                              |
| `evm-invalid-quantity`       | a missing number, another spelling, or a value out of range                                                                                          |
| `evm-invalid-gas-limit`      | a gas limit below 21,000 or above 2^24                                                                                                               |
| `evm-priority-fee-too-high`  | `maxPriorityFeePerGas` above `maxFeePerGas`                                                                                                          |
| `evm-fee-too-high`           | a possible fee above the confirmed maximum                                                                                                           |
| `evm-invalid-call-data`      | `data` that is not lower-case hex of whole bytes, or longer than 1,028 bytes                                                                         |
| `evm-unexpected-call-data`   | call data on a native transfer or a cancel                                                                                                           |
| `evm-contract-not-pinned`    | a token or contract that is not pinned on this network                                                                                               |
| `evm-wrong-contract`         | another contract than the confirmed token or the one of the confirmed step                                                                           |
| `evm-unknown-call`           | a function that is not on the list, or not the one of the confirmed step                                                                             |
| `evm-call-data-length`       | short or trailing call data                                                                                                                          |
| `evm-dirty-address`          | bytes in the padding of an address argument                                                                                                          |
| `evm-unexpected-value`       | native coins on a contract call: a token transfer or a step                                                                                          |
| `evm-wrong-recipient`        | another recipient than the confirmed one; a cancel that is not to the sender                                                                         |
| `evm-wrong-amount`           | another amount than the confirmed one; a cancel with a value                                                                                         |
| `evm-signature-invalid`      | a signature that names another sender than the confirmed one: no bytes leave                                                                         |

A wiped ring fails with `keyring-wiped`. An `accountIndex` that is no number, `null` included, fails with
`evm-invalid-intent`; a number that is no index below 2^31 fails with `invalid-derivation-path` when it is signed. The
signature is deterministic (RFC 6979) with a low s, and the signer recovers the sender from the signed bytes before it
returns them.
`scripts/evm/vectors.mjs` generates the test vectors with ethers and viem.

### Exchange and savings

The native exchange between ZCHF, FPS and WFPS and the dEURO savings, on Ethereum only (outside `prd` on the simulated
one). The same two functions check and sign their contract calls. Whether they are offered decides wallet-api
(`features.dEUROFrankencoin` of `GET /v1/wallet/config`); the package has no switch.

```typescript
import { checkEvmTransaction, signEvmTransaction } from '@dfx.swiss/wallet';

const exchange = {
  action: 'exchange',
  chainId: 1,
  from: keys.evm(0).address,
  route: 'zchfToFps',
  step: 'invest',
  amount: 1_000_000_000_000_000_000_000n, // what is paid in, from the quote the user confirmed
  minimum: 700_000_000_000_000_000n, // the least result, from the same quote
  maxFee: 6_000_000_000_000_000n,
} as const;
const { call, amount, token, minimum } = checkEvmTransaction(exchange, prepared);
const signed = signEvmTransaction(keys, { intent: exchange, prepared });

const savings = {
  action: 'savings',
  chainId: 1,
  from: keys.evm(0).address,
  version: 'v3',
  step: 'withdraw',
  amount: 5_000_000_000_000_000_000n, // EVM_WITHDRAW_ALL for everything
  maxFee: 6_000_000_000_000_000n,
} as const;
```

| Intent       | Steps, one transaction each                                                             |
| ------------ | --------------------------------------------------------------------------------------- |
| `zchfToFps`  | `approve` (ZCHF for Equity), `invest`                                                   |
| `fpsToZchf`  | `redeem`                                                                                |
| `fpsToWfps`  | `approve` (FPS for WFPS), `wrap`                                                        |
| `wfpsToFps`  | `unwrap`                                                                                |
| `wfpsToZchf` | `unwrap`, `redeem`                                                                      |
| savings `v3` | `approve` (dEURO for V3), `save`, `withdraw`, `collect`, `refresh`, `claim`             |
| savings `v2` | `withdraw`, `collect`: nothing is paid into the former contract, approved or reinvested |

- **What is bound.** A step is exactly one contract and one function. The transaction must have the confirmed amount and,
  for `invest` and `redeem`, the confirmed minimum: a lower one is refused, and so is a higher one. Money goes to the
  signing address only.
- **The app** takes `route`, `amount` and `minimum` from the quote it showed and keeps them for every step. It never takes
  them from the answer that prepares the transaction: then nothing would be checked. A new quote needs a new
  confirmation.
- **Approvals** name the one contract of the step and exactly the amount of the call they are for. From 2^255 on they are
  refused, because ZCHF and FPS treat such an allowance as unlimited.
- **Withdrawing everything** is the step `withdraw` with `EVM_WITHDRAW_ALL` (2^192-1). The confirmation screen must say
  so. `collect` withdraws interest as a fixed amount and refuses this one. `refresh` and `claim` take no amount.
- **Speed up and cancel.** `speedUpExchange` and `speedUpSavings` have the fields of the step and `replacedNonce`; a
  `cancel` fits every step.

They are refused with the codes above and these:

| Code                     | Refused                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------ |
| `evm-invalid-intent`     | also: no such step of the route or contract; a minimum of zero; unequal FPS and WFPS |
| `evm-unexpected-field`   | also: a field of the intent that does not belong to the step                         |
| `evm-wrong-minimum`      | another minimum than the confirmed one                                               |
| `evm-wrong-spender`      | an approval for another contract                                                     |
| `evm-unlimited-approval` | an approval from 2^255 on, also a confirmed one                                      |

`EVM_CALLS` in `src/evm/evm-calls.ts` has the same calls by the same names as `ALLOWED_CALLS` in
`src/deuro-frankencoin/allow-list.ts` of DFXswiss/wallet-api. A change of one list needs the same change of the other.

### EVM destination

`readEvmDestination` reads a scanned, pasted or typed text on the device, without any connection. `bindEvmDestination`
does the same and requires wallet-api's answer about the text (`POST /v1/wallet/destination`) to name the same
recipient, chain, asset and amount. The app builds the payment from the result, never from the answer.

```typescript
import { bindEvmDestination, readEvmDestination } from '@dfx.swiss/wallet';

readEvmDestination('0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359');
// { kind: 'address', recipient: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359' }

const text =
  'ethereum:0xB58E61C3098d85632Df34EecfB899A1Ed80921cB@1/transfer?address=0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359&uint256=1.5e18';
const destination = bindEvmDestination(text, {
  kind: 'evmAddress',
  family: 'evm',
  normalized: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
  network: 'Ethereum',
  assetId: 'Ethereum:ZCHF',
  amount: '1500000000000000000',
});
if (destination.kind === 'erc681') {
  const { chainId, asset, recipient, amount } = destination; // a plain address has only the recipient
}
```

- **Address.** `0x` and 40 hex digits, all lower or all upper case, or mixed case with a valid EIP-55 checksum. The
  result has the EIP-55 spelling. A plain address names no chain, asset or amount.
- **ERC-681.** `ethereum:[pay-]<address>[@<chain id>][?value=<wei>]` for the native coin, and
  `ethereum:[pay-]<contract>[@<chain id>]/transfer?address=<recipient>[&uint256=<base units>]` for a pinned token.
  Without a chain id it is Ethereum, as in wallet-api, and `chainNamed` is false. The example of the standard for ether
  is refused, because its address has a wrong checksum.
- **Environments.** A text always names a mainnet, in every environment. With `{ env }` as the last argument the result
  has the chain of that environment, in `dev`, `stg` and `loc` the simulated one; without it, it is `prd`. A text that
  names a simulated chain is refused.
- **Amounts.** Whole base units, also in scientific notation (`2.014e18`) whose exponent covers the decimals. The amount
  is a suggestion of whoever wrote the text: the user confirms it.
- **Gas.** `gas`, `gasLimit` and `gasPrice` must be numbers and are not used; `ignored` names those that were there.
- **Characters.** Anything outside the standard is refused before the text is taken apart, also in an ignored parameter.
  That includes a raw `#`: what stands after it is no part of the payment.

| Code                        | Refused                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `evm-invalid-destination`   | neither an address nor ERC-681, a foreign character, or more than 2,048 characters   |
| `evm-destination-name`      | a target that is no hex address, such as an ENS name: the device resolves none       |
| `evm-destination-function`  | another function than `transfer`                                                     |
| `evm-destination-parameter` | an unknown, repeated or incomplete one, bad gas, `transfer` without `address` first  |
| `evm-destination-amount`    | an amount that is negative, no whole number of base units, or 2^256 and more         |
| `evm-destination-mismatch`  | an answer about something else; `mismatch` of `EvmDestinationMismatchError` names it |
| `evm-invalid-address`       | an address of another length or with a wrong checksum                                |
| `evm-invalid-recipient`     | the zero address, or a pinned token or savings contract on the chain of the payment  |
| `evm-unsupported-chain`     | a chain id outside `EVM_NETWORKS`                                                    |
| `evm-contract-not-pinned`   | a token that is not pinned on that chain                                             |
| `evm-unreadable-input`      | an answer whose getter or proxy throws                                               |

`scripts/evm/destinations.mjs` generates the test vectors with eth-url-parser.

### EVM send flow

`EvmSend` pays, speeds up and cancels through wallet-api (`docs/evm-foundation.md` of DFXswiss/wallet-api). One call
runs every step in a fixed order: prepare, the device's own check, the review, the confirmation, the signature, the
submit. The check and the review always run. The confirmation does not: an app that passes no `confirmTransaction` skips
it, and so does a gate that answers `undefined`. The payment is then signed and submitted without a confirmation, and
wallet-api refuses it while its `transactionPasskeyConfirmation` is on.

```typescript
import { isWalletFeatureEnabled } from '@dfx.swiss/core';
import { EvmSend, EvmSubmitError } from '@dfx.swiss/wallet';

const send = new EvmSend({
  api: api.wallet,
  keys, // the ring of a passkey, a password or an e-mail session
  env: 'prd', // the environment the app was built for
  token,
  // Answers undefined while wallet-api's `transactionPasskeyConfirmation` is off: then the payment is signed and
  // submitted without a confirmation.
  confirmTransaction: async (payment) =>
    isWalletFeatureEnabled(await api.wallet.config(), 'transactionPasskeyConfirmation')
      ? auth.evmTransactionConfirmation(token, payment, credentialId)
      : undefined,
});

const params = { network: 'Ethereum', asset: 'native', recipient, amount: 10n ** 17n, fee: 'normal' } as const;
try {
  // showReview shows review.summary and review.feeCeiling, and answers true when the user confirms.
  const { payment, kept } = await send.send(params, (review) => showReview(review));
  // Later, while the payment is in no block yet:
  const target = { network: params.network, prepareId: payment.prepareId, kept };
  await send.speedUp({ ...target, fee: 'fast' }, showReview); // or send.cancelPayment(target, showReview)
} catch (error) {
  // Signed, and perhaps sent: submit the same bytes again, never pay a second time.
  if (!(error instanceof EvmSubmitError) || error.code !== 'submit-unknown') throw error;
  await send.submit(error.signed, { outcomeUnknown: true });
}
```

- **Check.** What is signed is built from what the caller asked for and compared with every part of the answer: network,
  asset, recipient, amount, the call itself, the chain of `env`, the fee and the signing hash. `from` of a payment, a
  speed-up or a cancel has to be the address of the key that signs: another one is `evm-wrong-sender`, a missing or
  malformed one `evm-invalid-address`. With `amount: 'max'` wallet-api names the amount, so the review has to show it.
- **Fee.** `review.feeCeiling` is the most the payment costs in wei, and the number the user confirms. Gas and the L1
  data fee (`review.l1DataFee`; Optimism and Base) must fit into it together. The signature bounds the gas only: the L1
  data fee is wallet-api's estimate, and the network charges its own. `maxFee` sets a limit of the app below which the
  ceiling has to stay.
- **Speed-up and cancel.** They take the nonce of the payment, so only one of the transactions can happen. wallet-api
  answers with every transaction signed for the payment so far; the device accepts them only when its own key signed
  each, all with one nonce and for the payment the review names, and signs only with that nonce and higher fees. This
  needs nothing stored, so it works on a second device as well. An app that keeps `result.kept` (JSON-safe, nothing
  secret) passes it as `kept`; the device then also refuses another payment of the same wallet. Without it the user has
  to recognise the payment in the review (`review.payment`). A cancel moves nothing: `review.summary` is the zero
  payment to the own address and `review.payment` the one that is stopped. The first payment can still win; the states
  of both say which one did.
- **Limit of that proof.** The device proves every transaction the answer lists, not that the list is complete. It does
  not notice a version wallet-api leaves out, such as an earlier cancel, with `kept` or without: `kept` names the payment
  and none of its versions. A speed-up can then revive a payment the user had stopped, and the fees are compared with the
  newest listed version only. All versions have one nonce, so still at most one of them gets into a block, and the user
  confirms the payment again in the review. An app that knows of a cancel does not offer the speed-up.
- **Confirmation.** `confirmTransaction` runs after the review and before the signature, as for `BitcoinSend`. A passkey
  session, PRF or password wallet, uses `WalletApiAuth.evmTransactionConfirmation`; an e-mail account uses
  `EmailPasswordWallet.evmTransactionConfirmer` (or `emailEvmConfirmer`), which asks for the wallet password. The
  answer of the begin has to name the `kind` of the session, `passkey` or `password` (one without a `kind` is refused),
  and its challenge has to end with `evmConfirmationDigest` of the network, the prepared payment and the signing hash the
  device computed (`confirmation-mismatch`). A gate that answers `undefined` confirms nothing, and the payment is signed
  and submitted without a confirmation: that is for the time wallet-api's `transactionPasskeyConfirmation` is off, as in
  the example. `evmTransactionConfirmation` itself never answers `undefined`: when the feature is switched off after the
  gate read it as on, it is `confirmation-unavailable` and nothing is signed.
- **Submit.** A lost answer is repeated with the same bytes and the same confirmation until the prepared payment expires
  or the attempts are used up; a `submitBackoffMs` or `now` that throws ends the attempts, and its error is not passed
  on. An answer whose body names another `statusCode` than its HTTP status is not repeated and is `submit-unknown`.
  `submit-refused`: nothing was sent. `submit-unknown`: it may have been sent. Then
  `error.signed` (JSON-safe) can be stored and submitted again, also after a reload, or `outcome` asked.
- **No second payment after `submit-unknown`.** This is the duty of the app: `EvmSend` keeps no record of a payment and
  does not stop a new `send` for the same purpose, which has a nonce of its own and can pay a second time. The app
  stores `error.signed` and looks the payment up (`submit` with `outcomeUnknown`, or `outcome`) before it sends again,
  and it sends again only when that says that nothing was sent. After 409 `PaymentNotSubmitted` of `outcome` it calls
  `release` first, so that a submit still on its way finds no prepared payment any more.
- **Release.** A payment that ends before its submit is released at wallet-api. `release` does so for one an app has
  lost, and `end()` ends every call that has not started its submit, also one whose parameters are just being read, for
  the lock of the wallet and the sign-out.
- **Reading.** `account` answers balances and payments, `payment` the state of one. Both refuse an answer about something
  else. The options, the parameters, the input and the answer of the gate and every answer of wallet-api are read once;
  one whose getter or proxy throws is `evm-unreadable-input`, and after the submit the cause of `submit-unknown`. Of the
  begin of a confirmation only the listed fields are read: those of `WalletTransactionConfirmationBeginResponse` of
  `@dfx.swiss/core`, also the ones the device does not use. A gate that is given a payment whose `network`, `prepareId`
  or `signingHash` is no text refuses it with `evm-invalid-intent` before it asks wallet-api anything.

Refusals of wallet-api are passed on as the `ApiException` they are (`WalletFamilyDisabled`, `WalletNetworkDisabled`,
`PaymentUnresolved`, `ChainSyncStale`, …). The device's own are a `WalletError`, with the codes of
[EVM transactions](#evm-transactions) and these:

| Code                       | Refused                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `evm-payment-refused`      | wallet-api prepares nothing; `refusal` says why, `refusal.missing` how much is short |
| `evm-estimate-timeout`     | the estimate of the fee did not come in time                                         |
| `account-mismatch`         | the session's EVM account is not the one of this wallet                              |
| `prepare-mismatch`         | an answer about another payment, network, asset, recipient, amount or fee coin       |
| `evm-unknown-action`       | an action the device does not know                                                   |
| `evm-invalid-number`       | a number that is not spelled as wallet-api writes it                                 |
| `evm-wrong-signing-hash`   | a signing hash that is not that of the transaction                                   |
| `evm-replacement-unproven` | a replaced transaction the device did not sign for this payment; `cause` says more   |
| `evm-fee-not-raised`       | a replacement that does not pay more than the newest version, in both fees           |
| `send-cancelled`           | the review was declined, or the payment released                                     |
| `prepare-expired`          | the prepared payment ran out before its signature                                    |
| `sign-check-refused`       | `end()` ended the call                                                               |
| `invalid-evm-transaction`  | a signed transaction that is no lower-case hex, or is too long                       |
| `submit-refused`           | wallet-api refused the signed transaction: nothing was sent                          |
| `submit-unknown`           | whether the signed transaction was sent is not known                                 |

## Hardware wallets

Ledger, Trezor and BitBox02 sign Bitcoin payments of a BIP-84 account; the private keys never leave the device.
Each signer is a subpath export of its own, apart from the passkey wallet (`@dfx.swiss/wallet` itself never references
a device SDK), and needs only the SDKs of its device, which are optional peer dependencies:

| Import                                  | Signer            | Install                                            |
| --------------------------------------- | ----------------- | -------------------------------------------------- |
| `@dfx.swiss/wallet/hardware/ledger`     | `LedgerSigner`    | `@ledgerhq/hw-transport-webhid`, `ledger-bitcoin`  |
| `@dfx.swiss/wallet/hardware/ledger-ble` | `LedgerBleSigner` | `@ledgerhq/hw-transport-web-ble`, `ledger-bitcoin` |
| `@dfx.swiss/wallet/hardware/trezor`     | `TrezorSigner`    | `@trezor/connect-web` (9.4+ or 10)                 |
| `@dfx.swiss/wallet/hardware/bitbox02`   | `BitBox02Signer`  | `@bitboxswiss/bitbox-api` (0.4.0)                  |
| `@dfx.swiss/wallet/hardware`            | none              | nothing: errors, types, `hardwareSupport()`        |

`@dfx.swiss/wallet/hardware/bitbox02` also exports `BitBox02MultisigSigner`, for
[multisig wallets of own keys](#multisig-wallets-of-own-keys).

Each SDK is loaded through one dynamic import in its own module of `src/hardware/sdk/`, which only its signer imports,
and only when the signer connects. A bundler resolves every `import()` of the modules it bundles at build time, so an
app bundles, and must install, exactly the SDKs of the subpaths it imports; a subpath whose SDK is missing fails the
build with "Module not found", the others are unaffected (checked with webpack 5 for every subpath). A missing or
broken SDK at runtime is `HardwareSdkUnavailableError` (`hardware-sdk-unavailable`, only the kind of the cause).

Required versions: `ledger-bitcoin` 0.2.3 or 0.3 (same API), the Ledger transports 6.30+ (WebHID) and 6.29+ (Web
Bluetooth), `@trezor/connect-web` 9.4+ or 10, and exactly `@bitboxswiss/bitbox-api` 0.4.0, the maker's successor of
`bitbox-api`; a browser paired through `bitbox-api` 0.13 stays paired (same `bitbox02Config` entry in `localStorage`).
`@bitboxswiss/bitbox-api` 0.4.0 pins `bitcoinjs-lib` 7.0.1, which has the advisory GHSA-8vv3-6qpc-gpw6 (the merkle check
of whole blocks, which the library does not use). npm applies `overrides` only from the project that installs, so an app
sets the one of this repository in its own `package.json`:
`"overrides": { "@bitboxswiss/bitbox-api": { "bitcoinjs-lib": "^7.0.2" } }`. The device SDKs open connections of their
own; that is the one extension of the wallet client rule, for device transport only (section
[Wallet client rule](#wallet-client-rule-binding)).

Every signer (`LedgerSigner`, `LedgerBleSigner`, `TrezorSigner`, `BitBox02Signer`) is a `BitcoinPsbtSigner` with:

- `connect()`: opens the device, reads the master fingerprint and the account xpub of `m/84'/coin'/account'`
  (`account`, default 0) and returns the `BitcoinWatchAccount`; an xpub that is not that node on the network is
  `invalid-xpub` (for example the Ledger app of the other network);
- `showAddress(chain, index)`: shows the receive (0) or change (1) address on the device and returns it only after it
  matched the address derived from the xpub (`hardware-address-mismatch`); show the receive address this way before
  handing it out;
- `signPsbt(psbt, context)`: checks the PSBT against the connected account (`hardware-account-mismatch` for another one,
  else the codes of `describeBitcoinPsbt`) and hands the device exactly what it checked, with no other derivation; the
  device shows outputs and fee and the user confirms there;
- `disconnect()`.

A refusal on the device is `hardware-cancelled`, any other device failure `hardware-device-error` (the SDK's error as
`cause`), an answer that is not what was asked `hardware-invalid-answer`.

**BitBox02.** `connect()` refuses a firmware below 9.29.0 (`BITBOX_MIN_FIRMWARE`, `hardware-firmware-outdated`), also one
so old that the library itself refuses it, and a chooser the user closed is `hardware-not-selected`. A pairing code the
user rejects on the device is a refusal like any other (`hardware-cancelled`). A call that waits for the device ends with `hardware-device-error`
when the app calls `disconnect()` and when the device is unplugged (`onClose`), whatever the device answers later. A
newer `connect()` ends one that is still running. With WebHID an unplug counts from the moment the device was found, also
before its first answer; every connection closes the device handle it opened and no other one, also when it is given up
before its pairing ended; and the next `connect()` waits for that, so it can follow at once. A connection given up while
the browser still opens the device ends at once as well, and the handle is closed as soon as it is open; a `connect()`
that waits for it can be ended by `disconnect()`. The library's connect gets
its own view of `navigator.hid` for this, in place only during that one call. Over the BitBoxBridge the library closes a
connection only once it is paired. `signKeyProof(message)` signs wallet-api's proof request, and only that: a message of
another form or for another account never reaches the device (`hardware-invalid-message`).

**Migration of an own `PairedBitBoxLike`.** The exported type of a paired device requires two more methods: `version()`
for the minimum firmware and `btcSignMessage()` for `signKeyProof`. The one of `@bitboxswiss/bitbox-api` 0.4.0 has both;
a stand-in or a wrapper of an app or its tests has to add them.

**The wallet of a device.** The account's `originKey()` (`[fingerprint/84'/coin'/account']xpub…`) is the `extendedKey` of
an `xpub` wallet with script type `wpkh`. `walletDeviceChallenge` and `bindWalletDevice` (in React
`getWalletDeviceChallenge` and `bindWalletDevice`) prove that the user holds its key; a payment of an account that did
not is `ProofRequired`. `BitcoinSend` with a `signer` pays from this `wallet` of the list: wallet-api chooses the coins
and the change, and this device accepts only inputs of the account at their derivation path and change at a chain 1
address the wallet lists as unused.

```typescript
import { BitcoinConfirmationError, BitcoinSend } from '@dfx.swiss/wallet';
import { BitBox02Signer } from '@dfx.swiss/wallet/hardware/bitbox02';

const signer = new BitBox02Signer({ bitcoinNetwork: 'mainnet', onPairingCode });
const account = await signer.connect();
// Once per wallet, and only with a BitBox02: no other signer has `signKeyProof`. `wallet` is the entry of the wallet list with `account.originKey()`.
const { challengeId, message } = await api.wallet.walletDeviceChallenge(wallet.id);
await api.wallet.bindWalletDevice(wallet.id, { challengeId, signature: await signer.signKeyProof(message) });

const send = new BitcoinSend({ api: api.wallet, account, signer, token, confirmTransaction });
try {
  await send.send({ wallet, destination, amount }, confirm);
} catch (error) {
  if (!(error instanceof BitcoinConfirmationError)) throw error;
  await send.confirmAndSubmit(error.prepared, error.signed); // on the user's "confirm again"
}
```

- **Second confirmation.** The user can take longer at the device than the confirmation lives. When wallet-api refuses it
  at the submit (`TransactionConfirmationInvalid`), `confirmTransaction` runs once more for the signed payment; no clock
  of the browser decides it. Declined or failed, that is a `BitcoinConfirmationError` with `prepared` and `signed`: the
  payment is not on its way (never submitted, or refused) and not released. `confirmAndSubmit` asks again without the device,
  `cancel(prepareId)` gives the payment up. After a lost answer a declined `confirmAndSubmit` is `submit-unknown`
  instead: the payment may have been submitted. It asks only for the prepared transaction with a valid signature of every input (`txid-mismatch`,
  `invalid-signature`). Payments signed with `keys` follow the same rule.
- **Ending a payment.** Call `send.end()` when the session ends (lock, logout) and when the browser goes offline, then
  `disconnect()` the signer. Every payment that has not started its submit rejects at once with `sign-check-refused` and
  is released; one that is being submitted keeps the answer of its submit. One exception: while the second confirmation
  of a signed payment is open, the signed payment is dropped and the prepared payment is not released; it stays on
  wallet-api until it is released or the next prepare of the wallet replaces it.
- **Giving one payment up.** `send.cancel(prepareId)` releases it at any step before its submit: a signature the device
  still answers is dropped, no confirmation is asked for and nothing is sent (`send-cancelled`). Once it is being
  submitted the answer of the submit stands, and a refused confirmation is not asked for again.
- **Receive.** `walletReceiveAddress(wallet, bitcoinNetwork)` answers the address to show for an `xpub` wallet of every
  script type and with any key origin, and for a multisig wallet, derived here and equal to the `receive` of wallet-api,
  or `missing` with the reason.
  `hardwareCanShowAddress(wallet, bitcoinNetwork)` tells whether a signer can show it with `showAddress`.

What each device does:

| Device   | SDK (peer dependency)                                                              | Transport                                                                                                                 | Networks (app / coin)                                                                                 | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ledger   | `@ledgerhq/hw-transport-webhid` or `-web-ble`, `ledger-bitcoin` (Bitcoin app 2.1+) | WebHID (USB, `LedgerSigner`); Web Bluetooth (`LedgerBleSigner`): Nano X, Stax, Flex                                       | mainnet: app "Bitcoin"; testnet4, Mutinynet and regtest: app "Bitcoin Test" (shows `tb1` for regtest) | Standard wallet policy `wpkh(@0/**)`, no registration. Needs every input's previous transaction and the derivation of inputs and change. `@ledgerhq/hw-transport-web-ble` is deprecated upstream.                                                                                                                                                                                                                                                                                                                    |
| Trezor   | `@trezor/connect-web` 9.4+ or 10                                                   | Trezor Connect (9: iframe and popup of `connect.trezor.io`; 10: Suite web popup or Trezor Suite), WebUSB or Trezor Bridge | `btc`, `test` (testnet4, Mutinynet), `regtest`                                                        | `manifest` required. Master fingerprint: `rootFingerprint` of the account node where Connect answers it (Connect 10 with firmware that reports it), otherwise the parent fingerprint of the depth 1 node `m/0'`, requested without `coin` (Connect refuses a path shorter than 3 levels with a coin) and exported by the firmware without a warning. The PSBT is passed as inputs with paths, change with its path and every previous transaction (`refTxs`), so Connect needs no blockchain backend; `push: false`. |
| BitBox02 | `@bitboxswiss/bitbox-api` 0.4.0                                                    | WebHID; otherwise the BitBoxBridge on `localhost`                                                                         | `btc`, `tbtc` (testnet4, Mutinynet), `rbtc` (regtest)                                                 | First connection pairs the browser (`onPairingCode`). Signs the PSBT itself with the script config forced to P2WPKH at the account path. Firmware 9.29.0 or newer.                                                                                                                                                                                                                                                                                                                                                   |

Only BIP-84 P2WPKH accounts so far, and the BitBox02 as a key of a multisig wallet (next section); taproot (BIP-86),
nested segwit (BIP-49) and legacy (BIP-44) accounts are open, as are other wallet policies that need registration.

### Multisig wallets of own keys

A 2-of-3 native segwit multisig, `wsh(sortedmulti(2,…))`, of three BitBox02, or of two and the key of the open wallet.
No key of DFX is in it, and wallet-api holds public data only.

| Export                                             | What it does                                                                                                           |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `MultisigWallet`                                   | reads a descriptor or three keys, writes the one form with its checksum, derives addresses; public data, never changes |
| `KeyRing.bitcoinMultisigAccount()`                 | the key of the open wallet: `m/48'/0'/0'/2'`, on the test networks `m/48'/1'/0'/2'` (frozen, restored by the words)    |
| `KeyRingMultisigSigner`, `signMultisigKeyProof`    | sign a payment and wallet-api's proof request with that key                                                            |
| `BitBox02MultisigSigner` (`.../hardware/bitbox02`) | the BitBox02 as one key: `connect`, `register`, `showAddress`, `signPsbt`, `signKeyProof`, `disconnect`                |
| `MultisigSend`                                     | a payment from prepare to submit with two signers in turn                                                              |
| `walletReceiveAddress`                             | the address to show, checked as for every wallet                                                                       |

```typescript
import { KeyRingMultisigSigner, MultisigSend, MultisigWallet, signMultisigKeyProof } from '@dfx.swiss/wallet';
import { BitBox02MultisigSigner } from '@dfx.swiss/wallet/hardware/bitbox02';

// Set up: the key of each device (connected in turn) and, with two devices, the one of the open wallet.
const device = new BitBox02MultisigSigner({ bitcoinNetwork: 'mainnet', onPairingCode });
const deviceKey = await device.connect();
const walletKey = keyRing.bitcoinMultisigAccount();
const wallet = MultisigWallet.create([walletKey, deviceKey, otherDeviceKey], 'mainnet', { walletKey });
await device.register(wallet); // the user confirms the three keys on each device

// Prove to wallet-api that the keys are the user's, and register the wallet.
const { challengeId, message } = await api.wallet.ultraDescriptorChallenge('Bitcoin', {
  descriptor: wallet.descriptor,
});
const proofs = [signMultisigKeyProof(keyRing, wallet, message), await device.signKeyProof(wallet, message)];
await api.wallet.ultraRegisterDescriptor('Bitcoin', { descriptor: wallet.descriptor, challengeId, proofs });

// Pay: `view` is the entry of the Ultra account view. `nextSigner` is asked until two keys have signed.
const send = new MultisigSend({ api: api.wallet, token, bitcoinNetwork: 'mainnet', confirmTransaction, beforeSign });
const nextSigner = async ({ signatures, failure }) =>
  signatures === 0 ? new KeyRingMultisigSigner(keyRing) : await askForDevice(failure);
await send.send({ wallet: view, destination, amount }, confirm, nextSigner);
```

- **Descriptor.** `MultisigWallet.parse` takes what other coordinators write (`<0;1>/*`, `/0/*` or `/1/*`, `h`, `H` or `'`,
  any order, with or without the checksum) and always writes the same text: the keys in ascending order of their extended
  public keys. A key without its BIP-48 origin is `multisig-key-origin-missing`, two keys of one device
  `multisig-key-repeated`, a set without the open wallet's key `multisig-wallet-key-missing` (with `walletKey`), anything
  else `multisig-not-supported`.
- **Checks.** Before any key signs, `verifyMultisigPrepare` proves the payment on this device: recipient and amount as asked
  for, change only at an unused change address the view lists, every input the wallet's own with its previous transaction,
  the fee within the rate, the transaction id, and that the amounts and the change address wallet-api names say the same.
  Each signer gets a PSBT built anew from that, and only its verified signatures are used. wallet-api's `combine` has to
  count the same signatures as this device (`combine-mismatch`); `progress` tells the ones verified here.
- **Signers.** `signers(progress)` answers one signer after the other; `progress` names the signatures so far and why the last
  one gave none (`multisig-signer-unknown`, `multisig-already-signed`, or its own error). A failure before the first
  signature ends the send and releases the payment. After it only `cancel(prepareId)` gives the payment up; the account view
  lists it under `prepared`. After the first signature 409 `PaymentUnresolved` of wallet-api's check is such a `failure` too:
  the signature is kept, and no signer signs until a later check allows it. Resolve the other payment, then answer the signer.
  `signers` is called with that `failure` at once, and every answer asks wallet-api's check again: do not answer in a loop.
- **A signer called directly.** `signPsbt(psbt, context)` of `KeyRingMultisigSigner` and `BitBox02MultisigSigner` signs only
  the payment of `context.summary`: another PSBT, or a context without a summary, is `prepare-mismatch`. The summary has to
  be the answer of `verifyMultisigPrepare` for the payment the user confirmed; `describeMultisigPsbt` alone says what a
  PSBT pays, not that anybody asked for it. The function `signMultisigPsbt` compares nothing.
- **A signer of your own.** `multisigKey`, `register` and `signPsbt` (in its context) get `requireLive`. It throws once the
  payment was ended or cancelled: call it right before each request to the device that follows a wait, and before signing.
- **Confirmation.** `confirmTransaction` runs once before the first signer, and once more when wallet-api refuses it at the
  submit, for example because the signers took longer than it lives. Declined then, that is a
  `MultisigConfirmationError` with `prepared` and `signed` for `confirmAndSubmit`. A payment wallet-api refuses for good because its confirmation is missing or refused is released,
  also without `confirmTransaction`; after a lost answer nothing is. The same flow serves a PRF, a password and an e-mail session: the session only decides what
  `confirmTransaction` asks. A failed submit is a `MultisigSubmitError`, as `BitcoinSubmitError`.
- **Ending.** `end()` and `cancel()` as for `BitcoinSend`; `cancel` ends a multisig payment at once. After either no signer of this
  package starts a further request to its device or signs; a prompt the device already shows stays there, and its answer is
  dropped.

### Platform support

`hardwareSupport()` tells the app which devices can sign in the current browser, from the APIs the page has
(`navigator.hid`, `navigator.usb`, `navigator.bluetooth`, a secure context) and from the user agent only to recognize
iOS (also an iPad that reports a Mac). It answers `platform`, the `apis` present, per device `supported` and the
`transports` to offer in that order, and `any`. `hardwareSupport(environment)` takes the inputs explicitly (tests,
server-side rendering).

| Device   | Chromium desktop (Chrome, Edge, Brave, Opera)                   | Chrome on Android                  | iOS (every browser) | Firefox | Safari (macOS) |
| -------- | --------------------------------------------------------------- | ---------------------------------- | ------------------- | ------- | -------------- |
| Ledger   | WebHID (USB); Web Bluetooth (Nano X, Stax, Flex)                | Web Bluetooth (Nano X, Stax, Flex) | no                  | no      | no             |
| Trezor   | WebUSB through Trezor Connect (Suite web popup or Trezor Suite) | WebUSB (USB OTG)                   | no                  | no      | no             |
| BitBox02 | WebHID                                                          | no                                 | no                  | no      | no             |

Finding: hardware signing in the browser works only in Chromium-based browsers. On Android only Ledger (over Bluetooth)
and Trezor (over USB OTG) are possible, on iOS none at all: every browser there is WebKit, which has neither WebHID,
WebUSB nor Web Bluetooth, and Apple allows no other engine for them in most regions. Firefox and Safari have none of
the three APIs either. Outside the page, Trezor Suite (Trezor Bridge) and the BitBoxBridge can reach a device from
other desktop browsers; `hardwareSupport()` does not offer them, because they need software installed beside the
browser.

Recommendation: offer hardware wallets where `hardwareSupport().devices[device].supported` is true, always call
`showAddress` before a receive address of a hardware account is shown, and tell users on iOS, Firefox and Safari to use
a Chromium browser on a computer. The route for every platform, iOS included, is QR air-gap signing later: the app
shows the checked PSBT as animated QR codes (BC-UR `crypto-psbt`), a device with a camera (Keystone, Passport,
Jade, SeedSigner, Coldcard Q) signs it, and the app reads the signed PSBT back with the camera; the same
`BitcoinPsbtSigner` interface and `finalizeSignedBitcoinPsbt` checks apply, and no device transport is needed.

## Imported seeds

Existing BIP-39 recovery words can be added as further wallets (measure M-03 part B, decisions E-24 to E-33 of
2026-12-07). `ImportedWallets` does it on this device:

- Words of any of the ten official wordlists, 12 to 24 words with checksum, NFKD (`normalizeImportMnemonic`; Electrum
  seeds are refused, and valid BIP-39 words that also carry Electrum's seed mark are flagged `electrumLike` so the app
  can ask), an optional BIP-39 passphrase, and a name are encrypted with AES-256-GCM (WebCrypto) under a
  random data key; the data key is wrapped once per passkey (`encryptSecret`). The key of a slot is HKDF-SHA-256 over
  the second PRF output of the passkey (`prfInputEncryptedSecretV1`, its own PRF input; login, the confirming tap of a
  registration, and `unlock(walletAccountId)` ask for it together with the wallet's PRF input, one tap; every other
  ceremony does not) with the wallet account and the credential in its info, and is a
  non-extractable `CryptoKey` in memory only. The associated data binds format version, purpose, account, import id,
  and slot.
- wallet-api stores the ciphertext and the wrapped keys (`/v1/wallet/imported-seeds`) and cannot open them. It never
  receives a word, a passphrase, a name, a PRF output, or a key.
- Each import registers four public account descriptors (BIP-84, BIP-86, BIP-49, BIP-44, account 0); the sync service
  of wallet-api watches their addresses, and `account` / `balance-history` answer one import at a time (`importId`).
- `open()` loads an import into a `KeyRing` of its own (memory only); `BitcoinSend` with that ring, the import's
  BIP-84 addresses and `scan: IMPORT_SEND_SCAN` (an existing wallet may have used many addresses) sends from it. Coins of the other three types are shown, not sent, in this release
  (`IMPORT_SPENDABLE_TYPES`): wallet-api prepares and checks P2WPKH inputs only so far.
- `open()` registers the four descriptors again (wallet-api answers a registered one as before), which repairs an
  import whose `add()` stopped before its last descriptor. `nextAddress()` throws `import-syncing` while the sync
  service has not read the import's addresses yet, so an existing wallet's used address is never handed out as new.
- `remove()` throws `import-payment-pending` while a payment of the import is not final (wallet-api follows it through
  the import's addresses); the import stays and can be opened again.
- `wipe()` (lock, sign-out) drops every opened ring and the slot key (the object keeps no other reference to it; the
  caller drops its own `login.slotKey`). Words and names are JavaScript strings while an import is open; they cannot be
  overwritten, only dropped.
- After the loss of every passkey of the account nothing can open the stored imports; the user adds the words again
  (decision E-33). A passkey without PRF output cannot use imports (`import-unavailable-no-prf`); the passkey wallet
  is not affected.

```ts
const wallets = new ImportedWallets(
  { api: client.wallet, blockchain: 'Bitcoin', bitcoinNetwork: 'mainnet' },
  { token: login.token, walletAccountId: login.accountId, slotKey: login.slotKey },
);
wallets.preview({ mnemonic }); // first bc1q… address, nothing sent
await wallets.add({ mnemonic, passphrase, name });
const opened = await wallets.open(id);
```

A passkey without PRF output can use imports on a password account: pass the password key
(`PasswordWallet.slotKey()`) as `slotKey`; the import then gets a `passphrase` slot (below).

## Password wallet

A passkey without PRF output cannot derive the seed. Such an account registers with `seedProtection: 'password'`
(wallet-api switch `passwordWallet`), and `PasswordWallet` keeps its seed under a personal password:

- `WalletApiAuth.register({ walletName, allowPassword: true })` registers it: when the authenticator gives no PRF
  output on `create()` nor on the confirming tap (`PendingSeedPasskey.confirm({ allowPassword: true })` then returns a
  `CreatedPasswordPasskey`), the finish carries `seedProtection: 'password'` and the result is `locked`, without keys
  and addresses. A passkey with PRF output registers a `prf` account as without the flag. While the switch is off,
  wallet-api answers 403 `WalletFeatureDisabled`; the new passkey is dropped and the error stands. A login of such an
  account is `locked` as well, also when the passkey gives PRF output in this browser: with PRF output `login()` reads
  `GET /v1/wallet/seed` first (403 `WalletFeatureDisabled` or 404 means `prf`) and wipes the output of a `password`
  account without deriving, registering or caching anything. `PasswordWallet.state()` tells whether its seed is stored.
  Once the password opened the ring, the app registers its addresses with
  `syncAddresses(token, keys, undefined, accountId)` and the session's `accountId`, so that the Spark address carries
  the proof of its identity as after a PRF login.
- `WalletApiAuth.seedPasswordAssertion(options, credentialId?)` is the `assert` of `changePassword`: one assertion on
  the options of `POST /v1/wallet/seed/password/begin`, pinned to the only allowed passkey, PRF output wiped and PRF
  results stripped; another passkey than the options allow is `credential-mismatch`. It needs no fresh user activation,
  since the Argon2id derivations before it can outlast the tap's.

- `create(password)` draws 16 bytes of entropy (12 English words, as derivation v1), encrypts them with the envelope
  of the imported seeds (purpose `wallet-seed`) and one `passphrase` slot, stores the ciphertext
  (`POST /v1/wallet/seed`), checks that the stored slot opens, and returns the `KeyRing`. Passwords have at least
  `PASSWORD_MIN_LENGTH` (10) characters.
- The slot key is Argon2id of the password (Unicode NFKC, UTF-8) with `{ memoryKiB, iterations, parallelism: 1, salt }`
  (default 64 MiB, 3 passes, a random 16-byte salt; below wallet-api's floor is refused, `kdf-too-weak`), imported at
  once as a non-extractable AES-256-GCM key. A new slot asks for at most 256 MiB
  (`PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB`, `checkNewPassphraseKdf`; more is `invalid-kdf`, as wallet-api refuses it),
  so a phone or a browser extension can unlock it; a stored slot of up to 1 GiB, the former ceiling, still opens, but
  until the next password change no further secret (an import or a private-key wallet) can be wrapped under its key
  (`invalid-kdf`). The slot's associated data is
  `dfx.swiss/encrypted-secret|v1|slot|<purpose>|<account>|<secret id>|<slot id>|passphrase|<kdf>`, where `<kdf>` is the
  JSON of the parameters without white space in the order `name, version, memoryKiB, iterations, parallelism, salt`.
- `unlock(password)` opens the data key as a non-extractable `CryptoKey` and keeps it with the password key in memory;
  `keys()` makes a new ring from it without the password; `lock()` (the app's auto-lock, sign-out) drops both. It
  cannot take back what was handed out: the app wipes its rings and the objects made with `slotKey()`
  (`ImportedWallets.wipe()`, `WalletManagement.wipe()`) at the same time, as for the passkey's slot key. The password
  is never kept. A wrong password fails with `EncryptedSecretUnreadableError` (`slot-auth-failed`).
- `changePassword({ currentPassword, newPassword, assert })` re-wraps the data key of the wallet seed, of every import
  and of every private-key wallet with a passphrase slot under the new password, asks the passkey for the step-up
  assertion (`assert` gets the request options) only after every slot opened, and sends all new slots at once
  (`POST /v1/wallet/seed/password`). Objects made with the old key (`ImportedWallets`, `WalletManagement`) are made
  again with `slotKey()`. There is no reset of a lost password. It reads the imported seeds always and the wallet list
  (`GET /v1/wallet/wallets`) only while `features.walletManagement` of `GET /v1/wallet/config` is not `false`: an
  older wallet-api without `features`, a list without the switch or a config that cannot be read count as on (a 403
  `WalletFeatureDisabled` of the list is still skipped), so no private key wallet-api holds is left out.
- Argon2id runs in JavaScript (`@noble/hashes`: no WebAssembly, no network). It takes about a second on a desktop and
  several on a phone and occupies its thread; this package may start no `Worker` (wallet client rule). The derivation
  waits one task first, so a busy state can paint; an app that wants it off the main thread passes its own
  `argon2id` (`Argon2idFunction`) that runs the same computation in a worker of the app.
- Stay unlocked on this device (opt-in, off unless the app calls it): `rememberOnDevice({ store, days })` keeps the
  held data key of the wallet seed in a `KeyValueStore` (the app's IndexedDB, namespace `password-device-unlock`,
  keyed by the wallet account) for 1 to `DEVICE_UNLOCK_MAX_DAYS` (7) days and answers when it ends. The entry holds
  the non-extractable `CryptoKey` itself, the secret id and its times; no password, password key, seed or key bytes,
  and nothing is sent. It is allowed only after the password was entered on this instance (`create`, `unlock`,
  `changePassword`): a wallet opened from the device cannot renew its own entry (`password-required`).
  `unlockOnDevice(store)` opens the wallet with it, without the password, and is meant to run only after the app's
  passkey sign-in of the account; it answers `undefined` (and removes the entry) when there is none, it has ended, it
  spans more than seven days, the device clock reads earlier than the password entry or its last use, or the stored
  seed is another one. Opened this way, `slotKey()` stays `undefined` until the password is entered. Each use is
  recorded in a record of its own without the key (namespace `password-device-unlock-use`), so only
  `rememberOnDevice` ever writes the key and a removed entry is never written back. `lock()` keeps the entry;
  `forgetOnDevice(store)` removes it with its use record (switched off, revoke), `deviceUnlockUntil(store)` reads its
  end. The expiry follows this device's clock: a clock set back between two uses is not detected.
- `slotKeyFromPassword(password)` gives the password key without opening the wallet seed, e.g. for a wallet opened
  with `unlockOnDevice`, which holds none: the app asks for the password when the user adds a private key or recovery
  words and passes the key to `WalletManagement` or `ImportedWallets`, without a lock and a new unlock. It runs
  Argon2id with the parameters of the stored seed's passphrase slot and checks the key against that slot (its data key
  opens as a non-extractable `CryptoKey` and is dropped; the seed is not decrypted). A wrong password fails as in
  `unlock` (`EncryptedSecretUnreadableError`, `slot-auth-failed`); also `wallet-seed-missing`,
  `seed-protection-mismatch`, `no-slot`, and `wallet-locked` after a lock meanwhile. While the instance holds the same
  seed, `slotKey()` answers the key afterwards and `rememberOnDevice` may renew the entry.
- `passwordStrength(password)` rates a new password on this device for the hint next to the field: `too-short`
  (below `PASSWORD_MIN_LENGTH`, the only refusal), `weak`, `fair` or `strong`, from its length and kinds of
  characters. It is a hint against obvious choices, not an estimate of the time to guess it.

## E-mail and password login

A wallet account may sign in with an e-mail address and a password instead of a passkey (wallet-api switch
`emailPasswordLogin` in `src/config/environments/<env>.ts` of wallet-api, together with `passwordWallet`; while either
is off its routes answer 403 `WalletFeatureDisabled`). It is a `password` account without a passkey: its seed is the
password wallet's seed in exactly the same envelope, and only the sign-in is new. This package has no switch of its own;
the app decides whether it offers the login.

- The login proof: `loginProof = HKDF-SHA-256(Argon2id(password, authSalt, authKdf), salt = empty, info =
"dfx-wallet-email-login-v1")`, 32 bytes, base64url (`deriveEmailLoginProof`). Argon2id is the one of the password
  wallet (the same `Argon2idFunction`, the password in Unicode NFKC as UTF-8, the floor of 64 MiB, 3 passes, a 16-byte
  salt and parallelism 1; parameters below it are refused with `kdf-too-weak`, also when wallet-api's prelogin answers
  them). `authKdf` has its own random salt, drawn anew at registration and at every password change, so the proof is
  independent of the passphrase slot key and cannot open the seed. The Argon2id output and the HKDF output are wiped
  once the proof is made.
- `normalizeEmail(email)` keys the address as wallet-api does (Unicode NFC, trimmed, lower case) and refuses one that is
  not `local@domain.tld`, holds white space or a control character, or is longer than `EMAIL_MAX_LENGTH` (254)
  (`invalid-email`).
- `new EmailPasswordWallet(deps)` takes the `PasswordWalletDeps` (`api`, `bitcoinNetwork`, `env`, `regtestEnvs`,
  `argon2id`, `kdf`). `deps.kdf` applies to the passphrase slots only: the login proof always uses the floor defaults
  (64 MiB, 3 passes, parallelism 1) with a fresh 16-byte salt, because wallet-api's prelogin answers exactly these for
  an unknown address, and any other stored value would tell that an account exists.
  - `register({ email, password, walletName? })` refuses a password shorter than `PASSWORD_MIN_LENGTH` (`weak-password`),
    an invalid address or wallet name before any request, sends `POST /v1/wallet/email/register` `{ email, kdf,
loginProof, confirmPublicKey, walletName? }` and sets up the seed with `PasswordWallet.create(password)`
    (`POST /v1/wallet/seed`).
    409 `EmailTaken` stands as `ApiException`. When the seed set-up fails after the account was made, the session is
    signed out (`POST /v1/wallet/logout`) and the error stands; `login` with the same password finishes the set-up.
  - `login({ email, password })` sends `POST /v1/wallet/email/prelogin` `{ email }` (the parameters; fake ones for an
    unknown address), then `POST /v1/wallet/email/login` `{ email, loginProof, confirmPublicKey }`, and opens the
    seed with `PasswordWallet.unlock(password)`; an account without a stored seed gets it now. A wrong password and an
    unknown address both fail with 401 `EmailLoginFailed`; 429 `EmailLoginRateLimited` stands as it comes. A failure
    after the sign-in signs the session out.
  - Every e-mail route answers 200. Refusals come as `ApiException` with `code`; a refusal to wait (429
    `EmailLoginRateLimited`, `RegistrationRateLimited`, `ChallengeRateLimited`, `WalletSeedRateLimited`, 503
    `ChallengeLockBusy`) also carries `retryAfter`, whole seconds until the request may be sent again. wallet-api applies
    the address rule of `normalizeEmail` as well (400 `EmailInvalid`), so a valid address on the device is valid there.
    Further refusals of the e-mail routes: 503 `EmailLoginNotConfigured` while wallet-api's e-mail login secrets are not
    set (the app treats it like the switch off), 400 `LoginProofInvalid` for a proof that is not 32 bytes of canonical
    base64url (the device always sends one), 400 `ConfirmPublicKeyInvalid` for a confirmation public key
    (`confirmPublicKey` of register and login, `newConfirmPublicKey` of the password change) that is not 32 bytes of
    canonical base64url (the device always sends one), 409 `EmailAccountRequired` from the password change of an
    account without e-mail login (a passkey account), and 400 `WalletNameInvalid` from the registration. `register`
    refuses such a wallet name before any request: besides `normalizeWalletName`, no character of Unicode category C
    (also no zero-width joiner or soft hyphen), the rule of wallet-api. A password change ends every other session of
    the account.
  - Both answer `{ token, accountId, wallet, keys }`: the wallet session, the unlocked `PasswordWallet` of the account
    and its `KeyRing`, the same objects as after a passkey sign-in of a password account and `create`/`unlock`. The app
    registers the addresses (`WalletApiAuth.syncAddresses(token, keys, undefined, accountId)`, with the `accountId` of
    the answer: while wallet-api's spark family is on, the Spark address is stored only with the proof of its identity,
    which names the account) and uses `wallet` as before: `lock()`,
    `unlock(password)`, `slotKey()` for `ImportedWallets` and `WalletManagement`, the device unlock, the recovery words.
  - `changePassword({ wallet, email, currentPassword, newPassword })` re-wraps every passphrase slot of the account as
    `PasswordWallet.changePassword` does (`PasswordWallet.changePasswordWith`; a wrong current password fails with
    `slot-auth-failed` before anything is sent), then sends the current login proof as the step-up, a new proof under
    fresh parameters, the public key of the new confirmation key and the new slots at once
    (`POST /v1/wallet/email/password` `{ loginProof, kdf, newLoginProof, newConfirmPublicKey, slots }`). 401
    `EmailLoginFailed` and 409 `PassphraseSlotsMismatch` stand; a lock meanwhile ends it with `wallet-locked`.
- Nothing of the password, the Argon2id output or a private key leaves the device or is logged: the requests carry the
  normalised address, the Argon2id parameters, the proofs, the confirmation public key (`confirmPublicKey`,
  `newConfirmPublicKey`), the confirmation signature (`confirmation.signature`) and the ciphertexts
  (`secret-boundary.test.ts`). The public routes (prelogin, register, login) carry no token. There is no reset of a
  lost password: the recovery words restore the wallet.
- Confirming: an e-mail session has no passkey, so the passkey confirmation (`WalletApiAuth.transactionConfirmation`,
  `deviceConfirmation`) answers `credential-required` for it. Wherever the wallet asks for a passkey to confirm
  (payment, sell, cancellation, signing, opening), an e-mail session confirms with its wallet password, checked on the
  device with `PasswordWallet.slotKeyFromPassword`: the owner decision of 2026-12-15 in CONTRIBUTING.md, "Password
  wallets are equal to PRF wallets", item 4.
  - The confirmation key (wallet-api#176, its README "Transaction confirmation", "E-mail accounts"): an Ed25519 key
    whose 32-byte private key is `HKDF-SHA-256(loginKey, salt = empty, info = "dfx-wallet-email-confirm-v1")`, from
    the same Argon2id output as the login proof (`deriveEmailCredentials`). Its public key (32 bytes, base64url) goes
    out as `confirmPublicKey` at register and at every login (wallet-api stores it at a login only after the proof
    verified and only while the account has none, i.e. for an account created before the key) and as
    `newConfirmPublicKey` at a password change. Ed25519 comes from `@noble/curves`, already a dependency of this package
    (also used through `@scure/bip32` and `@scure/btc-signer`); no dependency is added.
  - `EmailPasswordWallet.transactionConfirmer({ wallet, token, askPassword })` (or `emailPasswordConfirmer` with `api`
    and `argon2id` of its own) is the `confirmTransaction` gate of `BitcoinSend` for an e-mail session, for a payment
    and a cancellation:
    1. `POST /v1/wallet/bitcoin/<blockchain>/prepare/<prepareId>/confirm/begin`, as for a passkey session. The answer
       must be bound to exactly this payment (`prepareId`, txid, and the digest in the last 32 challenge bytes, the
       check of `WalletApiAuth.transactionConfirmation`) and carry `keyParameters` (`kdf`, `algorithm: 'Ed25519'`,
       `keyInfo: 'dfx-wallet-email-confirm-v1'`); otherwise `confirmation-mismatch` and nothing is asked or signed.
    2. It calls the app's `askPassword(payment)` and checks the answer on the device (`slotKeyFromPassword`); a wrong
       password (`slot-auth-failed`) or none (`confirmation-cancelled`) rejects.
    3. It derives the key with the Argon2id parameters of `keyParameters` (floor checked, no prelogin) and answers
       `{ challengeId, signature }`: the Ed25519 signature of the UTF-8 text
       `dfx-wallet-email-transaction-confirmation:v1`, a line feed and the 64 challenge bytes (`signEmailConfirmation`,
       `emailConfirmationMessage`). wallet-api verifies it with the stored public key; a signature covers one one-time
       challenge and cannot be replayed.

    A rejection at any step signs nothing, and `BitcoinSend` releases the prepared payment. The Argon2id output and the
    private key are wiped once the signature is made. `evmTransactionConfirmer` (or `emailEvmConfirmer`) is the gate of
    `EvmSend`: the same steps on the EVM route, bound to the signing hash instead of a txid.

  - An account without a confirmation key: its begin answers 409 `ConfirmationKeyMissing`. The gate rejects with that
    `ApiException` before it asks for the password, nothing is signed and the payment is released;
    `isConfirmationKeyMissing(error)` of `@dfx.swiss/core` tells the app to ask the user to sign in again, which sends
    the key.
  - `confirmWithPassword({ wallet, askPassword, subject })` is the device check alone, for every other confirmation
    (sell, signing, opening).

## Wallet management

`WalletManagement` adds the wallets of wallet-api's switch `walletManagement` and checks every input on this device
before anything is sent:

- `addAddresses(addresses, { name? })` and `addExtendedKey(key, scriptType?, { name? })` add watch-only wallets; with
  wallet-api's switch `walletNames` the name is stored there with the wallet (it is ignored while the switch is off).
  `parseExtendedPublicKey`
  takes an account key (depth 3) of the network, xpub/ypub/zpub or tpub/upub/vpub, with or without its origin (coin
  type of the network, account below 2^31; without an origin, its child number must be hardened), and the script type
  all its sources agree on. `looksLikePlaintextSecret` follows the plaintext guard of wallet-api's wallet routes: a WIF
  key or a private extended key anywhere in the input (also inside a descriptor or a longer run), 32 bytes of hex, or
  twelve or more words in a row whatever separates them (commas, numbering, one word per address entry, Han characters
  without separators) are refused here
  (`plaintext-secret-refused`, `extended-private-key`) and never sent.
- `addDescriptor(descriptor, { name? })` adds a watch-only wallet of a single-key account descriptor (`wpkh`, `tr`,
  `sh(wpkh)`, `pkh` over `[origin]xpub/<0;1>/*` or `/0/*`, checksum optional, at most 300 characters as wallet-api
  takes them), checked first by `parseAccountDescriptor`; `name` as for `addExtendedKey` (sent only when given, an xpub
  wallet that exists already keeps its name). A SLIP-132 key in it (ypub/zpub, upub/vpub, as some wallets export) is
  sent as the xpub/tpub of the same key bytes with a new checksum (wallet-api, like Bitcoin Core, takes only those);
  the checksum of the input is checked as written
  (`plaintext-secret-refused`, `descriptor-checksum`, `descriptor-not-supported`, `extended-key-wrong-network`,
  `invalid-descriptor`). `xpubCandidates(extendedKey)` asks wallet-api which script types of a key whose origin and
  version fix none hold coins (`POST wallet/wallets/xpub/candidates`, stores nothing; ask again while `complete` is
  false); the chosen candidate's `descriptor` goes to `addDescriptor`.
- `addPrivateKey({ wif, name })` parses the WIF key of the network (`parseWif`), encrypts key, name and time with the
  envelope (purpose `private-key`) under the session's slot key, a passkey PRF key or a password key alike, and sends
  only the ciphertext and the public key. wallet-api decides about a password key: it answers 400
  `SlotKindNotSupported` while its switch `passwordWallet` is off. `revealPrivateKey(id)` opens it for the export
  screen.
- `addSeed({ mnemonic, passphrase?, name })` adds BIP-39 recovery words through the flow of `ImportedWallets.add`
  (encrypted here under the session's PRF or password key, four account descriptors registered). Pass `env` (and
  `regtestEnvs`) in the deps on regtest, as for `ImportedWallets`.
- `list()` answers every wallet with its name: a seed or private-key wallet's from its ciphertext when this session can
  decrypt it, an `address` or `xpub` wallet's as wallet-api stores it (switch `walletNames`; null without one and
  while the switch is off). `rename(id, name)` sets or clears (null) the name of an `address` or `xpub` wallet on
  wallet-api; a refused name throws `invalid-wallet-name`, a seed or private-key wallet `wallet-name-not-supported`
  (its name stays inside its ciphertext). `remove(id)` throws `wallet-payment-pending` while a payment of the wallet is
  not final.

`src/__tests__/secret-boundary.test.ts` runs all these flows through the real `WalletApi` and checks every request
for passwords, derived keys, seed words, private keys and private extended keys, and for the field names wallet-api's
plaintext guards refuse.

### Recognising what the user adds

The app's one "Add wallet" field (paste, type or scan) reads its text with `recognizeWalletImport(text, network)`,
pure and offline. It answers one of: `addresses` (1 to 50 addresses of the network separated by whitespace, `,` or
`;`, duplicates merged; a BIP-21 `bitcoin:` URI in any case gives its address, its query is ignored), `xpub` (an account
key with or without origin; `scriptType` only when the origin's purpose or the SLIP-132 version fixes it, otherwise the
app asks `xpubCandidates`), `descriptor` (as `addDescriptor` takes it), `private-key` (a WIF key of the network), `seed`
(BIP-39 words with a valid checksum, numbering dropped, also a Standard SeedQR of 48 or 96 digits) or `unsupported`
with a `reason` (`extended-private-key`, `wrong-network`, `descriptor-checksum`, `descriptor-not-supported`,
`descriptor-private-key`, `seed-checksum`, `too-many-addresses`, `unknown`). Nothing is logged, and no error carries the
input. A CompactSeedQR (binary) cannot be read: the app's scanners deliver text only, which does not keep its bytes.
`importPreview(recognized, network)` gives the confirmation as data, which the app words in its own languages, and
never a secret: `kind`, `watchOnly`, `canSend` (recovery words and a compressed WIF key), and as they apply
`wordCount` and `firstAddress` (the first BIP-84 receive address) of a seed, `firstAddress` and `scriptType` (`wpkh`
or, uncompressed, `pkh`) of a WIF key, `keyShort` (first 8 and last 6 characters, without origin) and `scriptType`
when known of a key or descriptor, `addressCount` and `firstAddress` of addresses.

### Opaque history ids

With wallet-api's switch `opaqueHistoryIds` every entry of the merged history has an opaque id (`h-` and 22 base64url
characters) that does not reveal the txid, and every row of the Bitcoin and Ultra account answers (`history`,
`outgoing`, `unresolvedPayment`) and both submit answers carry it as `historyId`. `BitcoinSend` hands these answers to
the app unchanged (`account`, `receiveAccount`, `outcome`, `submit`, `send`, `cancelPayment`), so the app opens the
entry of a payment with `WalletApi.historyEntry(historyId)`. Read `historyId` as optional: it is absent while the
switch is off and from an older wallet-api; then the entry has its old id.

## Local storage

Local wallet data (never secrets, except the non-extractable data key of the password wallet's device unlock above,
for at most seven days) is kept in IndexedDB (`dfx-wallet`) through the `KeyValueStore` interface;
`MemoryKeyValueStore` serves tests and platforms without IndexedDB.
