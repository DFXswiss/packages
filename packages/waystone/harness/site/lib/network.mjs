// EXPERIMENTAL: the facts of the test network that the site, its services and its tests share. run-site.sh repeats the
// pins and ports as shell variables; test/run-site.test.mjs checks that both agree, also with ../sources.json.
import { sha256 } from '@noble/hashes/sha2';
import { encodeSegwitAddress } from './bech32.mjs';

export const NETWORK_NAME = 'DFX test network v3';
export const SITE_NAME = 'waystone.info';
/** The chain the node runs: Bitcoin Core's regtest with the experimental Waystone rules (-waystoneexperimental=1). */
export const CHAIN = 'regtest';
/** The generation of the rules (getblockchaininfo waystone_rules_version): 3 is the published BIP drafts. */
export const RULES_VERSION = 3;
/** The genesis block of this network. An earlier generation has the genesis block of standard regtest. */
export const GENESIS_HASH = '4afd0e6341011a3e8157a2d3f29bda85344e8e16a7037236317e07e515b6f87a';
/** Bech32 human-readable part of regtest addresses. */
export const HRP = 'bcrt';
/** P2P message start of this network (pchMessageStart, hex as on the wire). */
export const MAGIC = 'd7c1d9b3';
export const HALVING_INTERVAL = 210_000;

const draft = (title, repository, commit, file) =>
  Object.freeze({ title, commit, url: `https://github.com/${repository}/blob/${commit}/${file}` });
/** The drafts the node enforces, by the names of getblockchaininfo waystone_drafts (../sources.json pins the commits). */
export const DRAFTS = Object.freeze({
  waystone: draft(
    'Waystone (Pay to Merkle Root)',
    'BitcoinWaystone/bips',
    'e656aaba7c9838165a531de302e754f3c4307cac',
    'bip-waystone.md',
  ),
  wayscript: draft(
    'Wayscript',
    'BitcoinWaystone/bips',
    '411ae09456b249a0410ce0a06d2600cd4137f228',
    'bip-wayscript.md',
  ),
  secp521r1_schnorr: draft(
    'Schnorr Signatures for secp521r1',
    'BitcoinWaystone/bips',
    '32ad551193791e36c4aad572d3f42951129798d9',
    'bip-schnorr-secp521r1.md',
  ),
  shrincs: draft(
    'SHRINCS: A Compact Hash-Based Signature Scheme (BIP 363)',
    'bitcoin/bips',
    '19e39029f73ff8a1b096ec67798d8d9675955406',
    'bip-0363.md',
  ),
});

/** Every listener of the site: all on 127.0.0.1. The site has no faucet: test coins come only from the harness's
 * private loopback RPC (mining to a test address) and from the authenticated DFX wallet-api live faucet. */
export const PORTS = Object.freeze({
  site: 4080, // nginx, waystone.info
  producer: 4082, // block producer health (user waystone-producer)
  // The producer's private submission queue (DEV only; off unless WAYSTONE_SUBMIT_TOKEN_FILE is set, never proxied by
  // nginx; the operator reaches it only through an authenticated private tunnel). run-site.sh never starts it.
  submit: 4084,
  status: 4083, // status service (user waystone-site)
  electrs: 3003, // Esplora REST of electrs
  electrum: 60401, // Electrum RPC of electrs (not proxied)
  electrsMonitoring: 4224, // Prometheus endpoint of electrs (not proxied)
  backend: 8999, // mempool backend (TCP only: nginx runs as another user)
  rpc: 18443, // node RPC (never proxied)
  p2p: 18444, // node P2P, for compatible patched nodes on this machine
  peerRpc: 18643, // RPC of the second node the smoke test starts
});

/** Pinned sources (run-site.sh, ../regtest-node/run.sh and ../explorer/run-explorer.sh hold the same values). */
export const SOURCES = Object.freeze({
  core: {
    name: 'Bitcoin Core',
    version: '31.3',
    url: 'https://bitcoincore.org/bin/bitcoin-core-31.3/bitcoin-31.3.tar.gz',
    sha256: 'f8fcd5f3dac6bde0b6de7ea3f4b3b72aa2c302d858e20830757df2201d9b3550',
    license: 'MIT',
    patch: 'harness/regtest-node/waystone-experimental-v31.3.patch',
  },
  mempool: {
    name: 'The Mempool Open Source Project (mempool/mempool)',
    url: 'https://github.com/mempool/mempool',
    tag: 'v3.3.2',
    commit: '9b75f724f8002fdb78d6e6e5ba004cc75b06bf51',
    license: 'AGPL-3.0',
    patch: 'harness/explorer/waystone-branding-v3.3.2.patch',
  },
  electrs: {
    name: 'mempool/electrs',
    url: 'https://github.com/mempool/electrs',
    tag: 'v3.3.0',
    commit: '141215c349d5cfbabf8f2b925f3dcea59fed0510',
    license: 'MIT',
  },
  repository: {
    name: 'waystoneinfo/waystone.info',
    url: 'https://github.com/waystoneinfo/waystone.info',
    path: 'harness/site',
    license: 'MIT',
  },
});

/** The node flags of the main node (run-site.sh starts it with exactly these, plus -datadir and -rpcport). */
export const NODE_FLAGS = Object.freeze([
  '-regtest',
  '-waystoneexperimental=1',
  '-txindex=1',
  '-listen=1',
  '-bind=127.0.0.1:18444',
  '-listenonion=0',
  '-discover=0',
  '-connect=0',
  '-dnsseed=0',
  '-fixedseeds=0',
  '-natpmp=0',
  '-server=1',
  '-rpcbind=127.0.0.1',
  '-rpcallowip=127.0.0.1',
]);

/** The flags a compatible node uses to join (the second node of the smoke test uses exactly these). */
export const PEER_FLAGS = Object.freeze([
  '-regtest',
  '-waystoneexperimental=1',
  '-addnode=127.0.0.1:18444',
  '-listen=0',
  '-listenonion=0',
  '-discover=0',
  '-dnsseed=0',
  '-fixedseeds=0',
  '-natpmp=0',
  '-server=1',
  '-rpcbind=127.0.0.1',
  '-rpcallowip=127.0.0.1',
]);

/**
 * The system user of each process. Only the node's user can read the node's directory and its cookie; every other
 * process has its own node login (rpcauth) limited by RPC_WHITELIST, and nginx has none.
 */
export const SERVICE_USERS = Object.freeze({
  node: 'waystone-explorer', // bitcoind (the name the live harness knows)
  electrs: 'waystone-electrs',
  backend: 'waystone-mempool',
  web: 'waystone-web', // nginx
  status: 'waystone-site',
  producer: 'waystone-producer',
});

/**
 * The RPC methods each login may call (bitcoin.conf rpcwhitelist, rpcwhitelistdefault=0: the cookie of the node's user
 * and of the harness keeps full rights). Taken from the pinned sources: mempool/electrs v3.3.0 src/daemon.rs (plus
 * sendrawtransaction and testmempoolaccept for POST /api/tx; not submitpackage) and the RPC calls of the mempool backend
 * v3.3.2 in esplora mode (read only: no sendrawtransaction, no submitpackage).
 */
export const RPC_WHITELIST = Object.freeze({
  electrs: [
    'getblockchaininfo',
    'getnetworkinfo',
    'getbestblockhash',
    'getblockhash',
    'getblock',
    'getblockheader',
    'getrawtransaction',
    'getrawmempool',
    'getmempoolinfo',
    'estimatesmartfee',
    'sendrawtransaction',
    'testmempoolaccept',
  ],
  backend: [
    'getblockchaininfo',
    'getnetworkinfo',
    'getmempoolinfo',
    'getrawmempool',
    'getmempoolentry',
    'getmempoolancestors',
    'getrawtransaction',
    'decoderawtransaction',
    'getbestblockhash',
    'getblock',
    'getblockhash',
    'getblockheader',
    'getblockcount',
    'getblockstats',
    'getchaintips',
    'getdifficulty',
    'getnetworkhashps',
    'getindexinfo',
    'estimatesmartfee',
    'gettxout',
    'gettxoutsetinfo',
    'validateaddress',
    'testmempoolaccept',
  ],
  // generateblock mines the private submission queue's transactions (the burn address takes the coinbase),
  // decoderawtransaction checks a submission; generatetoaddress mines the burn block and the operator's one funding block;
  // getblockhash and getblock look for a block whose answer was lost before anything is mined again; getblockhash 0 is
  // the node check, generateblock without submit and decoderawtransaction give the subsidy of a funding block.
  producer: [
    'getblockchaininfo',
    'getblockhash',
    'getblock',
    'generatetoaddress',
    'generateblock',
    'decoderawtransaction',
  ],
  status: ['getblockchaininfo', 'getblockhash', 'getnetworkinfo', 'getmempoolinfo'],
  // The sync service of the live harness (DFX wallet-api, private regtest workflow behind a passkey session): exactly
  // wallet-api's allow-list. Its login is readable only by WAYSTONE_SYNC_USER (default root); the site never uses it.
  walletsync: [
    'getblockchaininfo',
    'getblockcount',
    'getblockhash',
    'getblock',
    'generatetoaddress',
    'generateblock',
    'scantxoutset',
    'getrawtransaction',
  ],
});

/**
 * Paths through which an anonymous client might try to obtain coins or reach the node: the site answers each with 404
 * or 405 (nginx.conf.in; the smoke test requests every one with GET and POST).
 */
export const FUNDING_PATHS = Object.freeze([
  '/faucet',
  '/faucet/',
  '/faucet/api',
  '/faucet/api/claim',
  '/api/faucet',
  '/api/v1/faucet',
  '/mine',
  '/generate',
  '/api/generate',
  '/api/v1/generate',
  '/rpc',
  '/api/rpc',
  '/api/v1/rpc',
  '/wallet',
  '/api/wallet',
  '/api/v1/wallet',
  '/admin',
  '/api/admin',
  '/api/v1/admin',
  '/api/v1/internal/',
  '/api/internal/',
  '/api/v1/services/',
  '/v1/wallet/waystone/regtest/live/faucet',
  // The producer's private submission queue (port 4084) is never reachable through the site.
  '/v1/submit',
  '/v1/submit/0000000000000000000000000000000000000000000000000000000000000000',
  '/submit',
  '/api/submit',
  '/api/v1/submit',
  '/api/v1/submit/0000000000000000000000000000000000000000000000000000000000000000',
]);

/**
 * Backend routes that are closed (404) although they fund nobody: routes that proxy to the upstream's external data
 * server (about page: donations, contributors, translators), the services API and the mining, statistics, lightning and
 * acceleration routes (as Mutinynet closes them).
 */
export const CLOSED_PATHS = Object.freeze([
  '/api/v1/donations',
  '/api/v1/donations/images/x',
  '/api/v1/contributors',
  '/api/v1/contributors/images/x',
  '/api/v1/translators',
  '/api/v1/translators/images/x',
  '/api/v1/services',
  '/api/v1/services/enterprise/info/waystone',
  '/api/v1/mining/pools/1w',
  '/api/v1/statistics/2h',
  '/api/v1/lightning/statistics/latest',
  '/api/v1/accelerations',
  '/api/internal/blocks/tip/height',
]);

/** JSON-RPC methods a client might post to any path to fund itself or control the node. */
export const FUNDING_RPC_METHODS = Object.freeze([
  'generatetoaddress',
  'generateblock',
  'generate',
  'sendtoaddress',
  'submitblock',
  'getblocktemplate',
  'createwallet',
  'stop',
]);

/** The authenticated faucet of the private DFX regtest workflow (wallet-api behind front-api, passkey session). */
export const DFX_LIVE_FAUCET = '/v1/wallet/waystone/regtest/live/faucet';

/** P2WSH of the script `OP_RETURN`: provably unspendable, the producer's coinbases go there. */
export const BURN_ADDRESS = encodeSegwitAddress(HRP, 0, sha256(Uint8Array.of(0x6a)));
