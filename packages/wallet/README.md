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
  `@ledgerhq/`, `ledger-bitcoin`, `@trezor/` and `bitbox-api` (exempt only as the extension below says); another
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
Trezor (`@trezor/connect-web`) and BitBox02 (`bitbox-api`), which open their own connections: to the device over
WebHID, WebUSB or Web Bluetooth, for Trezor to Trezor's Connect page (Connect 9: iframe and popup of
`connect.trezor.io`, or a self-hosted `connectSrc`; Connect 10: Suite web popup on `suite.trezor.io`) or Trezor Suite on
the desktop, and for BitBox02 without WebHID to the BitBoxBridge on `localhost`. They are used only to read
the account xpub and fingerprint, show an address and sign a PSBT that this package checked; no wallet data (balances,
history, UTXOs, fees, prices, previous transactions) comes from them, and nothing is broadcast through them: wallet
data still comes only from wallet-api, and the signed transaction goes to wallet-api. The check knows these modules
(`NETWORK_MODULES`) and exempts exactly one import per SDK, each in its own module of `src/hardware/sdk/`, listed
one by one in `HARDWARE_TRANSPORT_EXEMPTIONS` of `src/__tests__/wallet-api-only.test.ts`; every other finding in
`src/hardware/` counts, `KNOWN_VIOLATIONS` is unchanged, and the passkey wallet (`@dfx.swiss/wallet`) does not import
these modules. See
[Hardware wallets](#hardware-wallets).

The one exception of the rule is the DFX login for buy and sell in the app. It does not cover wallet data: balances,
history, prices, fees, and the blocklist never come through the DFX API, so `DfxData`, `PricePolicy`, and `Blocklists`
stay violations. There is no exception for Spark: the Breez SDK runs in the sync service of wallet-api, and the
device only signs and talks only to wallet-api (see [Spark device signer](#spark-device-signer)). The device still
imports the SDK module for its local signers (`defaultExternalSigners`), so `spark/loader.ts` stays listed; those
signers only compute and open no connection, which `src/__tests__/spark/spark-real-sdk.test.ts` proves with the real
SDK (every network path replaced by a failing spy).

## Installation

```bash
npm install @dfx.swiss/wallet
```

The package ships ES2020 ES modules for browsers and needs no Node polyfills. It depends on Breez SDK Spark
(`@breeztech/breez-sdk-spark`, pinned to `0.27.2`) but loads it only on first use and only behind the Spark switch,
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
**The device only signs and talks only to wallet-api** (`/v1/wallet/spark/*` through `WalletApi`). It is always on
mainnet (D28). The mnemonic and every private key stay on the device; DFX sees the Spark balance and history in its
own database, as it does for Bitcoin. This holds for Spark unchanged; the only seed that leaves the device is an imported
seed, and only as ciphertext (section "Imported seeds").

- **Switch (off by default):** Spark runs only with `enabled: true`. Pass `families.spark` of wallet-api's
  `GET /v1/wallet/config` (set per environment in wallet-api's configuration). While it is off, `SparkDeviceSession.connect` ends
  at once in state `stopped` with `disabled`, and `SparkDeviceSigner.open` throws `spark-disabled`: the SDK is not
  loaded, the mnemonic is not read, and no request is sent, neither to wallet-api nor anywhere else
  (`src/__tests__/spark/spark-switch.test.ts`). The loader is internal: the package exports no function that loads
  the SDK past the switch.
- **Signer, no connection:** `SparkDeviceSigner` creates the SDK's local signers with
  `defaultExternalSigners(keys.mnemonic(), null, 'mainnet', 1)`; the SDK identity must equal `keys.sparkIdentity()`
  (account 1, `m/8797555'/1'/0'`), otherwise `spark-identity-mismatch`. The signers only compute and open no
  connection: `src/__tests__/spark/spark-real-sdk.test.ts` runs the real SDK 0.27.2 with `fetch`, `WebSocket`,
  `XMLHttpRequest`, `EventSource` and `net.Socket.connect` replaced by failing spies and checks the identity and
  signatures of a known-answer mnemonic. The SDK connect of the former on-device `SparkWallet` (#275) is removed.
  In the browser, starting the SDK's WebAssembly loads its `.wasm` file from the app's own build (the bundler's asset
  URL); no other request is made.
- **Session:** `SparkDeviceSession.connect(keys)` opens the signer, announces the session (`PUT session` with the
  identity public key), then long-polls `GET sign-requests?waitSeconds=25` (the poll is also the heartbeat), decides
  each request with `decideSignRequest`, signs or refuses, and answers (`POST sign-requests/:id/answer` or
  `/refusal`). It pauses while the page is hidden or offline and stops for good when the key ring is wiped (lock,
  pending requests are refused with `locked`), when wallet-api answers that Spark is off, the identity does not
  match or the wallet session is invalid; every stop or pause ends the session (`DELETE session`) and frees the
  signer. Other errors back off from 2 s to 60 s with ±20 % jitter. The newest `connect`/`disconnect` call wins. Call
  `disconnect()` when the wallet locks; otherwise the session notices the wiped key ring at its next round.
- **Policy (spike 6.2):** every sign request names the job of the sync service that caused it. The device signs
  `signAuthenticationChallenge` only for job `session`, `prepareClaim` only for `claim`, `prepareLightningReceive`
  (BOLT11) and `signSparkInvoice` (Spark address, sats only) only for a `receive` the user started on this device,
  `prepareTransfer` only as a leaf swap whose receiver is the pinned SSP identity, and `signFrost` and
  `signLeafRefundSpend` only inside one of these jobs (a `receive` or `send` job must be one of this device).
  Public keys (`getIdentityPublicKey`, `getPublicKeyForLeaf`) are answered. `signMessage` is signed only in the job
  `address`, for the Lightning address below; it refuses every other message. It always refuses the static-deposit
  methods (`getStaticDepositPublicKey`, `prepareStaticDeposit`, `prepareStaticDepositClaim`, static-deposit refunds:
  they would reveal the deposit secret), watchtower recovery and token methods, and every call of the Breez signer
  (its allow-list of derivation paths is empty and never contains `m`, the identity key). On every call that signs
  bytes the caller chooses with the identity key (`signMessage`, `signAuthenticationChallenge` and the `userStatement`
  of `prepareStaticDepositClaim`, `startStaticDepositRefund` and `startWatchtowerExitRecovery`) it refuses, under every
  job, bytes with the title of wallet-api's Spark identity proof and a DFX login text, and on all of them but
  `signMessage` every message form of the LNURL server (`isLnurlServerMessage`: bytes that start with `breez-lnurl:`,
  and the forms from before `v2`). Refusal codes: `policy`, `unknown-method`, `invalid-request`, `locked`. A refusal
  never signs.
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
  `{ "$bigint": "<decimal>" }` (`encodeSparkJson`, `decodeSparkJson`).
- **Receiving:** `receive({ method: 'bolt11' | 'sparkAddress', amountSats?, description? })` creates the receive and
  waits (up to 60 s) for its payment request. Only receives started this way get their signatures.
- **Sending (spike 6.1):** `send({ destination, amountSats?, maxTotalSats }, confirm)` reads the destination on the
  device (`parseSparkDestination`: plain mainnet Spark address or mainnet BOLT11 invoice, the two destinations
  wallet-api accepts; Lightning addresses, LNURL strings, Bitcoin addresses, Spark invoices and BIP-21 URIs are
  refused, as wallet-api refuses them), creates the send, waits until the sync service has prepared it, and checks the
  package with `checkSparkSend` before anything is signed: the target equals the confirmed destination; the receiver
  of the transfer is the identity inside the confirmed Spark address, or for Lightning the SSP identity pinned in the
  client
  (`SPARK_SSP_IDENTITY_PUBLIC_KEY`, from `defaultConfig('mainnet')` of SDK 0.27.2); a BOLT11 amount is read from the
  invoice on the device (`decodeBolt11`), an amount-less invoice takes the amount the user entered; amount plus fee
  stay within `maxTotalSats`; the package has not expired. Then `confirm` shows amount and fee, the device signs
  `package.prepareTransfer` and posts the signature. A mismatch throws `SparkSendMismatchError`; nothing is signed.
  A prepared send the device does not sign (mismatch, declined, signing failed) is closed at once with
  `POST send/:id/refusal` (`policy`, `user-declined` or `invalid-request`), so it no longer counts as open.
  What the device cannot check is the value of each leaf (the package names leaves by id only): a dishonest server
  could move more value than confirmed, but only to the confirmed receiver or the SSP.
- **Reports:** a failed SDK load throws `SparkSdkUnavailableError` with only the kind of the cause (`causeKind`), never
  the original error. Sign request outcomes (`signRequest` event) carry id, job, method and refusal code only.

```typescript
import { DfxApiClient } from '@dfx.swiss/core';
import { SparkDeviceSession } from '@dfx.swiss/wallet';

const api = new DfxApiClient({ apiUrl }).wallet; // after WalletApiAuth login
const { families } = await api.config();
// `env`: the environment of the app build; without it the Lightning address stays `off`.
const spark = new SparkDeviceSession({ enabled: families.spark, api, token, env: 'prd' });
await spark.connect(keys); // stays `stopped`/`disabled` while families.spark is false

const { wallet } = await spark.state(); // balance from wallet-api's database
const invoice = await spark.receive({ method: 'bolt11', amountSats: 1000 });
await spark.send({ destination, amountSats: 1000, maxTotalSats: 1010 }, (prepared) =>
  confirmOnScreen(prepared.amountSat, prepared.feeSat),
);
await spark.disconnect();
```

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

DEV and STG are not subdomains of the PRD RP ID `app.dfx.swiss`: a page may run a ceremony for any registrable
parent of its own host, so code served below `app.dfx.swiss` could request the PRF output of a PRD passkey.

The Bitcoin column is the receive and change network of the DFX API passkey path (`PasskeyAuth`). Linking a Bitcoin
address, and the Bitcoin login address, stay on mainnet BIP-84 receive index 0 in every environment. The API verifies
only a mainnet address, so a testnet receive address cannot be linked. The wallet-api wallet does not use this column;
its network follows the next section.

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
regtest experiment of its own (the Waystone wallets below run on DEV's regtest node and need `regtestEnvs` naming
`dev`); the network of the wallet-api wallet is never regtest in a hosted environment.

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
`Bitcoin`, or `BitcoinMutinynet` in testnet mode, on DEV, STG and PRD, `BitcoinRegtest` on LOC. PRD has no regtest at
all.

## Waystone / P2MR regtest experiment

An experiment with the output type of the Waystone proposal
([Delving Bitcoin](https://delvingbitcoin.org/t/waystone-bitcoin-cryptography-upgrade-proposal/3789)): Pay-to-Merkle-Root,
BIP-360 version 0.13.0 at `bitcoin/bips@01b72c1d9261c9c8fef2708387824180c217ee4f` (`P2MR_SPEC`). It runs only where
wallet-api offers it (its switch `waystoneRegtest`, `features.waystoneRegtest` of `GET /v1/wallet/config`) and only in an
environment that admits regtest; PRD is refused in code whatever the lists say.

What it does (`WaystoneRegtestExperiment.run()`):

1. It makes a disposable secp256k1 key from the CSPRNG. The key is never derived from the wallet seed, never stored and
   never sent, and it is zeroed when the run ends. The experiment needs no key of the wallet, so a password session and
   a PRF session run it alike.
2. wallet-api (`POST /v1/wallet/waystone/regtest/prepare`) answers the P2MR output of a two-leaf tree over the key's
   x-only public key (`<key> OP_CHECKSIG`, and `144 OP_CHECKSEQUENCEVERIFY OP_DROP <key> OP_CHECKSIG`, both leaf version
   0xc0) and an unsigned spend of a synthetic output that is not on any chain.
3. The device computes all of it itself (`waystoneRegtestSpend` of `@dfx.swiss/waystone`) and signs only when
   wallet-api's answer is exactly that; otherwise it signs nothing (`waystone-prepare-mismatch`).
4. It checks its witness and a witness with a tampered signature with `checkP2mrInput` of `@dfx.swiss/waystone`, and
   has wallet-api check both (`POST /v1/wallet/waystone/regtest/verify`). Nothing is broadcast; there is no route for
   it.

`runWaystoneOfflineDemo({ config, env, keyType })` is the wallet's entry to the experimental offline Waystone signing
demo (`signWaystoneDemo` of `@dfx.swiss/waystone`, labelled `experimental-offline-demo`, no interoperability or
consensus claim, assumptions in `WAYSTONE_DEMO_ASSUMPTIONS`): it runs only while `config` (`GET /v1/wallet/config`)
reports wallet-api's switch `waystoneRegtest` on (an absent switch or config is off, `waystone-feature-disabled`), only
in environments with regtest, makes fresh synthetic keys from the CSPRNG for each run and zeroes them afterwards; it
makes no request.

`WaystoneLiveWallet({ api, env, regtestEnvs, config, keyType })` is the live regtest path of the same demo leaf
(experimental rules on wallet-api's isolated regtest node, not Bitcoin consensus). It refuses to be made while
`config` does not report the switch `waystoneRegtest` on (`waystone-feature-disabled`) or the environment admits no
regtest (`waystone-regtest-unavailable`, always on PRD), before it makes a key. It then makes disposable keys from the
CSPRNG (never from the wallet seed), keeps them only in memory and zeroes them on `dispose()`; it needs no key of the
wallet, so a password session and a PRF session use it alike. All requests go to wallet-api (`WalletApi`, routes
`/v1/wallet/waystone/regtest/live/*`):

- `address()` registers its P2MR address (`ownAddress`: leaf 0 the demo leaf `<flag || key> OP_CHECKSIG`, leaf 1 the
  same after `144 OP_CHECKSEQUENCEVERIFY OP_DROP`, both leaf version 0xc2) with key type and public key and answers
  `{ address, scriptPubKey, keyType }`; an answer of wallet-api with another address, scriptPubKey or key type is
  `waystone-live-address-mismatch`;
- `faucet()` asks wallet-api's faucet for regtest coins and answers `{ requestId, status: 'queued' }`; `account()`
  answers wallet-api's account unchanged (`WaystoneLiveAccount`: coins, faucet budget and requests, payments, the
  node's state; amounts in sats);
- `send({ destination, amountSats })` takes only a regtest P2MR address (`waystone-live-destination-invalid`) and whole
  sats of at least `WAYSTONE_LIVE_MIN_AMOUNT_SATS` (1000, `waystone-live-amount-invalid`), has wallet-api prepare the
  payment and checks it before it signs anything: it spends only coins of the own address that the account lists,
  pays exactly the destination and the change to the own address, the fee is at most `WAYSTONE_LIVE_MAX_FEE_SATS`
  (1000), and every input reveals the own leaf 0 with its control block under the own key version and SIGHASH_ALL;
  otherwise `waystone-live-prepare-mismatch` and nothing is signed. It signs each input with `signWaystoneDemoInput` of
  `@dfx.swiss/waystone`, checks every witness with `checkWaystoneDemoInput` (a refusal is also
  `waystone-live-prepare-mismatch`) and submits; it answers `{ paymentId, txid, status: 'queued' }`.

`faucet()` and `send()` before a successful `address()` fail with `waystone-live-no-address`, every call after
`dispose()` with `waystone-live-disposed`. Its `WalletError.code`s, complete (`WaystoneLiveErrorCode`):
`waystone-feature-disabled`, `waystone-regtest-unavailable`, `waystone-node-unavailable` (503
`WaystoneNodeUnavailable`), `waystone-faucet-limited` (429; `cause` is the `ApiException` with `retryAfter`),
`waystone-live-address-mismatch`, `waystone-live-no-address` (also 409 `WaystoneAddressMissing`),
`waystone-live-destination-invalid`, `waystone-live-amount-invalid` (also 400 `WaystoneAmountInvalid`),
`waystone-live-insufficient-funds` (422), `waystone-live-utxo-locked` (409), `waystone-live-prepare-expired` (410,
also 404 `WaystonePrepareNotFound`), `waystone-live-prepare-used` (409), `waystone-live-submit-refused` (400
`WaystoneTransactionMismatch` or `WaystoneWitnessInvalid`), `waystone-live-prepare-mismatch`,
`waystone-live-disposed`, and `waystone-request-failed` for anything else (also a key type the demo does not have).
The types `WaystoneLiveAccount`, `WaystoneLiveAddress`, `WaystoneLiveFaucet`, `WaystoneLiveFaucetEntry`,
`WaystoneLivePayment`, `WaystoneLiveUtxo`, `WaystoneLiveSendResult`, `WaystoneLiveKeyType` and
`WaystoneLiveErrorCode` are exported from the package root. It never sends `stableAddress`, so a disposable address
gets no welcome grant.

`WaystoneSharedWallet({ api, keys, env, regtestEnvs, config, confirmPayment, keyType })` is the wallet's own, stable
identity on the same shared DEV network (version `WAYSTONE_SHARED_VERSION`, `waystone-shared/v1`): one key type
(`secp521r1`) and one P2MR address per wallet. Its key comes from the unlocked `KeyRing`'s BIP-39 seed by
`WAYSTONE_SHARED_V1` (HKDF-SHA-512 with salt `dfx.swiss/waystone-shared/hkdf/v1` and info `regtest|secp521r1|0`, 128
bytes, reduced to a P-521 scalar with `mapHashToField` of `@noble/curves`; vectors in
`src/__tests__/fixtures/waystone-shared-v1.json`, frozen like the other derivations), so the address is the same after a
lock and unlock, a reload and a recovery of the same wallet, differs from wallet to wallet, and is independent of every
key of the ring's chains. The secret key exists only while a payment is signed and is wiped right after; the object keeps
the public key, the address and the ring. It refuses to be made outside `WAYSTONE_SHARED_ENVS` (`dev` only) or where
regtest is not allowed (`waystone-shared-unavailable`, always on PRD), while the switch `waystoneRegtest` is off
(`waystone-feature-disabled`), for another key type (`waystone-shared-key-type`), without `api` or `confirmPayment`
(`waystone-request-failed`) and for a wiped ring (`waystone-shared-locked`). Once the ring is wiped (the lock) or after
`dispose()` every call fails with `waystone-shared-locked`.

- `address()` registers the address with `stableAddress: true` (wallet-api creates a new account's once-only welcome
  grant then) and answers `{ address, scriptPubKey, keyType, welcomeGrant }`, `welcomeGrant` `null` without one; call it
  on every open of the wallet;
- `account()` answers wallet-api's account unchanged, `waystone-live-address-mismatch` when it lists another address;
- `send({ destination, amountSats })` checks the prepared payment as `WaystoneLiveWallet` does, then asks the
  established payment confirmation: `confirmPayment(payment)` gets a `ConfirmableBitcoinPayment` with `blockchain`
  `BitcoinRegtest` (`WAYSTONE_SHARED_CONFIRMATION_BLOCKCHAIN`), the `prepareId` and the txid computed on the device, plus
  `version`, `from`, `destination`, `amountSats`, `feeSats` and `changeSats` for the review screen. So
  `(p) => walletApiAuth.transactionConfirmation(token, p, credentialId)` and `emailPasswordConfirmer(...)` serve as the
  gate unchanged (`confirm/begin` of `BitcoinRegtest` for that `prepareId`). It answers the standard confirmation
  (`WalletTransactionConfirmation` or `WalletEmailTransactionConfirmation`), which goes with `waystoneLiveSubmit`, or
  `undefined` only while `config` reports `transactionPasskeyConfirmation` off. A rejection or cancelled ceremony,
  `undefined` while the switch is on, or an answer that is no confirmation is `waystone-shared-confirmation-refused`, and
  nothing is signed. It then signs, checks every witness and submits; it answers `{ paymentId, txid, status,
confirmedTxid }`. wallet-api's refusal of the confirmation (`TransactionConfirmationRequired`,
  `TransactionConfirmationInvalid`) is `waystone-shared-confirmation-rejected`, another txid than the confirmed one
  `waystone-shared-txid-mismatch`. There is no faucet call.

Its codes (`WaystoneSharedErrorCode`) are those above and the codes of `WaystoneLiveWallet` except
`waystone-faucet-limited` and `waystone-live-disposed`. `dispose()` drops the object's only reference to the ring.

`WaystoneTripleWallet.open({ api, keys, env, regtestEnvs, config, confirmPayment }, { signal })` is the wallet's stable
identity of the DFX test network v2 on the shared DEV network (version `WAYSTONE_TRIPLE_VERSION`, `waystone-triple/v2`),
the one the app uses in place of `WaystoneSharedWallet`: one key type only, `secp256k1+secp521r1+shrincs` (flag 0xa7 of
`@dfx.swiss/waystone`, all three signatures required), one P2MR address of a single leaf per wallet. There is no
key-type option (another type given anyway is `waystone-triple-key-type`) and no path to the keys of version 1, whatever
wallet-api holds for the account; coins of the version 1 address stay there. Its three keys come from the ring's BIP-39
seed by `WAYSTONE_TRIPLE_V2`, beside the frozen version 1: HKDF-SHA-512 with salt `dfx.swiss/waystone-triple/hkdf/v2`
and one info per key (`regtest|secp256k1+secp521r1+shrincs|secp256k1|0`, `...|secp521r1|0`, `...|shrincs-seed|0`), the
first two reduced to scalars with `mapHashToField`, the third the 48-byte SHRINCS seed (vectors computed independently
by `scripts/waystone-triple-v2-kat.py` in `src/__tests__/fixtures/waystone-triple-v2.json`). `open()` is asynchronous
because it loads the SHRINCS WebAssembly module embedded in `@dfx.swiss/waystone`; it refuses as the constructor of
`WaystoneSharedWallet` does (codes `waystone-triple-*`), `waystone-triple-shrincs-unavailable` when the module does not
instantiate, `waystone-triple-locked` when the ring is wiped meanwhile and `waystone-triple-aborted` when `signal`
aborts; nothing is derived then. Every secret (the three keys, the SHRINCS seed and secret key) exists only during one
synchronous call and is wiped right after; the object keeps the public keys, the address, the module and the ring.

`address()`, `account()` and `send()` work as for `WaystoneSharedWallet`, with these differences: `address()` registers
the key type `secp256k1+secp521r1+shrincs` and the 146-byte public key (secp256k1 || secp521r1 || SHRINCS);
`account()` also refuses an account of another key type; `send()` accepts a prepare of at most 8 inputs whose fee is
at most max(1000 sats, 2 sat/vB (`WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB`) of the exact signed size,
`waystoneTripleSignedVsize`), signs every input with all three keys, checks every witness with the node's rules and
that the txid is unchanged, and only then submits. The payment confirmation is the same gate, with `version`
`waystone-triple/v2`. A PRF session and a password session open the same ring and get the same identity; no key of the
secrets slot is needed. Its codes are `WaystoneTripleErrorCode`.

All P2MR, spend and signing logic, its vectors and the demo's assumptions are in `@dfx.swiss/waystone`
([its README](../waystone/README.md)); this package holds only the glue above and re-exports the constants an app shows
(`P2MR_SPEC`, `WAYSTONE_UNSUPPORTED`, `WAYSTONE_DEMO_KEY_TYPES`, `WAYSTONE_DEMO_ASSUMPTIONS`).

Errors (`WalletError.code`): `waystone-regtest-unavailable` (environment, or wallet-api serves no regtest),
`waystone-feature-disabled` (wallet-api's switch is off), `waystone-prepare-mismatch`, `waystone-request-failed`,
`waystone-demo-invalid-key-type`, `waystone-demo-failed`.

## Passkey wallet on wallet-api

`WalletApiAuth` runs register, login, unlock and revoke against wallet-api (`/v1/wallet/*` on the DFX API host).
The WebAuthn options come from the server; the credential goes back with PRF results stripped; the seed is derived
from the PRF output on the device. Only the families `GET /v1/wallet/config` turns on are registered (no address or
proof of a family that is off is sent). When the config carries the `networks` table (`WalletConfig.networks` of
`@dfx.swiss/core`, read with `isWalletNetworkEnabled`), each address also needs its own network to be exactly `true`:
the Bitcoin address of a ring only on the wallet-api network of that ring's `bitcoinNetwork` (no fallback to another
Bitcoin network), the EVM address on `Ethereum`, the Spark identity on `Spark` or `Lightning`; with only `Waystone` on,
the sign-in opens the wallet and writes no address. The result's `networks` holds the table as read. Without the table
(an older wallet-api) the families decide alone. The Waystone wallets run only while `Waystone` is `true` as well
whenever the table is there (`isWaystoneOffered`). The table holds the effective values of wallet-api's per-network
switches; the packages have no switch or network list of their own, so switching a network there needs no change here. A Spark address is stored only with the proof that the device holds its
identity key (wallet-api docs/spark-spike.md, section 9): a challenge of `POST /v1/wallet/spark/identity-challenge`
for the account and the purpose `address`, whose message the device checks and signs with the ring's Spark identity
key, sent as `challenge` and `signature` in `PUT /v1/wallet/addresses`; a refusal as invalid is repeated once with a
fresh challenge. The proof names the wallet account: `register()` and `login()` take it from their answer, and
`syncAddresses(token, keys, families?, accountId?)` needs it as its last argument (otherwise the Spark address fails
with `spark-account-missing`; Bitcoin and EVM are stored as before). The key is the same for PRF, password and e-mail
accounts. On login, every stored address wallet-api holds is checked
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
BIP-49 and BIP-44 accounts are open). Against such an account every check below runs unchanged, and in addition every
input and every output to the account's change chain must carry a BIP-32 derivation with the account's fingerprint
and a path below its account path that derives to the script (`missing-derivation`); the change must be named on the
change chain. A payment to an own receive address (`allowOwnDestination`) carries no derivation, as wallet-api builds
it, and is shown and signed like any other destination. After `confirm`, `send()` (or `signAsync`) passes the checked PSBT and its context (network, account,
summary, the path and public key of every input and own output) to the signer, takes from the answer only the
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

wallet-api reserves the coins of a prepared payment for its lifetime (10 minutes). A payment that will not be
submitted is released with `send.cancel(prepareId)` (`POST prepare/:prepareId/cancel`): its coins are free for the
next prepare at once, and a later submit of it answers 410 `PrepareExpired`. A repeat answers the same; wallet-api
refuses with 404 `PrepareNotFound` (not this wallet's, or unknown) and 409 `PrepareAlreadySubmitted` (a submitted
payment is never released); 503 `SpendLockBusy` means try again. `send()` and `prepare()` release by themselves,
best-effort, every payment they will not submit: the `fees()` rate of the chosen class is missing or cannot be read,
this device refuses the server's PSBT (`prepare-mismatch`), the user declines or `confirm` throws, or signing fails
(`txid-mismatch`). A failed release never hides that outcome; the coins then come free when the prepare expires.

An unconfirmed payment of the wallet can be cancelled (wallet-api feature `bitcoinCancel`, 403 `WalletFeatureDisabled`
while it is off): `send.cancelPayment(txid, confirm)`, or `send.prepareCancel(txid)` followed by `sign` and `submit`.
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
signs; without `originalTransaction` nothing about the payment is proven and `replaced` is absent. It is released, signed and
submitted like a payment (`send-cancelled`, `txid-mismatch`, `BitcoinSubmitError`); only a ring of keys cancels
(`async-signer` otherwise). The state of the replacement is wallet-api's: `cancellation` of the outgoing row and its
status `replaced`.

An unconfirmed transaction can be sped up (wallet-api feature `bitcoinSpeedUp`, 403 `WalletFeatureDisabled` while it
is off): `send.speedUp({ direction, txid }, confirm, { feeRateSatPerVb, addresses, maxFee })`, or `send.prepareSpeedUp`
followed by `sign` and `submit`. `outgoing` replaces a payment of the account with the same amount to the same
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

`send`, `cancelPayment` and `speedUp` confirm, sign and submit through one private method of `BitcoinSend`
(`confirmSignSubmit`): a check that must hold before every signature of the wallet belongs there.

A failed `send()` must not be repeated: a new prepare spends other UTXOs and can pay twice. `submit` retries the
same `prepareId` on network errors, 408, 429 and 5xx (bounded, with backoff, until the prepare expires); wallet-api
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
prepared payment and signs nothing. With a gate, `sign` and `signAsync` sign only a
payment whose gate succeeded on the same instance, once per success: same `prepareId`, and the prepared `txid` and the
txid of the PSBT they are handed are both the confirmed one. They read the PSBT once and sign (or hand the signer)
exactly those bytes, so a `prepared` object whose PSBT changed after the gate is `confirmation-required` before any key
or signer sees it. Every other signature is `confirmation-required`, also while the gate still runs. `cancel()` drops an unused success. A run of the gate whose
payment is released while it runs (`cancel()` while the passkey dialog is open, or a later run for the same payment
that rejects and releases it), or that a later run for the same payment replaced, records no success when it resolves:
its `transactionConfirmation()` throws `send-cancelled` and nothing is signed. A new run also voids an earlier unused
success of the same payment. Another flow that signs a prepared payment (for example a speed-up) calls the gate with one line,
`const confirmation = await send.transactionConfirmation(prepared)`, then `send.sign(prepared)` and
`send.submit(prepared, signed, confirmation ? { confirmation } : undefined)`. `BitcoinSubmitError.confirmation` keeps the
confirmation: `send.submit(error.prepared, error.signed, { confirmation: error.confirmation })` resubmits the same signed
payment without a second ceremony. wallet-api's refusals `TransactionConfirmationRequired` and
`TransactionConfirmationInvalid` (nothing queued) release the prepared payment when the instance has a gate or the
submit carried a confirmation; without either a `BitcoinSend` keeps it, as for every other final refusal. After an
attempt with an unknown outcome for the same `prepareId` (a lost answer, or `{ outcomeUnknown: true }`), these two
refusals prove nothing: the earlier attempt may still reach wallet-api's queue and has used the confirmation up. Then
`submit` throws `submit-unknown` with `refusal`, releases nothing, and the app asks `send.outcome(prepareId)` (409
`PaymentNotSubmitted`: nothing was sent) instead of telling the customer that nothing was sent.
The ceremony is the same for a PRF session and a password session: it asks no password and opens no secret.
`BitcoinSend` with a hardware `signer` runs the same gate before `signPsbt`. A DFX Ultra payment has no class of its
own here: its client confirms after the review with
`WalletApiAuth.transactionConfirmation(token, { blockchain, prepareId: preparedId, txid: bitcoinPsbtTxid(psbt) }, credentialId)`,
where `psbt` is the PSBT it checked, and passes the answer as `confirmation` to `WalletApi.ultraSubmit`, which wallet-api
checks like a Bitcoin submit. `SparkDeviceSession.send` takes no passkey confirmation: while wallet-api's
`transactionPasskeyConfirmation` is on, wallet-api refuses every Spark send, `POST spark/send` and
`POST spark/send/:id/signature` answer 403 `TransactionConfirmationRequired` and store nothing, so `send()` throws that
refusal (wallet-api README, "Transaction confirmation"). When the feature is switched on after the send was prepared,
`send()` has already signed the transfer on this device when the signature route answers 403: the signed transfer is
only in the memory of that call and is dropped with the error, wallet-api stored no signature, so the sync service
publishes nothing, and the prepared send expires at wallet-api. Nothing signed leaves the device.
`SparkDeviceSession` answers wallet-api's sign requests by itself (`decideSignRequest`,
`src/spark/device/spark-sign-policy.ts`), within the job wallet-api names (`session`, `claim`, `receive`, `send`,
`address`), and
runs no gate for any of them. What the policy checks: `signAuthenticationChallenge` only in job `session`;
`prepareClaim` only in job `claim`; `prepareLightningReceive` and `signSparkInvoice` only in a `receive` the user
started on this device and only of its own kind (sats only for an invoice); `prepareTransfer` only to the pinned SSP; a
`receive` or `send` job only when it names a receive or send of this device; an `address` job only for the row
wallet-api answers `pending`, and it signs only the register message of the device's own Lightning address.
Within any other bound job, also `session` and `claim`, the device answers `signFrost` and `signLeafRefundSpend` (`default: ALLOW`) without reading what they pay:
for them the policy checks the job, not the payee. wallet-api's `transactionPasskeyConfirmation` does not refuse the
jobs `session`, `claim` and `receive`. The `send` job is part of a send the user started with `send()`, a transaction
that pays someone else: it is covered by that send's refusal while wallet-api's switch is on (above: wallet-api refuses
the send and stores nothing), not by being exempt.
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

`PasskeyAuth`, `DfxApiClient.passkey` and `DfxApiClient.walletData` still work against the backend routes, which are
being removed; they are deprecated.

## Hardware wallets

Ledger, Trezor and BitBox02 sign Bitcoin payments of a BIP-84 account; the private keys never leave the device.
Each signer is a subpath export of its own, apart from the passkey wallet (`@dfx.swiss/wallet` itself never references
a device SDK), and needs only the SDKs of its device, which are optional peer dependencies:

| Import                                  | Signer            | Install                                            |
| --------------------------------------- | ----------------- | -------------------------------------------------- |
| `@dfx.swiss/wallet/hardware/ledger`     | `LedgerSigner`    | `@ledgerhq/hw-transport-webhid`, `ledger-bitcoin`  |
| `@dfx.swiss/wallet/hardware/ledger-ble` | `LedgerBleSigner` | `@ledgerhq/hw-transport-web-ble`, `ledger-bitcoin` |
| `@dfx.swiss/wallet/hardware/trezor`     | `TrezorSigner`    | `@trezor/connect-web` (9.4+ or 10)                 |
| `@dfx.swiss/wallet/hardware/bitbox02`   | `BitBox02Signer`  | `bitbox-api` (0.13)                                |
| `@dfx.swiss/wallet/hardware`            | none              | nothing: errors, types, `hardwareSupport()`        |

Each SDK is loaded through one dynamic import in its own module of `src/hardware/sdk/`, which only its signer imports,
and only when the signer connects. A bundler resolves every `import()` of the modules it bundles at build time, so an
app bundles, and must install, exactly the SDKs of the subpaths it imports; a subpath whose SDK is missing fails the
build with "Module not found", the others are unaffected (checked with webpack 5 for every subpath). A missing or
broken SDK at runtime is `HardwareSdkUnavailableError` (`hardware-sdk-unavailable`, only the kind of the cause).

Required versions: `ledger-bitcoin` 0.2.3 or 0.3 (same API), the Ledger transports 6.30+ (WebHID) and 6.29+ (Web
Bluetooth), `@trezor/connect-web` 9.4+ or 10, and `bitbox-api` 0.13: versions before 0.7 have no regtest coin
`rbtc`, which every non-production build uses, and only 0.13 was checked; an app on `bitbox-api` 0.2.x upgrades to
0.13. The device SDKs open connections of their own; that is the one extension of the wallet client rule, for device
transport only (section [Wallet client rule](#wallet-client-rule-binding)).

Every signer (`LedgerSigner`, `LedgerBleSigner`, `TrezorSigner`, `BitBox02Signer`) is a `BitcoinPsbtSigner` with:

- `connect()`: opens the device, reads the master fingerprint and the account xpub of `m/84'/coin'/account'`
  (`account`, default 0) and returns the `BitcoinWatchAccount`; an xpub that is not that node on the network is
  `invalid-xpub` (for example the Ledger app of the other network);
- `showAddress(chain, index)`: shows the receive (0) or change (1) address on the device and returns it only after it
  matched the address derived from the xpub (`hardware-address-mismatch`); show the receive address this way before
  handing it out;
- `signPsbt(psbt, context)`: signs the PSBT `BitcoinSend` checked, for the connected account only
  (`hardware-account-mismatch`); the device shows outputs and fee and the user confirms there;
- `disconnect()`.

A refusal on the device is `hardware-cancelled`, any other device failure `hardware-device-error` (the SDK's error as
`cause`), an answer that is not what was asked `hardware-invalid-answer`. Registration with wallet-api: today the
account's `descriptor()` (`wpkh([fingerprint/84h/coin h/account h]xpub…/<0;1>/*)#checksum`) with
`bitcoinRegisterDescriptor` (without `importId`). `BitcoinSend` with a signer asks `prepare` for `bip32Derivation: true`
by itself (wallet-api feature switch `hardwareWallets`, 403 `WalletFeatureDisabled` while it is off; 422
`DerivationUnknown` for addresses of no registered descriptor), so every input and the change carry the BIP-32
derivation the checks require. The account's `originKey()` (`[fingerprint/84'/coin'/account']xpub…`) is the
`extendedKey` of an `xpub` wallet with script type `wpkh`, the registration once wallet-api also takes the derivations
of `xpub` wallets.

```typescript
import { BitcoinSend } from '@dfx.swiss/wallet';
import { LedgerSigner } from '@dfx.swiss/wallet/hardware/ledger';

const ledger = new LedgerSigner({ bitcoinNetwork: 'mainnet' }); // or TrezorSigner({ ..., manifest }), BitBox02Signer
const account = await ledger.connect();
await ledger.showAddress(0, 0); // the user compares the address on the device
const send = new BitcoinSend({ api: api.wallet, account, signer: ledger, token });
await send.send({ addresses, changeAddress: account.bitcoinAddress(1, 0).address, destination, amount }, confirm);
```

What each device does:

| Device   | SDK (peer dependency)                                                              | Transport                                                                                                                 | Networks (app / coin)                                                                                 | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ledger   | `@ledgerhq/hw-transport-webhid` or `-web-ble`, `ledger-bitcoin` (Bitcoin app 2.1+) | WebHID (USB, `LedgerSigner`); Web Bluetooth (`LedgerBleSigner`): Nano X, Stax, Flex                                       | mainnet: app "Bitcoin"; testnet4, Mutinynet and regtest: app "Bitcoin Test" (shows `tb1` for regtest) | Standard wallet policy `wpkh(@0/**)`, no registration. Needs every input's previous transaction and the derivation of inputs and change. `@ledgerhq/hw-transport-web-ble` is deprecated upstream.                                                                                                                                                                                                                                                                                                                    |
| Trezor   | `@trezor/connect-web` 9.4+ or 10                                                   | Trezor Connect (9: iframe and popup of `connect.trezor.io`; 10: Suite web popup or Trezor Suite), WebUSB or Trezor Bridge | `btc`, `test` (testnet4, Mutinynet), `regtest`                                                        | `manifest` required. Master fingerprint: `rootFingerprint` of the account node where Connect answers it (Connect 10 with firmware that reports it), otherwise the parent fingerprint of the depth 1 node `m/0'`, requested without `coin` (Connect refuses a path shorter than 3 levels with a coin) and exported by the firmware without a warning. The PSBT is passed as inputs with paths, change with its path and every previous transaction (`refTxs`), so Connect needs no blockchain backend; `push: false`. |
| BitBox02 | `bitbox-api` (WebAssembly)                                                         | WebHID; otherwise the BitBoxBridge on `localhost`                                                                         | `btc`, `tbtc` (testnet4, Mutinynet), `rbtc` (regtest)                                                 | First connection pairs the browser (`onPairingCode`). Signs the PSBT itself with the script config forced to P2WPKH at the account path.                                                                                                                                                                                                                                                                                                                                                                             |

Only BIP-84 P2WPKH accounts so far; taproot (BIP-86), nested segwit (BIP-49) and legacy (BIP-44) accounts are open,
as are multisig and wallet policies that need registration.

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
    private key are wiped once the signature is made.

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
