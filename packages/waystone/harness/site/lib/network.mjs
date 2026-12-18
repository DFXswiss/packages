// EXPERIMENTAL, LOCALHOST ONLY: the facts of the Waystone network that the site, its services and its tests share.
// run-site.sh repeats the pins and ports as shell variables; test/run-site.test.mjs checks that both agree.
import { sha256 } from '@noble/hashes/sha2';
import { encodeSegwitAddress } from './bech32.mjs';

export const NETWORK_NAME = 'Waystone';
export const SITE_NAME = 'waystone.info';
/** The chain the node runs: Bitcoin Core's regtest with the experimental Waystone rules (-waystoneexperimental=1). */
export const CHAIN = 'regtest';
/** Bech32 human-readable part of regtest addresses. */
export const HRP = 'bcrt';
/** P2P message start of regtest (pchMessageStart, hex as on the wire). */
export const MAGIC = 'fabfb5da';
export const COINBASE_MATURITY = 100;

/** Every listener of the site: all on 127.0.0.1. */
export const PORTS = Object.freeze({
  site: 4080, // nginx, waystone.info
  faucet: 4081, // faucet service (user waystone-faucet)
  producer: 4082, // block producer health (user waystone-producer)
  status: 4083, // status service (user waystone-site)
  electrs: 3003, // Esplora REST of electrs
  electrum: 60401, // Electrum RPC of electrs (not proxied)
  electrsMonitoring: 4224, // Prometheus endpoint of electrs (not proxied)
  backend: 8999, // mempool backend (and a Unix socket)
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
    patch: 'packages/waystone/harness/regtest-node/waystone-experimental-v31.3.patch',
  },
  mempool: {
    name: 'The Mempool Open Source Project (mempool/mempool)',
    url: 'https://github.com/mempool/mempool',
    tag: 'v3.3.2',
    commit: '9b75f724f8002fdb78d6e6e5ba004cc75b06bf51',
    license: 'AGPL-3.0',
    patch: 'packages/waystone/harness/explorer/waystone-branding-v3.3.2.patch',
  },
  electrs: {
    name: 'mempool/electrs',
    url: 'https://github.com/mempool/electrs',
    tag: 'v3.3.0',
    commit: '141215c349d5cfbabf8f2b925f3dcea59fed0510',
    license: 'MIT',
  },
  repository: {
    name: 'DFXswiss/packages',
    url: 'https://github.com/DFXswiss/packages',
    path: 'packages/waystone/harness/site',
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

/** The RPC methods each service user may call (bitcoin.conf rpcwhitelist; the cookie keeps full rights). */
export const RPC_WHITELIST = Object.freeze({
  faucet: ['getblockcount', 'scantxoutset', 'sendrawtransaction'],
  producer: ['getblockcount', 'generatetoaddress'],
  status: ['getblockchaininfo', 'getnetworkinfo', 'getmempoolinfo'],
});

/** P2WSH of the script `OP_RETURN`: provably unspendable, the producer's coinbases go there. */
export const BURN_ADDRESS = encodeSegwitAddress(HRP, 0, sha256(Uint8Array.of(0x6a)));
