import { HDKey } from '@scure/bip32';
import type { BitcoinNetwork, SparkNetwork, WalletEnv } from '../config/environment';
import { isBitcoinNetwork, isRegtestAllowed, isWalletEnv } from '../config/environment';
import { checkSparkNetwork } from '../config/spark-network';
import { equalBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import {
  BITCOIN_BIP32_VERSIONS,
  BitcoinChain,
  bitcoinAccountPath,
  bitcoinAddressPath,
  checkChain,
  checkIndex,
  hash160,
  multisigAccountPath,
  p2wpkhAddress,
  p2wpkhKeyHash,
} from './bitcoin-keys';
import { EvmAddress, evmAddressFromPublicKey, evmAddressPath } from './evm-keys';
import { encodeSparkAddress, SPARK_IDENTITY_PATH } from './spark-keys';
import { normalizeBip39Passphrase, normalizeImportMnemonic } from '../imported-seed/bip39';
import { IMPORT_PURPOSE, IMPORT_SCRIPT_TYPES, ImportScriptType } from '../imported-seed/script-types';
import { normalizeMnemonicV1, seedFromMnemonic } from './v1';
import { waystoneSharedSecretKeyV1 } from './waystone-shared-key';
import { waystoneTripleSecretsV2, type WaystoneTripleSecretsV2 } from './waystone-triple-key';

export interface KeyRingOptions {
  bitcoinNetwork: BitcoinNetwork;
  /**
   * Spark network of the ring's Spark address (`sparkIdentity().address`); default mainnet. The identity key is the
   * same on every network. `regtest` needs `env` of an enabled non-PRD environment, as for Bitcoin
   * (`network-not-allowed` otherwise); an unknown value is `invalid-network`.
   */
  sparkNetwork?: SparkNetwork;
  /** Environment of the app build; required for `regtest`, which PRD never gets (see `isRegtestAllowed`). */
  env?: WalletEnv;
  /** Environments the app build enables regtest for; default `DEFAULT_REGTEST_ENVS` (LOC). */
  regtestEnvs?: readonly WalletEnv[];
}

export type BitcoinNetworkGate = Omit<KeyRingOptions, 'bitcoinNetwork' | 'sparkNetwork'>;

export interface BitcoinAccountInfo {
  path: string;
  /** Account extended public key (xpub on mainnet, tpub on the test networks). */
  xpub: string;
  /** Master key fingerprint, 8 lowercase hex characters. */
  fingerprint: string;
}

export interface BitcoinAddressInfo {
  path: string;
  address: string;
  publicKey: Uint8Array;
}

/**
 * The public side of a BIP-84 Bitcoin account: what describing and checking a PSBT needs, never a private key. A
 * `KeyRing` is one; `BitcoinWatchAccount` (an account xpub with its key origin, e.g. of a hardware wallet) is the
 * other. `bitcoinAddress(chain, index).path` is `bitcoinAccount().path` followed by `/chain/index`.
 */
export interface BitcoinAccountKeys {
  readonly bitcoinNetwork: BitcoinNetwork;
  bitcoinAccount(): BitcoinAccountInfo;
  bitcoinAddress(chain: BitcoinChain, index: number): BitcoinAddressInfo;
}

export interface SparkIdentityInfo {
  path: typeof SPARK_IDENTITY_PATH;
  publicKey: Uint8Array;
  address: string;
}

/** A key the wallet signs with; package-internal (see `withPrivateKey`). */
export type KeyPath =
  | { family: 'evm'; index: number }
  | { family: 'bitcoin'; chain: BitcoinChain; index: number }
  /** A key of the ring's multisig account (`KeyRing.bitcoinMultisigAccount`). */
  | { family: 'multisig'; chain: BitcoinChain; index: number }
  | { family: 'spark' };

interface Secrets {
  mnemonic: string;
  seed: Uint8Array;
  master: HDKey;
}

interface PublicNodes {
  bitcoinAccount: HDKey;
  bitcoinChains: [HDKey, HDKey];
  evmChain: HDKey;
  fingerprint: string;
  spark?: SparkIdentityInfo;
  /** The multisig account once derived. */
  bitcoinMultisig?: BitcoinAccountInfo;
  /** The account's extended public key once encoded: every PSBT description and check reads it (`bitcoinAccount`). */
  bitcoinXpub?: string;
  /**
   * The public key and address of every receive (0) and change (1) index derived so far, by index. Public data only,
   * dropped with the nodes on `wipe`; it spares the elliptic curve arithmetic of deriving the same index again, which
   * every search for an own address (`findBitcoinKey`, up to 2 x `BITCOIN_ADDRESS_SCAN` indexes) repeats. Not bounded:
   * an entry (a few hundred bytes) exists only for an index a caller derived, and deriving it costs far more time than keeping
   * it costs memory; the longest search allowed (2 x 10,000 indexes) keeps a few MB until the ring is locked.
   */
  bitcoinAddresses: [Map<number, DerivedAddress>, Map<number, DerivedAddress>];
}

interface DerivedAddress {
  address: string;
  publicKey: Uint8Array;
}

// Secrets live outside the instance, so nothing reachable from a KeyRing object exposes key material.
const secrets = new WeakMap<KeyRing, Secrets>();
// The siblings of `KeyRing.withBitcoinNetwork`, wiped with the ring they were made from, and that ring of each sibling.
const siblings = new WeakMap<KeyRing, Set<KeyRing>>();
const parents = new WeakMap<KeyRing, KeyRing>();

/**
 * The unlocked keys of one wallet. Every path is derived from the master node (BIP-84 Bitcoin account 0,
 * MetaMask EVM accounts, Spark identity of account 1); address derivation uses public account nodes only.
 */
export class KeyRing implements BitcoinAccountKeys {
  readonly bitcoinNetwork: BitcoinNetwork;
  /** Spark network of {@link sparkIdentity}'s address, and so of everything an app shows of this ring. */
  readonly sparkNetwork: SparkNetwork;
  private nodes?: PublicNodes;

  private constructor(secret: Secrets, bitcoinNetwork: BitcoinNetwork, sparkNetwork: SparkNetwork) {
    this.bitcoinNetwork = bitcoinNetwork;
    this.sparkNetwork = sparkNetwork;
    secrets.set(this, secret);

    const bitcoinAccount = neutered(secret.master.derive(bitcoinAccountPath(bitcoinNetwork)));
    this.nodes = {
      bitcoinAccount,
      bitcoinChains: [bitcoinAccount.deriveChild(0), bitcoinAccount.deriveChild(1)],
      evmChain: neutered(secret.master.derive("m/44'/60'/0'/0")),
      fingerprint: secret.master.fingerprint.toString(16).padStart(8, '0'),
      bitcoinAddresses: [new Map(), new Map()],
    };
  }

  static fromMnemonic(mnemonic: string, options: KeyRingOptions): KeyRing {
    const network = checkNetwork(options?.bitcoinNetwork, options);
    const sparkNetwork = checkSparkNetwork(options.sparkNetwork, options);
    const normalized = normalizeMnemonicV1(mnemonic);
    const seed = seedFromMnemonic(normalized);
    const master = HDKey.fromMasterSeed(seed, BITCOIN_BIP32_VERSIONS[network]);
    return new KeyRing({ mnemonic: normalized, seed, master }, network, sparkNetwork);
  }

  /**
   * The ring of an imported seed (M-03 part B): BIP-39 words of any official list and length with an optional
   * passphrase (checked by `normalizeImportMnemonic`). Derivation v1 of the passkey wallet is not involved; the ring's
   * Bitcoin account is BIP-84 account 0 as in every ring, and `importAccounts` (`imported-seed/descriptors.ts`) gives the other types.
   */
  static fromImportedSeed(input: { mnemonic: string; passphrase?: string }, options: KeyRingOptions): KeyRing {
    const network = checkNetwork(options?.bitcoinNetwork, options);
    const sparkNetwork = checkSparkNetwork(options.sparkNetwork, options);
    const { mnemonic } = normalizeImportMnemonic(input?.mnemonic);
    const seed = seedFromMnemonic(mnemonic, normalizeBip39Passphrase(input.passphrase));
    const master = HDKey.fromMasterSeed(seed, BITCOIN_BIP32_VERSIONS[network]);
    return new KeyRing({ mnemonic, seed, master }, network, sparkNetwork);
  }

  /**
   * A separate ring of the same seed whose Bitcoin account lives on `network`, e.g. the regtest ring
   * (`m/84'/1'/0'`, `bcrt1q…`) of a LOC build next to its mainnet ring. EVM and Spark keys and the Spark network
   * are the same. The
   * new ring owns its own copy of the key material: wipe it when it is no longer needed; wiping either ring
   * leaves the other intact. `regtest` needs `gate.env` of an enabled non-PRD environment (by default only LOC).
   */
  forBitcoinNetwork(network: BitcoinNetwork, gate?: BitcoinNetworkGate): KeyRing {
    const checked = checkNetwork(network, gate);
    const secret = this.secret();
    const seed = secret.seed.slice();
    const master = HDKey.fromMasterSeed(seed, BITCOIN_BIP32_VERSIONS[checked]);
    return new KeyRing({ mnemonic: secret.mnemonic, seed, master }, checked, this.sparkNetwork);
  }

  /**
   * A separate ring of the same seed whose Spark address is the one of `network` (`spark1…` on mainnet, `sparkrt1…`
   * on regtest); every key and the Bitcoin network are the same. Like {@link forBitcoinNetwork} the new ring owns its
   * own copy of the key material, and `regtest` needs `gate.env` of an enabled non-PRD environment.
   */
  forSparkNetwork(network: SparkNetwork, gate?: BitcoinNetworkGate): KeyRing {
    const checked = checkSparkNetwork(network, gate);
    const secret = this.secret();
    const seed = secret.seed.slice();
    const master = HDKey.fromMasterSeed(seed, BITCOIN_BIP32_VERSIONS[this.bitcoinNetwork]);
    return new KeyRing({ mnemonic: secret.mnemonic, seed, master }, this.bitcoinNetwork, checked);
  }

  /**
   * A sibling ring of the same seed whose Bitcoin account lives on `network` (e.g. the Mutinynet ring of the testnet
   * mode next to the mainnet ring), without entering the seed again. EVM and Spark keys (and with them Lightning on
   * Spark) are the same as this ring's. The sibling is bound to this ring's lifecycle: wiping this ring wipes every
   * sibling made from it (and theirs) as well, so no copy of the key material outlives the ring the user locked.
   * Wiping a sibling wipes only the sibling; this ring stays intact and can make a new one. The network passes the
   * same gate as {@link KeyRing.fromMnemonic}: `regtest` needs `gate.env` of an enabled non-PRD environment, never
   * PRD. (Unlike this, {@link forBitcoinNetwork} makes an independent ring that the caller must wipe itself.)
   */
  withBitcoinNetwork(network: BitcoinNetwork, gate?: BitcoinNetworkGate): KeyRing {
    const sibling = this.forBitcoinNetwork(network, gate);
    let bound = siblings.get(this);
    if (!bound) {
      bound = new Set();
      siblings.set(this, bound);
    }
    bound.add(sibling);
    parents.set(sibling, this);
    return sibling;
  }

  get wiped(): boolean {
    return this.nodes === undefined;
  }

  /** EVM account `m/44'/60'/0'/0/index`; index 0 is the seed check address. */
  evm(index: number): { path: string; address: EvmAddress } {
    const path = evmAddressPath(index);
    return { path, address: evmAddressFromPublicKey(publicKeyOf(this.publicNodes().evmChain.deriveChild(index))) };
  }

  bitcoinAccount(): BitcoinAccountInfo {
    const nodes = this.publicNodes();
    // Base58Check of the serialized node, the same text on every call.
    nodes.bitcoinXpub ??= nodes.bitcoinAccount.publicExtendedKey;
    return {
      path: bitcoinAccountPath(this.bitcoinNetwork),
      xpub: nodes.bitcoinXpub,
      fingerprint: nodes.fingerprint,
    };
  }

  /**
   * The key this wallet adds to a multisig wallet of own keys (`MultisigWallet`): the BIP-48 account 0 for native segwit,
   * `m/48'/0'/0'/2'` on mainnet and `m/48'/1'/0'/2'` on the test networks, with the master fingerprint. A frozen
   * derivation from the BIP-39 seed, so the recovery words restore it in any coordinator. The private key stays in the
   * ring and is wiped with it.
   */
  bitcoinMultisigAccount(): BitcoinAccountInfo {
    const nodes = this.publicNodes();
    if (!nodes.bitcoinMultisig) {
      const path = multisigAccountPath(this.bitcoinNetwork);
      const { publicExtendedKey: xpub } = neutered(this.secret().master.derive(path));
      nodes.bitcoinMultisig = { path, xpub, fingerprint: nodes.fingerprint };
    }
    return { ...nodes.bitcoinMultisig };
  }

  /** BIP-84 P2WPKH address of the receive (0) or change (1) chain. */
  bitcoinAddress(chain: BitcoinChain, index: number): BitcoinAddressInfo {
    checkChain(chain);
    checkIndex(index);
    const nodes = this.publicNodes();
    const derived = nodes.bitcoinAddresses[chain];
    let entry = derived.get(index);
    if (!entry) {
      const publicKey = publicKeyOf(nodes.bitcoinChains[chain].deriveChild(index));
      entry = { address: p2wpkhAddress(publicKey, this.bitcoinNetwork), publicKey };
      derived.set(index, entry);
    }
    // A copy: what a caller does with the key never changes the next answer.
    return {
      path: bitcoinAddressPath(this.bitcoinNetwork, chain, index),
      address: entry.address,
      publicKey: entry.publicKey.slice(),
    };
  }

  /**
   * Spark identity key `m/8797555'/1'/0'` and its plain address on {@link sparkNetwork}: `spark1…` on mainnet (the
   * default), `sparkrt1…` on regtest. The key is the same on every Spark network; its address on another network is
   * `encodeSparkAddress(publicKey, network)`.
   */
  sparkIdentity(): SparkIdentityInfo {
    const nodes = this.publicNodes();
    if (!nodes.spark) {
      const node = this.secret().master.derive(SPARK_IDENTITY_PATH);
      const publicKey = publicKeyOf(node);
      node.wipePrivateData();
      nodes.spark = { path: SPARK_IDENTITY_PATH, publicKey, address: encodeSparkAddress(publicKey, this.sparkNetwork) };
    }
    const { path, publicKey, address } = nodes.spark;
    return { path, publicKey: publicKey.slice(), address };
  }

  /** The mnemonic, only for the export screen and the Spark client. */
  mnemonic(): string {
    return this.secret().mnemonic;
  }

  /**
   * Drops all key material; every later call throws. Also wipes every sibling made with {@link withBitcoinNetwork}
   * from this ring; a sibling's own wipe leaves the ring it was made from intact.
   */
  wipe(): void {
    const secret = secrets.get(this);
    if (secret) {
      secret.master.wipePrivateData();
      wipeBytes(secret.seed);
      secrets.delete(this);
    }
    this.nodes = undefined;
    const bound = siblings.get(this);
    siblings.delete(this);
    for (const sibling of bound ?? []) sibling.wipe();
    const parent = parents.get(this);
    parents.delete(this);
    if (parent) siblings.get(parent)?.delete(this);
  }

  private publicNodes(): PublicNodes {
    if (!this.nodes) throw wipedError();
    return this.nodes;
  }

  private secret(): Secrets {
    const secret = secrets.get(this);
    if (!secret) throw wipedError();
    return secret;
  }
}

/**
 * Package-internal signing access: derives the private key of `path`, passes it to the synchronous `use` and
 * wipes it afterwards. Not exported from the package index.
 */
export function withPrivateKey<T>(keys: KeyRing, path: KeyPath, use: (privateKey: Uint8Array) => T): T {
  const secret = secrets.get(keys);
  if (!secret) throw wipedError();

  const node = secret.master.derive(keyPathString(keys.bitcoinNetwork, path));
  const privateKey = node.privateKey?.slice();
  node.wipePrivateData();
  if (!privateKey) throw new WalletError('key-unavailable', 'No private key for this path');

  try {
    const result = use(privateKey);
    if (result instanceof Promise)
      throw new WalletError('async-key-use', 'Private keys may only be used synchronously');
    return result;
  } finally {
    wipeBytes(privateKey);
  }
}

/**
 * Package-internal access to the ring's stable Waystone test key (`WAYSTONE_SHARED_V1`, DEV shared network only, see
 * `WaystoneSharedWallet`): derives it from the ring's seed, passes it to the synchronous `use` and wipes it afterwards.
 * It is no key of the ring's chains and none of them is used for it. Not exported from the package index.
 */
export function withWaystoneSharedKey<T>(keys: KeyRing, use: (secretKey: Uint8Array) => T): T {
  const secret = secrets.get(keys);
  if (!secret) throw wipedError();
  const secretKey = waystoneSharedSecretKeyV1(secret.seed);
  try {
    const result = use(secretKey);
    if (result instanceof Promise)
      throw new WalletError('async-key-use', 'Private keys may only be used synchronously');
    return result;
  } finally {
    wipeBytes(secretKey);
  }
}

/**
 * Package-internal access to the ring's Waystone v2 secrets (`WAYSTONE_TRIPLE_V2`, DEV shared network only, see
 * `WaystoneTripleWallet`): derives them from the ring's seed, passes them to the synchronous `use` and wipes all three
 * afterwards, also when `use` throws. No key of the ring's chains is used for them. Not exported from the package index.
 */
export function withWaystoneTripleSecrets<T>(keys: KeyRing, use: (secrets: WaystoneTripleSecretsV2) => T): T {
  const secret = secrets.get(keys);
  if (!secret) throw wipedError();
  const triple = waystoneTripleSecretsV2(secret.seed);
  try {
    const result = use(triple);
    if (result instanceof Promise)
      throw new WalletError('async-key-use', 'Private keys may only be used synchronously');
    return result;
  } finally {
    wipeBytes(triple.secp256k1SecretKey);
    wipeBytes(triple.secp521r1SecretKey);
    wipeBytes(triple.shrincsSeed);
  }
}

function keyPathString(network: BitcoinNetwork, path: KeyPath): string {
  switch (path?.family) {
    case 'evm':
      return evmAddressPath(path.index);
    case 'bitcoin':
      return bitcoinAddressPath(network, path.chain, path.index);
    case 'multisig':
      checkChain(path.chain);
      checkIndex(path.index);
      return `${multisigAccountPath(network)}/${path.chain}/${path.index}`;
    case 'spark':
      return SPARK_IDENTITY_PATH;
    default:
      throw new WalletError('invalid-derivation-path', 'Unknown key family');
  }
}

/**
 * The account nodes of the script types an imported seed registers (account 0 each): BIP-84, BIP-86, BIP-49, BIP-44.
 * Package-internal: the extended public keys only, derived from the ring's master node, which stays inside.
 */
export function importAccountNodes(keys: KeyRing): Record<ImportScriptType, BitcoinAccountInfo> {
  const secret = secrets.get(keys);
  if (!secret) throw wipedError();
  const coin = bitcoinAccountPath(keys.bitcoinNetwork).split('/')[2];
  const fingerprint = secret.master.fingerprint.toString(16).padStart(8, '0');
  const result = {} as Record<ImportScriptType, BitcoinAccountInfo>;
  for (const type of IMPORT_SCRIPT_TYPES) {
    const path = `m/${IMPORT_PURPOSE[type]}'/${coin}/0'`;
    result[type] = { path, xpub: neutered(secret.master.derive(path)).publicExtendedKey, fingerprint };
  }
  return result;
}

/**
 * Package-internal: Bitcoin receive index 0 of the seed of `keys` on `network`, only to compare a stored or cached
 * address with the seed (the seed checks of `WalletApiAuth` and `ImportedWallets`); nothing signs with it. It comes
 * from `keys` on their own network, otherwise from a ring derived for that network and wiped right after; undefined
 * when that fails (e.g. `keys` were wiped). Regtest is compared in every environment but PRD, whatever the regtest
 * list says: DEV and STG accounts hold the regtest addresses their wallets registered when they ran on regtest, and
 * these stay the seed's own. Its key is the key of the test networks (coin type 1'), so the address is the testnet4
 * key with the regtest HRP, and no regtest ring is derived. On PRD, or without a known environment, a regtest address
 * is never the seed's (undefined).
 */
export function seedCheckBitcoinAddress(
  keys: KeyRing,
  network: BitcoinNetwork,
  env: WalletEnv | undefined,
): string | undefined {
  if (network === keys.bitcoinNetwork) return keys.bitcoinAddress(0, 0).address;
  if (network === 'regtest' && (!isWalletEnv(env) || env === 'prd')) return undefined;
  let ring: KeyRing | undefined;
  try {
    ring = keys.forBitcoinNetwork(network === 'regtest' ? 'testnet4' : network);
    const { address, publicKey } = ring.bitcoinAddress(0, 0);
    return network === 'regtest' ? p2wpkhAddress(publicKey, 'regtest') : address;
  } catch {
    return undefined;
  } finally {
    ring?.wipe();
  }
}

/** Default number of receive and change indexes searched for an own Bitcoin address. */
export const BITCOIN_ADDRESS_SCAN = 100;

/**
 * The BIP-84 key path of one of the ring's own P2WPKH addresses: receive and change indexes `0..scan-1` are
 * searched, receive first. `undefined` when the address is not the ring's (another network included).
 */
export function findBitcoinKey(
  keys: BitcoinAccountKeys,
  address: string,
  scan: number = BITCOIN_ADDRESS_SCAN,
): OwnBitcoinKey | undefined {
  const keyHash = p2wpkhKeyHash(address, keys.bitcoinNetwork);
  return keyHash ? findBitcoinKeyByHash(keys, keyHash, scan) : undefined;
}

export interface OwnBitcoinKey {
  chain: BitcoinChain;
  index: number;
  publicKey: Uint8Array;
}

/** Same as {@link findBitcoinKey} for the 20-byte key hash of a P2WPKH script. */
export function findBitcoinKeyByHash(
  keys: BitcoinAccountKeys,
  keyHash: Uint8Array,
  scan: number = BITCOIN_ADDRESS_SCAN,
): OwnBitcoinKey | undefined {
  if (!Number.isSafeInteger(scan) || scan < 1 || scan > 10_000) {
    throw new WalletError('invalid-derivation-path', `Invalid address scan: ${scan}`);
  }
  if (keyHash.length !== 20) return undefined;
  for (const chain of [0, 1] as const) {
    for (let index = 0; index < scan; index++) {
      const { publicKey } = keys.bitcoinAddress(chain, index);
      if (equalBytes(hash160(publicKey), keyHash)) return { chain, index, publicKey };
    }
  }
  return undefined;
}

/** Package-internal: a known Bitcoin network that the gate allows (regtest only in an enabled non-PRD environment). */
export function checkNetwork(network: unknown, gate?: BitcoinNetworkGate): BitcoinNetwork {
  if (!isBitcoinNetwork(network)) throw new WalletError('invalid-network', `Unknown Bitcoin network: ${network}`);
  if (network === 'regtest' && !isRegtestAllowed(gate?.env, gate?.regtestEnvs)) {
    throw new WalletError('network-not-allowed', `Bitcoin regtest is not enabled in environment ${String(gate?.env)}`);
  }
  return network;
}

// The public node of `node`, built from its fields: the same node as HDKey.fromExtendedKey(node.publicExtendedKey)
// without encoding and decoding the extended key in Base58Check.
function neutered(node: HDKey): HDKey {
  const publicNode = new HDKey({
    versions: node.versions,
    depth: node.depth,
    index: node.index,
    parentFingerprint: node.parentFingerprint,
    chainCode: (node.chainCode as Uint8Array).slice(),
    publicKey: (node.publicKey as Uint8Array).slice(),
  });
  node.wipePrivateData();
  return publicNode;
}

function publicKeyOf(node: HDKey): Uint8Array {
  if (!node.publicKey) throw new WalletError('key-unavailable', 'No public key for this path');
  return node.publicKey;
}

function wipedError(): WalletError {
  return new WalletError('keyring-wiped', 'The key ring has been wiped');
}
