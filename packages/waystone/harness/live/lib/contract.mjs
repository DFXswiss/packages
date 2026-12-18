// EXPERIMENTAL Waystone live harness: the contract the live end-to-end spec drives, taken from the code of the branch
// (wallet-api src/waystone/live/, app src/components/home/wallet/passkey-waystone-live.tsx). Every name the spec relies
// on is here, so that a change of the app or of wallet-api is one change in this file (README.md, "Contract").

/** The fixed loopback addresses of the harness. Nothing listens on another interface. */
export const PORTS = Object.freeze({
  frontApi: 3000, // the app's API URL http://localhost:3000 (front-api, the one public HTTP entry)
  app: 3001, // the app on http://localhost:3001, the loc relying party of the passkey wallet
  walletApi: 3100,
  syncHealth: 3101,
  backendStub: 3104, // front-api's own local backend stub (scripts/local-backend.js)
  postgres: 55432,
  explorer: 4080, // waystone.info (../explorer)
  node: 18443, // the patched node of the explorer, -waystoneexperimental=1
  vanillaNode: 18543, // the same binary with -waystoneexperimental=0 (negative case "not a patched node")
});

export const API_ORIGIN = `http://localhost:${PORTS.frontApi}`;
export const APP_ORIGIN = `http://localhost:${PORTS.app}`;
export const EXPLORER_ORIGIN = `http://127.0.0.1:${PORTS.explorer}`;
/** wallet-api itself, for the checks that a caller without a session gets nothing there either. */
export const WALLET_API_ORIGIN = `http://127.0.0.1:${PORTS.walletApi}`;

/** wallet-api's live routes below front-api (DFXswiss/wallet-api#210, src/waystone/live/live.controller.ts). */
export const LIVE_BASE = '/v1/wallet/waystone/regtest/live';
export const ROUTES = Object.freeze({
  address: `${LIVE_BASE}/address`,
  faucet: `${LIVE_BASE}/faucet`,
  prepare: `${LIVE_BASE}/prepare`,
  submit: `${LIVE_BASE}/submit`,
  account: `${LIVE_BASE}/account`,
});

/** The key types of the live wallet (wallet-api LIVE_KEY_TYPES, the demo leaf types of @dfx.swiss/waystone). */
export const KEY_TYPES = Object.freeze(['secp521r1', 'secp256k1+secp521r1']);

/** wallet-api's fee of every live payment (LIVE_FEE_SATS). */
export const LIVE_FEE_SATS = 1000;

/**
 * The live section of /wallet/waystone (DFXswiss/app#2231), by `data-testid`. A payment row carries the paymentId of
 * its submit in `data-id` and its state in `data-status` (queued, confirmed, rejected); its status text reads
 * "Confirmed in block <height>". The balance reads "<sats> sats".
 */
export const UI = Object.freeze({
  settingsEntry: 'Waystone experiment (regtest)',
  section: 'waystone-live',
  keyType: (keyType) => `input[type="radio"][name="waystone-live-key-type"][value="${keyType}"]`,
  address: 'waystone-live-address',
  balance: 'waystone-live-balance',
  faucet: 'waystone-live-faucet',
  faucetRequest: 'waystone-live-faucet-request',
  destination: 'waystone-live-destination',
  amount: 'waystone-live-amount',
  send: 'waystone-live-send',
  payment: 'waystone-live-payment',
  paymentStatus: 'waystone-live-payment-status',
  paymentTxid: 'waystone-live-payment-txid',
  paymentBlockHash: 'waystone-live-payment-block-hash',
  paymentReason: 'waystone-live-payment-reason',
  paymentTxLink: 'waystone-live-payment-tx-link',
  paymentBlockLink: 'waystone-live-payment-block-link',
  nodeUnavailable: 'waystone-live-node-unavailable',
  error: 'waystone-live-error',
});

/** The expected answers of the negative cases (status and wallet-api's `code`). */
export const EXPECT = Object.freeze({
  anonymous: { status: 401 },
  addressMissing: { status: 409, code: 'WaystoneAddressMissing' },
  replay: { status: 409, code: 'WaystonePrepareUsed' },
  doubleSpend: { status: 409, code: 'WaystoneUtxoLocked' },
  faucetLimit: { status: 429, code: 'WaystoneFaucetLimited' },
  switchOff: { status: 403, code: 'WalletFeatureDisabled' },
  notPatched: { status: 503, code: 'WaystoneNodeUnavailable' },
  /** Core's ScriptErrorString for a bad Schnorr signature, inside block-script-verify-flag-failed (...). */
  consensusReason: /script-verify-flag-failed \(Invalid Schnorr signature\)/,
});

/** A P2MR address on regtest: witness version 2 (`z`), 32-byte program. */
export const P2MR_REGTEST_ADDRESS = /^bcrt1z[02-9ac-hj-np-z]{58}$/;
export const TXID = /^[0-9a-f]{64}$/;

/** The sats of the balance text ("12345 sats", digits possibly grouped), or undefined while none is shown. */
export function satsOfBalance(text) {
  const match = /^([\d\s.,'’]+)\s*sats$/.exec((text ?? '').trim());
  if (!match) return undefined;
  return Number(match[1].replace(/\D/g, ''));
}

/** The height of a status text "Confirmed in block <height>", or undefined. */
export function heightOfStatus(text) {
  const match = /block (\d+)/.exec(text ?? '');
  return match ? Number(match[1]) : undefined;
}
