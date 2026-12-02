# @dfx.swiss/wallet

Self-custodial wallet core of the [DFX.swiss](https://dfx.swiss) app: a 12-word seed derived from a passkey (WebAuthn PRF),
Bitcoin, EVM and Spark accounts on that seed, and the flows that connect the wallet to the DFX API. Keys stay on the
device; the DFX API never receives them and cannot sign.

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
removed by migration step 10; C7, removed by the Spark task). The test compares found and listed violations as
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
  `ethers`, `viem`, `web3`, and the `@breeztech/`, `@reown/` and `@walletconnect/` packages; another package with its
  own connections is for the review;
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

The one exception of the rule is the DFX login for buy and sell in the app. It does not cover wallet data: balances,
history, prices, fees, and the blocklist never come through the DFX API, so `DfxData`, `PricePolicy`, and `Blocklists`
stay violations. There is no exception for Spark: the Spark wallet below (#275) is switched off by configuration and
is made rule-conforming by its own task, so that its traffic runs through wallet-api and its sync service. Until then
its loader (`spark/loader.ts`) is a known violation, which that task removes.

## Installation

```bash
npm install @dfx.swiss/wallet
```

The package ships ES2020 ES modules for browsers and needs no Node polyfills. It depends on Breez SDK Spark
(`@breeztech/breez-sdk-spark`, pinned to `0.27.2`) but loads it only on first use, through the dynamic import in
`src/spark/loader.ts`; it does not depend on WalletConnect.

## Spark wallet (Breez SDK Spark on the device)

`SparkWallet` runs the Spark wallet in the browser, modelled on the 21gifts client. It is always on mainnet (D28).

- **Switch (off by default):** Spark runs only with `enabled: true`. Pass `families.spark` of wallet-api's
  `GET /v1/wallet/config`, which is `false` in every environment until Spark follows the wallet's architecture rule
  (wallet-api `docs/architecture-rule.md`). While it is off, `SparkWallet.connect` ends at once in state `failed`
  with `disabled`, and `SparkSdk.connect` throws `spark-disabled`: the SDK is not loaded, the mnemonic is not read,
  and no connection is opened (`src/__tests__/spark/spark-switch.test.ts`). The loader is internal: the package
  exports no function that loads the SDK past the switch.
- **Mnemonic:** `connect(keys)` passes `keys.mnemonic()` to the SDK in memory. Nothing is written by this
  package; the SDK keeps its own state in IndexedDB (`dfx-wallet-spark-mainnet-<identity>`).
- **Identity check:** after connecting, the SDK identity must equal `keys.sparkIdentity()`, which is account 1,
  `m/8797555'/1'/0'`. Otherwise the wallet stops with `identity-mismatch`.
- **Breez API key:** the app build passes it as `apiKey`. It is never part of this package. If it is empty, the
  wallet stops with `not-configured`.
- **Lifecycle:** connecting plus the first synced read must finish within 30 s. Retries back off from 2 s to
  60 s with ±20 % jitter and pause while the page is hidden or offline. The newest `connect`/`disconnect` call
  wins.
- **Payments:** each new payment is announced once. Of the newest 100 payments held at connect, completed and failed
  ones are never announced; pending ones are announced once they complete. Payments known or announced stay so
  across reconnects of the same identity.
  The wallet's own sends (their SDK events are matched to the running or failed `send`) are never announced as
  `payment` unless the history cannot tell one apart from another same-amount send; then each held payment is
  announced once as `payment` (see **Sending**).
- **Amounts:** an amount from a BIP-21 URI (`amountFromUri`) is sent with the payment for addresses and
  amountless invoices; only an invoice that encodes its own amount is prepared without one.
- **Sending:** BOLT11 is paid over Lightning (`preferSpark: false`, the SDK waits up to 20 s for completion), and
  Spark transfers carry an idempotency key. `send` reports `paid` only for a completed payment of this send,
  including one the SDK announced as completed before its call answered. If the call fails or times out, only a
  payment that matches by invoice or payment hash is `paid`; one that matches only by method and amount may be
  another device's send and is left to the history check. A payment the SDK still has in flight is reported as
  `pending` and followed (SDK events, `getPayment` and every `synced` event, also after a reconnect or
  lock/unlock of the same identity) until it is announced once as `pendingCompleted` or `pendingFailed`. A send
  times out after 30 s; one that still completes is announced once as `sentAnyway`. If the SDK has not answered
  60 s after the call, the send is released anyway; a later answer, or an SDK event that matches it by invoice or
  payment hash, is still announced. The history check matches by
  invoice or payment hash where known, otherwise only an unambiguous send of the same method and amount, and
  never a payment the wallet already knew or announced. It runs once more when such a payment arrives after it or
  the history cannot be read. Once the send is released, the one same-amount payment held for it is announced as
  `sentAnyway`, unless the last readable history showed several sends it could be; otherwise each held payment is
  announced once as `payment`. A send reported as failed that the SDK later announces as failed by invoice or
  payment hash is final: no later payment is taken for it. A send still open when the connection closes (reconnect,
  lock/unlock) moves to the next connection of the same identity: its history check runs there, and a completed
  send it could be is not counted as held at connect. Nothing is announced while the wallet is disconnected, and
  nothing of one identity is announced on another.
- **Private mode:** Spark private mode is turned on at every connect, never off.
- **Reports:** failure reports (`report` option) carry error classes and constructor names only. They never
  include a seed, a preimage or SDK error text. A failed SDK load throws `SparkSdkUnavailableError` with only the
  kind of the cause (`causeKind`), never the original error.
- **Login proofs:** `signMessage` refuses DFX login texts.

## Environments

The app build selects the environment (`'prd'`, `'dev'`, `'stg'` or `'loc'`). The WebAuthn RP ID, the DFX login message prefix
and the networks follow from it and are compiled-in constants:

| Environment | RP ID               | Login message prefix | Bitcoin  | EVM chains | Spark   |
| ----------- | ------------------- | -------------------- | -------- | ---------- | ------- |
| `prd`       | `app.dfx.swiss`     | none                 | mainnet  | mainnets   | mainnet |
| `dev`       | `dev-app.dfx.swiss` | `[dev]_`             | testnet4 | testnets   | mainnet |
| `stg`       | `stg-app.dfx.swiss` | `[stg]_`             | testnet4 | testnets   | mainnet |
| `loc`       | `localhost`         | `[loc]_`             | testnet4 | testnets   | mainnet |

DEV and STG are not subdomains of the PRD RP ID `app.dfx.swiss`: a page may run a ceremony for any registrable
parent of its own host, so code served below `app.dfx.swiss` could request the PRF output of a PRD passkey.

The Bitcoin column is the receive and change network. Linking a Bitcoin address, and the Bitcoin login
address, stay on mainnet BIP-84 receive index 0 in every environment. The API verifies only a mainnet address,
so a testnet receive address cannot be linked.

```typescript
import { RP_IDS, SIGN_MESSAGE_PREFIX, WALLET_NETWORKS } from '@dfx.swiss/wallet';

RP_IDS.prd; // 'app.dfx.swiss'
SIGN_MESSAGE_PREFIX.dev; // '[dev]_'
WALLET_NETWORKS.dev.bitcoin; // 'testnet4'
```

## Bitcoin regtest (test builds only)

A non-production build can use a local Bitcoin regtest chain next to its testnet4 account: HRP `bcrt`, coin type
`1'`, BIP-84 paths `m/84'/1'/0'/0/i` and `m/84'/1'/0'/1/i` (the derivation v1 labels are unchanged). Test networks
are allowed on DEV and STG, never in a production build, so regtest is gated per environment: PRD is always
refused; DEV, STG and LOC are enabled by default, and an app build may narrow that list with `regtestEnvs`.

The example below is the deprecated direct route (`EsploraClient` / `walletData`, local PSBT build). New code sends
through `BitcoinSend` on wallet-api, see [Passkey wallet on wallet-api](#passkey-wallet-on-wallet-api).

```typescript
import { DfxApiClient } from '@dfx.swiss/core';
import { EsploraClient, buildBitcoinSendPsbt, signBitcoinMessageBip322, signBitcoinPsbt } from '@dfx.swiss/wallet';

const regtest = keys.forBitcoinNetwork('regtest', { env }); // throws 'network-not-allowed' on PRD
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
`Bitcoin` on PRD, `BitcoinRegtest` on DEV, STG and LOC. PRD has no regtest at all.

## Passkey wallet on wallet-api

`WalletApiAuth` runs register, login, unlock and revoke against wallet-api (`/v1/wallet/*` on the DFX API host).
The WebAuthn options come from the server; the credential goes back with PRF results stripped; the seed is derived
from the PRF output on the device. Only the families `GET /v1/wallet/config` turns on are registered (Bitcoin only
at launch: no EVM or Spark address or proof is sent). On login, every stored address wallet-api holds is checked
against the seed, whether or not its family is on: a stored address of another seed is a seed mismatch and
nothing is registered, so an account never holds the addresses of two seeds. A stored Bitcoin address is compared
with this seed's receive index 0 on the network its prefix names (`bc1` mainnet, `tb1` testnet4, `bcrt1` regtest),
also when that is not the wallet's own network; an unknown prefix, or a network this environment may not derive
(regtest on PRD), is a seed mismatch as well. The same rule applies to the cached seed check address of `unlock()`
and `exportMnemonic()`. When `register()` recovers a finish whose answer was lost (or a 409
`PasskeyCredentialAlreadyRegistered`) by logging in, it reads the account's stored addresses first and returns
`seed-mismatch` without registering anything when one belongs to another seed. Outside PRD the Bitcoin network is regtest
(`walletApiBitcoinNetwork`), on PRD mainnet. The wallet-api token is a wallet session, not a DFX customer session.

`register({ walletName })` names the new passkey (`user.name` and `user.displayName`); without it the name is
`DFX Wallet <yyyy-mm-dd hh:mm>`. The name is trimmed and must be non-empty and at most 64 UTF-8 bytes (the length
WebAuthn guarantees for `user.name`, e.g. 16 emoji), without control characters, line/paragraph separators, lone
surrogates or bidi controls (`normalizeWalletName`); otherwise `register()` throws
`InvalidWalletNameError` (code `invalid-wallet-name`) before wallet-api or the authenticator is called.
`PasskeyCeremonies.createCredential` takes the same name as `userName`. The user handle is still the one wallet-api
chooses.

`BitcoinSend` sends Bitcoin on-chain: `prepare` on the server, verify the PSBT against the request and the reported
inputs, outputs and fee (`verifyBitcoinPrepare`), show `prepared.summary`, sign input `i` with the key of
`inputs[i].address` (`signBitcoinPsbt`), then `submit`. The signed txid must equal the prepared txid.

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
underpaid fee or a remainder not contained in the fee is refused. `rate` is the reported `feeRate`, a whole number
of sat/vB of at least 1 (as wallet-api reports rates; a fraction is refused), which must equal `feeRateSatPerVb` or,
for `fast`/`normal`/`slow` (default `normal`), be at most the `fees()` rate of that choice. Only the explicit
`feeRateSatPerVb` is limited to 1..1000 (refused before the server is called); a `fees()` class rate is a whole
number of at least 1 without that cap, so a class above 1000 sat/vB is the bound itself and only a prepare above
it is refused. The reported `feeRate`, `vsize` and `changeAddedToFee` must fit the PSBT. `maxFee`
adds an absolute cap. `send()` requires a `confirm` callback; show the fee there.

A failed `send()` must not be repeated: a new prepare spends other UTXOs and can pay twice. `submit` retries the
same `prepareId` on network errors, 408, 429 and 5xx (bounded, with backoff, until the prepare expires); wallet-api
answers a repeat with `alreadySubmitted: true`. When the outcome stays unknown, or the server answers with another
txid, it throws `BitcoinSubmitError` with code `submit-unknown`, carrying `prepared` and `signed`. Call
`send.submit(error.prepared, error.signed)` again on the same `BitcoinSend`, or look for `error.signed.txid` on
chain. `submit-refused` (a 4xx, nothing broadcast) is only reported while no attempt for that `prepareId` had an
unknown outcome; the `BitcoinSend` remembers lost answers per `prepareId`, so a 4xx on a resume (e.g. 410
`PrepareExpired`) stays `submit-unknown`. When resuming from a new instance, pass
`send.submit(prepared, signed, { outcomeUnknown: true })`.

```typescript
import { DfxApiClient } from '@dfx.swiss/core';
import { BitcoinSend, BitcoinSubmitError, PasskeyCeremonies, WalletApiAuth } from '@dfx.swiss/wallet';

const api = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1' });
const auth = new WalletApiAuth({ api: api.wallet, ceremonies: new PasskeyCeremonies('stg'), env: 'stg' });
const { token, keys, state } = await auth.login(); // or auth.register()
if (state !== 'unlocked' || !keys) throw new Error(state);

const send = new BitcoinSend({ api: api.wallet, keys, token }); // BitcoinRegtest on STG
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

`PasskeyAuth`, `DfxApiClient.passkey` and `DfxApiClient.walletData` still work against the backend routes, which are
being removed; they are deprecated.

## Local storage

Local wallet data (never secrets) is kept in IndexedDB (`dfx-wallet`) through the `KeyValueStore` interface;
`MemoryKeyValueStore` serves tests and platforms without IndexedDB.
