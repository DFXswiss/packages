import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import type { BitcoinNetwork } from '../config/environment';
import type { ImportScriptType } from '../imported-seed/script-types';
import { bytesToHex, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * Keys a user pastes to add a wallet (wallet-api `walletManagement`): a WIF private key, which leaves the device only
 * encrypted, and an account extended public key, which is sent as it is. Everything is checked here first, so a
 * private key pasted into a watch-only field is refused on the device and never sent.
 */

const base58check = createBase58check(sha256);

/** WIF version byte per network: 0x80 on mainnet, 0xef on the test networks. */
const WIF_VERSION: Readonly<Record<BitcoinNetwork, number>> = Object.freeze({
  mainnet: 0x80,
  testnet4: 0xef,
  regtest: 0xef,
});

/** A parsed WIF key. `privateKey` is the caller's to wipe. */
export interface ParsedWif {
  privateKey: Uint8Array;
  compressed: boolean;
  /** 33 bytes compressed, 65 bytes uncompressed. */
  publicKey: Uint8Array;
}

function decodeBase58check(text: string): Uint8Array | undefined {
  try {
    return base58check.decode(text);
  } catch {
    return undefined;
  }
}

/** The network a WIF key's version byte names, or undefined when `text` is no WIF key. */
function wifPayload(text: string): { payload: Uint8Array; networks: BitcoinNetwork[] } | undefined {
  const payload = decodeBase58check(text);
  if (!payload) return undefined;
  const compressed = payload.length === 34 && payload[33] === 0x01;
  if (!compressed && payload.length !== 33) return undefined;
  const networks = (Object.keys(WIF_VERSION) as BitcoinNetwork[]).filter((net) => WIF_VERSION[net] === payload[0]);
  return networks.length > 0 ? { payload, networks } : undefined;
}

/**
 * Parses a WIF private key of `network` (`invalid-private-key`, or `private-key-wrong-network` for a key of another
 * network) and derives its public key. Nothing is sent; wipe `privateKey` when done.
 */
export function parseWif(wif: string, network: BitcoinNetwork): ParsedWif {
  const text = typeof wif === 'string' ? wif.trim() : '';
  const decoded = wifPayload(text);
  if (!decoded) throw new WalletError('invalid-private-key', 'This is not a WIF private key');
  const { payload, networks } = decoded;
  try {
    if (!networks.includes(network)) {
      throw new WalletError('private-key-wrong-network', 'This private key belongs to another network');
    }
    const compressed = payload.length === 34;
    const privateKey = payload.slice(1, 33);
    if (!secp256k1.utils.isValidSecretKey(privateKey)) {
      wipeBytes(privateKey);
      throw new WalletError('invalid-private-key', 'This is not a valid private key');
    }
    return { privateKey, compressed, publicKey: secp256k1.getPublicKey(privateKey, compressed) };
  } finally {
    wipeBytes(payload);
  }
}

/** The public key of a WIF key in hex, as `POST wallet/wallets/private-key` takes it. */
export function wifPublicKeyHex(wif: string, network: BitcoinNetwork): string {
  const { privateKey, publicKey } = parseWif(wif, network);
  wipeBytes(privateKey);
  return bytesToHex(publicKey);
}

/** Extended key versions: [public script type or null for xpub/tpub, is private]. */
const EXTENDED_VERSIONS: Readonly<
  Record<number, { network: 'mainnet' | 'test'; private: boolean; scriptType?: ImportScriptType }>
> = Object.freeze({
  0x0488b21e: { network: 'mainnet', private: false }, // xpub
  0x049d7cb2: { network: 'mainnet', private: false, scriptType: 'sh-wpkh' }, // ypub
  0x04b24746: { network: 'mainnet', private: false, scriptType: 'wpkh' }, // zpub
  0x043587cf: { network: 'test', private: false }, // tpub
  0x044a5262: { network: 'test', private: false, scriptType: 'sh-wpkh' }, // upub
  0x045f1cf6: { network: 'test', private: false, scriptType: 'wpkh' }, // vpub
  0x0488ade4: { network: 'mainnet', private: true }, // xprv
  0x049d7878: { network: 'mainnet', private: true }, // yprv
  0x04b2430c: { network: 'mainnet', private: true }, // zprv
  0x04358394: { network: 'test', private: true }, // tprv
  0x044a4e28: { network: 'test', private: true }, // uprv
  0x045f18bc: { network: 'test', private: true }, // vprv
});

const PURPOSE_SCRIPT_TYPE: Readonly<Record<string, ImportScriptType>> = Object.freeze({
  '44': 'pkh',
  '49': 'sh-wpkh',
  '84': 'wpkh',
  '86': 'tr',
});

/** A 78-byte serialized extended key of any known version, or undefined. */
function extendedKeyPayload(text: string): Uint8Array | undefined {
  const payload = decodeBase58check(text);
  if (!payload || payload.length !== 78) return undefined;
  return payload;
}

function versionOf(payload: Uint8Array) {
  return EXTENDED_VERSIONS[((payload[0] << 24) | (payload[1] << 16) | (payload[2] << 8) | payload[3]) >>> 0];
}

export interface ParsedExtendedPublicKey {
  /** The text to send: the key with its origin, as pasted (trimmed). */
  extendedKey: string;
  /** From the origin's purpose, else the version (ypub/upub, zpub/vpub), else the given type, else `pkh`. */
  scriptType: ImportScriptType;
}

/**
 * Checks an account extended public key of `network` (depth 3; xpub/ypub/zpub on mainnet, tpub/upub/vpub on the test
 * networks), optionally with its origin `[fingerprint/purpose'/coin'/account']`, and the script type every source names.
 * A private extended key is refused here (`extended-private-key`) and never sent; anything else that does not fit is
 * `invalid-extended-key` (another network: `extended-key-wrong-network`; sources that disagree:
 * `extended-key-script-type-conflict`).
 */
export function parseExtendedPublicKey(
  input: string,
  network: BitcoinNetwork,
  scriptType?: ImportScriptType,
): ParsedExtendedPublicKey {
  const text = typeof input === 'string' ? input.trim() : '';
  const invalid = () => new WalletError('invalid-extended-key', 'This is not an account extended public key');
  const match = /^(?:\[([0-9a-fA-F]{8})((?:\/\d+['hH]){3})\])?([1-9A-HJ-NP-Za-km-z]+)$/.exec(text);
  if (!match) throw invalid();
  const [, , path, key] = match;
  const payload = extendedKeyPayload(key);
  const version = payload && versionOf(payload);
  if (!version) throw invalid();
  if (version.private) {
    wipeBytes(payload);
    throw new WalletError(
      'extended-private-key',
      'This is a private key: add it as a private key, never as a watch-only key',
    );
  }
  if (version.network !== (network === 'mainnet' ? 'mainnet' : 'test')) {
    throw new WalletError('extended-key-wrong-network', 'This key belongs to another network');
  }
  if (payload[4] !== 3) throw invalid();
  try {
    secp256k1.Point.fromHex(payload.slice(45));
  } catch {
    throw invalid();
  }
  const sources: ImportScriptType[] = [];
  if (path) {
    const [purpose, coin] = path
      .slice(1)
      .split('/')
      .map((step) => step.slice(0, -1));
    const fromPurpose = PURPOSE_SCRIPT_TYPE[purpose];
    if (!fromPurpose || coin !== (network === 'mainnet' ? '0' : '1')) throw invalid();
    sources.push(fromPurpose);
  }
  if (version.scriptType) sources.push(version.scriptType);
  if (scriptType !== undefined) sources.push(scriptType);
  if (sources.some((source) => source !== sources[0])) {
    throw new WalletError('extended-key-script-type-conflict', 'The key and its script type do not agree');
  }
  return { extendedKey: text, scriptType: sources[0] ?? 'pkh' };
}

/**
 * Whether a text a user typed into a watch-only field is a secret: a WIF key or a private extended key (also inside a
 * longer text, such as a descriptor), twelve or more words, or 32 bytes in hex. Such input is refused on the device.
 */
export function looksLikePlaintextSecret(input: string): boolean {
  if (typeof input !== 'string') return false;
  const text = input.trim();
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(text)) return true;
  if (text.split(/\s+/).filter((word) => /^\p{L}+$/u.test(word)).length >= 12) return true;
  for (const token of text.match(/[1-9A-HJ-NP-Za-km-z]{50,112}/g) ?? []) {
    if (wifPayload(token)) return true;
    const payload = extendedKeyPayload(token);
    if (payload && versionOf(payload)?.private) return true;
  }
  return false;
}
