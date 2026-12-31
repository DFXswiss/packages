# @dfx.swiss/core

Framework-agnostic TypeScript SDK for the [DFX.swiss](https://dfx.swiss) API. Provides type definitions, API client, utilities, and validations.

## Installation

```bash
npm install @dfx.swiss/core
```

## Usage

```typescript
import { DfxApiClient, Blockchain } from '@dfx.swiss/core';

const client = new DfxApiClient({
  apiUrl: 'https://api.dfx.swiss/v1', // optional, this is the default
});

// Authenticate: sign the single-use challenge (valid 5 minutes) and send it back unchanged.
// `message` is the deprecated static text, signed only when the API issues no challenge.
const { message, challenge } = await client.auth.getSignInfo(address);
const signature = await wallet.signMessage(challenge ?? message);
const signIn = await client.auth.authenticate({ address, signature, challenge });
client.setToken(signIn.accessToken);

// Use API
const assets = await client.asset.list({ blockchains: [Blockchain.ETHEREUM] });
const user = await client.user.get();
```

A sign-in with an address the API does not know opens a new account. To add such an address (`newAddress` of
`newWallet`) to the account signed in above instead, ask first and name the account:

```typescript
// The new address needs its own sign information and its own signatures.
const newInfo = await client.auth.getSignInfo(newAddress);

// The proof is the signature of `message`, not of the challenge; the request leaves the session out.
const proof = await newWallet.signMessage(newInfo.message);
const { known } = await client.auth.addressStatus(newAddress, proof);

if (!known) {
  // One request for exactly this account; it fails instead of opening a separate one.
  await client.auth.authenticate({
    address: newAddress,
    signature: await newWallet.signMessage(newInfo.challenge ?? newInfo.message),
    challenge: newInfo.challenge,
    accountId: user.accountId,
    token: signIn.accessToken,
  });
}
```

## API Client

`DfxApiClient` provides typed access to all DFX API endpoints:

| Property | Description |
|----------|-------------|
| `auth` | Authentication (wallet, email, LNURL) |
| `chain` | Chain classification |
| `wallet` | wallet-api (`/v1/wallet/*`): passkey sessions, addresses, config (families, feature switches and the availability of each network, `isWalletFeatureEnabled`, `isWalletNetworkEnabled`), Bitcoin account, fees, prepare, submit (rows and answers with the opaque `historyId` while `opaqueHistoryIds` is on), wallet settings: currency, expert mode and network mode (`walletSettings`, `saveWalletSettings` with the settings to change, an older answer normalized by `normalizeWalletSettings`), wallet names (`renameWallet`, `name` of the create requests); own wallet session token (`setSessionToken`) |
| `passkey` | Deprecated: backend passkey routes (being removed), use `wallet` |
| `walletData` | Deprecated: backend `walletData/*` routes (being removed), use `wallet` |
| `asset` | Asset listing and filtering |
| `bank` | Bank operations |
| `bankAccount` | Bank account management |
| `buy` | Buy transactions |
| `country` | Country data |
| `fiat` | Fiat currencies |
| `kyc` | KYC/compliance workflows |
| `kycClient` | Partner company API (v2): payments of the wallet's customers, company token passed per call |
| `language` | Language settings |
| `paymentLinks` | Payment link management |
| `paymentRoutes` | Payment routing |
| `sell` | Sell transactions |
| `settings` | App settings |
| `support` | Support messaging |
| `swap` | Swap operations |
| `transaction` | Transaction history |
| `user` | User management |

## Custom fetch

For server-side usage or testing, inject a custom `fetch` function:

```typescript
const client = new DfxApiClient({
  fetchFn: customFetch,
});
```

## Compatibility

Requires a global `fetch` implementation (Node.js 18+ or browser). The package uses DOM APIs (`File`, `FileReader`, `Blob`) for file handling — ensure your environment supports these or polyfill as needed.

## License

MIT
