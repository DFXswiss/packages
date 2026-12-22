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
  mutinynet: 0xef,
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
    // `isValidPrivateKey` and `ProjectivePoint`: present in every version the manifest's `~1.9.1` admits.
    if (!secp256k1.utils.isValidPrivateKey(privateKey)) {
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

/** Extended key versions: the network, whether the key is private, and the script type a public version names. */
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

/** The first hardened BIP-32 child number. */
const HARDENED = 0x80000000;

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
 * networks), optionally with its origin `[fingerprint/purpose'/coin'/account']` (coin type 0 on mainnet, 1 on the test
 * networks, account below 2^31; without an origin, the key's own child number must be hardened, as wallet-api takes the
 * account number from it), and the script type every source names.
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
    secp256k1.ProjectivePoint.fromHex(payload.slice(45));
  } catch {
    throw invalid();
  }
  const sources: ImportScriptType[] = [];
  if (path) {
    // As wallet-api: the purpose compared as a number, the coin type of the network, an account below 2^31.
    const [purpose, coin, account] = path
      .slice(1)
      .split('/')
      .map((step) => Number(step.slice(0, -1)));
    const fromPurpose = PURPOSE_SCRIPT_TYPE[String(purpose)];
    if (!fromPurpose || coin !== (network === 'mainnet' ? 0 : 1) || account >= HARDENED) throw invalid();
    sources.push(fromPurpose);
  } else if (new DataView(payload.buffer, payload.byteOffset).getUint32(9) < HARDENED) {
    // Without an origin wallet-api takes the account number from the key's own child number, which must be hardened.
    throw invalid();
  }
  if (version.scriptType) sources.push(version.scriptType);
  if (scriptType !== undefined) sources.push(scriptType);
  if (sources.some((source) => source !== sources[0])) {
    throw new WalletError('extended-key-script-type-conflict', 'The key and its script type do not agree');
  }
  return { extendedKey: text, scriptType: sources[0] ?? 'pkh' };
}

// The secret check of watch-only input follows the plaintext guard of wallet-api's wallet routes (`findSecret`), so
// what the service would refuse is refused here, before it is sent.

/** Words in a row that count as a mnemonic: the shortest BIP-39 mnemonic has 12. */
const MIN_MNEMONIC_WORDS = 12;
/** What separates the pieces of a text: anything but letters, combining marks and digits. */
const PIECE_SEPARATOR = /[^\p{L}\p{M}\p{Nd}]+/u;
/** List numbering in front of a word (`1.abandon`, `2)ability`, `3abandon`). */
const LEADING_DIGITS = /^\p{Nd}+/u;
/** A word as a person writes it: lower case, capitalised or capitals (2 letters or more), or of a script without case. */
const CASED_WORD = /^(?:\p{Ll}[\p{Ll}\p{M}]*|\p{Lu}[\p{Ll}\p{M}]*|\p{Lu}[\p{Lu}\p{M}]*)$/u;
const UNCASED_WORD = /^[\p{Lo}\p{M}]+$/u;
/** A Han character: each word of the Chinese BIP-39 lists is one, so each counts as a word, also without separators. */
const HAN_CHARACTER = /\p{Script=Han}/gu;
/** 32 bytes in hex: a raw private key (a public key has 33 or 65). */
const RAW_PRIVATE_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;
/** A run of base58 characters at least as long as the shortest private key text (an uncompressed WIF). */
const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]{51,}/g;
/** The lengths of the texts of private keys and the first characters each can have (WIF, private extended keys). */
const KEY_WINDOWS: readonly (readonly [number, (window: string) => boolean])[] = [
  [51, (window) => window[0] === '5' || window[0] === '9'],
  [52, (window) => window[0] === 'K' || window[0] === 'L' || window[0] === 'c'],
  [111, (window) => window.startsWith('prv', 1)],
  [112, (window) => window.startsWith('prv', 1)],
];
/** Decodes one check may spend; input that needs more counts as a secret. */
const MAX_KEY_DECODES = 256;

function isWord(piece: string): boolean {
  if (UNCASED_WORD.test(piece)) return true;
  return CASED_WORD.test(piece) && piece.replace(/\p{M}/gu, '').length >= 2;
}

/**
 * Twelve or more words in a row over all `texts`, whatever separates them (also commas, numbering, list entries); each
 * Han character is a word of its own (Chinese mnemonics are often written without separators); an entry that is no
 * text (`null`) ends the run.
 */
function containsMnemonic(texts: readonly (string | null)[]): boolean {
  let run = 0;
  for (const text of texts) {
    if (text === null) {
      run = 0;
      continue;
    }
    for (const piece of text.replace(HAN_CHARACTER, ' $& ').split(PIECE_SEPARATOR)) {
      const word = piece.replace(LEADING_DIGITS, '');
      if (word === '') continue;
      run = isWord(word) ? run + 1 : 0;
      if (run >= MIN_MNEMONIC_WORDS) return true;
    }
  }
  return false;
}

/** A WIF key or a private extended key of any version (its key data starts with a zero byte). */
function isPrivateKeyText(text: string): boolean {
  if (wifPayload(text)) return true;
  const payload = extendedKeyPayload(text);
  return payload !== undefined && payload[45] === 0x00;
}

/** Whether a private key text stands anywhere in `text`, also inside a longer run of base58 characters. */
function containsPrivateKey(text: string, budget: { decodes: number }): boolean {
  for (const run of text.match(BASE58_RUN) ?? []) {
    for (const [length, fits] of KEY_WINDOWS) {
      for (let start = 0; start + length <= run.length; start++) {
        const window = run.slice(start, start + length);
        if (!fits(window)) continue;
        budget.decodes -= 1;
        if (budget.decodes < 0 || isPrivateKeyText(window)) return true;
      }
    }
  }
  return false;
}

/**
 * Whether what a user typed into a watch-only field is a secret: a WIF key or a private extended key (also inside a
 * longer text, such as a descriptor or an origin), 32 bytes in hex, or twelve or more words in a row, whatever separates
 * them; for a list, the words run on from one entry to the next. Such input is refused on the device and never sent.
 */
export function looksLikePlaintextSecret(input: string | readonly string[]): boolean {
  const entries = (Array.isArray(input) ? input : [input]).map((text) =>
    typeof text === 'string' ? text.trim() : null,
  );
  if (containsMnemonic(entries)) return true;
  const budget = { decodes: MAX_KEY_DECODES };
  return entries.some((text) => text !== null && (RAW_PRIVATE_KEY.test(text) || containsPrivateKey(text, budget)));
}
