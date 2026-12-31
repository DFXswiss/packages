// EXPERIMENTAL Waystone live harness: the contract the live end-to-end spec drives, taken from the code of the branch
// (wallet-api src/waystone/live/; the UI names are those of the app's former live section, README.md, "The spec"). Every
// name the spec relies on is here, so that a change of the app or of wallet-api is one change in this file (README.md, "Contract").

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

/** wallet-api's live routes below front-api (DFXswiss/wallet-api, src/waystone/live/live.controller.ts). */
export const LIVE_BASE = '/v1/wallet/waystone/regtest/live';
export const ROUTES = Object.freeze({
  address: `${LIVE_BASE}/address`,
  faucet: `${LIVE_BASE}/faucet`,
  prepare: `${LIVE_BASE}/prepare`,
  submit: `${LIVE_BASE}/submit`,
  account: `${LIVE_BASE}/account`,
});

/** The one key type of the live wallet and the rules generation of its requests and of every answer. */
export { KEY_TYPE, RULES_VERSION } from './account-shape.mjs';

/** wallet-api's highest fee of a live payment: eight inputs at 1 sat/vB of the signed size (one input costs 1670). */
export const LIVE_MAX_FEE_SATS = 12_685;

/**
 * The live section of /wallet/waystone of DFXswiss/app, by `data-testid`. A payment row carries the paymentId of
 * its submit in `data-id` and its state in `data-status` (queued, confirmed, rejected); its status text reads
 * "Confirmed in block <height>". The balance reads "<sats> sats".
 */
export const UI = Object.freeze({
  settingsEntry: 'Waystone experiment (regtest)',
  section: 'waystone-live',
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
  /** wallet-api checks every witness itself and refuses a bad signature before it reaches the node. */
  tampered: { status: 400, code: 'WaystoneWitnessInvalid' },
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
