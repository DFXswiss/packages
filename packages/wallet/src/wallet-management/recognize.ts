import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { wordlist as english } from '@scure/bip39/wordlists/english';
import * as btc from '@scure/btc-signer';
import type { BitcoinNetwork } from '../config/environment';
import {
  BITCOIN_BASE58_VERSIONS,
  BITCOIN_BIP32_VERSIONS,
  BITCOIN_COIN_TYPE,
  BITCOIN_HRP,
  p2wpkhAddress,
} from '../derivation/bitcoin-keys';
import { descriptorChecksum } from '../derivation/descriptor';
import { seedFromMnemonic } from '../derivation/v1';
import { normalizeImportMnemonic } from '../imported-seed/bip39';
import { IMPORT_SPENDABLE_TYPES, ImportScriptType } from '../imported-seed/script-types';
import { wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { looksLikePlaintextSecret, parseExtendedPublicKey, parseWif } from './keys';

/**
 * Recognition of what a user pastes, types or scans into the one "Add wallet" field (wallet-api `walletManagement`):
 * addresses and BIP-21 URIs, account extended public keys, single-key account descriptors, WIF keys and BIP-39 words
 * (also Standard SeedQR). Pure and offline: nothing is sent, logged or thrown with the input in a message.
 */

/** Why an input cannot be added. */
export type UnsupportedImportReason =
  | 'extended-private-key'
  | 'wrong-network'
  | 'descriptor-checksum'
  | 'descriptor-not-supported'
  | 'descriptor-private-key'
  | 'seed-checksum'
  | 'too-many-addresses'
  | 'unknown';

/** What an input is, as {@link recognizeWalletImport} reads it. */
export type RecognizedImport =
  | { kind: 'addresses'; addresses: string[] }
  | { kind: 'xpub'; extendedKey: string; scriptType?: ImportScriptType }
  | { kind: 'descriptor'; descriptor: string; scriptType: ImportScriptType }
  | { kind: 'private-key'; wif: string }
  | { kind: 'seed'; mnemonic: string; wordCount: number }
  | { kind: 'unsupported'; reason: UnsupportedImportReason };

/**
 * The confirmation of an import: what it will add, as data for the app to word in its language. No field holds a
 * secret (no words, no passphrase, no private key).
 */
export interface ImportPreview {
  kind: RecognizedImport['kind'];
  /** Whether the wallet can only be watched (no key on the device). */
  watchOnly: boolean;
  /** Whether this app can send from it: recovery words (their BIP-84 coins) and a compressed WIF key (P2WPKH). */
  canSend: boolean;
  /** Seed: the number of recovery words. */
  wordCount?: number;
  /** Seed: its first BIP-84 receive address; private key: its address; addresses: the first one. */
  firstAddress?: string;
  /** Addresses: how many (after merging duplicates). */
  addressCount?: number;
  /** xpub and descriptor: the account key without origin, first 8 and last 6 characters (`xpub6CUG...a1b2c3`). */
  keyShort?: string;
  /** xpub and descriptor: the script type when known; private key: `wpkh` (compressed) or `pkh` (uncompressed). */
  scriptType?: ImportScriptType;
}

/** The most addresses one watch-only wallet takes (wallet-api). */
const MAX_ADDRESSES = 50;
/** What separates the entries of an address list. */
const SEPARATORS = /[\s,;]+/u;
/** One BIP-21 URI (any case of the scheme); the query, which may hold spaces in a label, is ignored. */
const BIP21 = /^bitcoin:(?:\/\/)?([^?\s]*)(?:\?.*)?$/i;
/**
 * The whole input is one line holding one BIP-21 URI whose query has raw spaces (a label such as `Shop (Zurich)`);
 * a second line never belongs to it.
 */
const BIP21_LINE = /^bitcoin:(?:\/\/)?[^?\s]*\?[^\r\n]*$/i;
/** How a descriptor starts: its script function. Other text with a `(` (a label, a note) is no descriptor. */
const DESCRIPTOR_START = /^[a-z_]+\(/;
/** List numbering in front of a recovery word (`1.`, `2)`, `3:`, `4`). */
const NUMBERING = /^\d+[.):]?/u;
const WORD = /^\p{L}[\p{L}\p{M}]*$/u;
/** Standard SeedQR: four digits per word index of the English list, 12 or 24 words. */
const SEED_QR = /^(?:\d{48}|\d{96})$/;
const NETWORKS = Object.keys(BITCOIN_HRP) as BitcoinNetwork[];
const UPPER_BECH32 = /^(?:BC|TB|BCRT)1[0-9A-Z]+$/;

// A single-key account descriptor: `[origin]key/<0;1>/*` or `key/0/*` inside wpkh, pkh, tr or sh(wpkh).
const KEY = String.raw`(\[[0-9a-fA-F]{8}(?:/\d+['hH]?)*\])?([1-9A-HJ-NP-Za-km-z]+)/(?:<0;1>|0)/\*`;
export const SINGLE_KEY = new RegExp(String.raw`^(?:(wpkh|pkh|tr)\(${KEY}\)|sh\(wpkh\(${KEY}\)\))$`);
/** The origin `parseExtendedPublicKey` checks: fingerprint and three hardened steps. */
const ACCOUNT_ORIGIN = /^\[[0-9a-fA-F]{8}(?:\/\d+['hH]){3}\]$/;
/** Any other output descriptor (BIP-380 to BIP-386): recognised, but not a single-key account. */
export const OTHER_DESCRIPTOR =
  /^(?:sh|wsh|pk|pkh|wpkh|combo|multi|sortedmulti|multi_a|sortedmulti_a|tr|addr|raw|rawtr)\(/;

/** The longest descriptor wallet-api takes. */
const MAX_DESCRIPTOR_LENGTH = 300;
const base58check = createBase58check(sha256);
/** SLIP-132 public versions and the standard BIP-32 version of their network (xpub, tpub). */
const SLIP132_STANDARD_VERSION: Readonly<Record<number, number>> = Object.freeze({
  0x049d7cb2: 0x0488b21e, // ypub -> xpub
  0x04b24746: 0x0488b21e, // zpub -> xpub
  0x044a5262: 0x043587cf, // upub -> tpub
  0x045f1cf6: 0x043587cf, // vpub -> tpub
});

export const DESCRIPTOR_SCRIPT_TYPE: Readonly<Record<string, ImportScriptType>> = Object.freeze({
  wpkh: 'wpkh',
  pkh: 'pkh',
  tr: 'tr',
  sh: 'sh-wpkh',
});

function unsupported(reason: UnsupportedImportReason): RecognizedImport {
  return { kind: 'unsupported', reason };
}

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown })?.code;
}

function btcNetwork(network: BitcoinNetwork) {
  return { bech32: BITCOIN_HRP[network], ...BITCOIN_BASE58_VERSIONS[network] };
}

function isAddressOn(address: string, network: BitcoinNetwork): boolean {
  try {
    btc.Address(btcNetwork(network)).decode(address);
    return true;
  } catch {
    return false;
  }
}

/** An address of `network` (a BIP-21 URI gives its address; an upper-case bech32 address is read in lower case). */
function checkAddress(
  token: string,
  network: BitcoinNetwork,
): { address: string } | { reason: UnsupportedImportReason } {
  const uri = BIP21.exec(token);
  const text = uri ? uri[1] : token;
  // A bech32 address in capitals (as QR codes carry it) is read in lower case; a base58 address keeps its case.
  const address = UPPER_BECH32.test(text) ? text.toLowerCase() : text;
  if (isAddressOn(address, network)) return { address };
  return { reason: NETWORKS.some((other) => isAddressOn(address, other)) ? 'wrong-network' : 'unknown' };
}

/** Whether a token is an address (or BIP-21 URI) of any network; `recognizeAddresses` then names a wrong network. */
function isAnyAddress(token: string, network: BitcoinNetwork): boolean {
  const checked = checkAddress(token, network);
  return !('reason' in checked) || checked.reason === 'wrong-network';
}

/**
 * Whether the input is one BIP-21 URI with raw spaces in its query: one line, and no later piece is an address or a URI
 * of its own (`bitcoin:A?amount=1 B` is two entries, so B is never dropped).
 */
function isSingleUri(input: string, pieces: string[], network: BitcoinNetwork): boolean {
  if (pieces.length < 2 || !BIP21_LINE.test(input)) return false;
  return pieces.slice(1).every((piece) => !isAnyAddress(piece, network));
}

function recognizeAddresses(tokens: string[], network: BitcoinNetwork): RecognizedImport {
  const addresses = new Set<string>();
  let wrongNetwork = false;
  for (const token of tokens) {
    const checked = checkAddress(token, network);
    if ('address' in checked) addresses.add(checked.address);
    else if (checked.reason === 'wrong-network') wrongNetwork = true;
    else return unsupported('unknown');
  }
  if (wrongNetwork) return unsupported('wrong-network');
  if (addresses.size > MAX_ADDRESSES) return unsupported('too-many-addresses');
  return { kind: 'addresses', addresses: [...addresses] };
}

/** An extended key or a WIF key, or undefined when the token is neither. */
function recognizeKey(token: string, network: BitcoinNetwork): RecognizedImport | undefined {
  try {
    const parsed = parseExtendedPublicKey(token, network);
    // Only an origin or a SLIP-132 version fixes the type; otherwise the parser's default `pkh` is no statement.
    const fixed = token.startsWith('[') || parsed.scriptType !== 'pkh';
    return { kind: 'xpub', extendedKey: parsed.extendedKey, ...(fixed ? { scriptType: parsed.scriptType } : {}) };
  } catch (error) {
    if (codeOf(error) === 'extended-private-key') return unsupported('extended-private-key');
    if (codeOf(error) === 'extended-key-wrong-network') return unsupported('wrong-network');
    if (codeOf(error) === 'extended-key-script-type-conflict') return unsupported('unknown');
  }
  try {
    wipeBytes(parseWif(token, network).privateKey);
    return { kind: 'private-key', wif: token };
  } catch (error) {
    if (codeOf(error) === 'private-key-wrong-network') return unsupported('wrong-network');
  }
  return undefined;
}

function recognizeSeed(text: string): RecognizedImport {
  try {
    const { mnemonic, wordCount } = normalizeImportMnemonic(text);
    return { kind: 'seed', mnemonic, wordCount };
  } catch (error) {
    // An Electrum seed fails the BIP-39 checksum as well.
    const code = codeOf(error);
    return unsupported(code === 'mnemonic-checksum' || code === 'mnemonic-electrum' ? 'seed-checksum' : 'unknown');
  }
}

function recognizeSeedQr(digits: string): RecognizedImport {
  const words = (digits.match(/\d{4}/g) as string[]).map((group) => english[Number(group)]);
  if (words.some((word) => word === undefined)) return unsupported('unknown');
  return recognizeSeed(words.join(' '));
}

/** The words of a list of recovery words (numbering dropped), or undefined when an entry is no word. */
function seedWords(tokens: string[]): string[] | undefined {
  const words = tokens.map((token) => token.replace(NUMBERING, '')).filter((word) => word.length > 0);
  return words.length > 0 && words.every((word) => WORD.test(word)) ? words : undefined;
}

/**
 * The account key in the standard BIP-32 version: a SLIP-132 ypub/zpub becomes an xpub, a upub/vpub a tpub (same key
 * bytes). wallet-api, like Bitcoin Core, takes descriptors over xpub/tpub only. Other keys stay as they are.
 */
export function standardExtendedKey(key: string): string {
  // The key passed `parseExtendedPublicKey`, so it decodes.
  const payload = base58check.decode(key);
  const version = SLIP132_STANDARD_VERSION[new DataView(payload.buffer, payload.byteOffset).getUint32(0)];
  if (version === undefined) return key;
  const standard = Uint8Array.from(payload);
  new DataView(standard.buffer).setUint32(0, version);
  return base58check.encode(standard);
}

function recognizeDescriptor(input: string, network: BitcoinNetwork): RecognizedImport {
  if (looksLikePlaintextSecret(input)) return unsupported('descriptor-private-key');
  // wallet-api's limit; a single-key account descriptor is far shorter (about 170 characters).
  if (input.length > MAX_DESCRIPTOR_LENGTH) {
    return unsupported(OTHER_DESCRIPTOR.test(input) ? 'descriptor-not-supported' : 'unknown');
  }
  const hash = input.lastIndexOf('#');
  const body = hash < 0 ? input : input.slice(0, hash);
  if (hash >= 0) {
    let expected: string;
    try {
      expected = descriptorChecksum(body);
    } catch {
      return unsupported('unknown');
    }
    if (input.slice(hash + 1) !== expected) return unsupported('descriptor-checksum');
  }
  const match = SINGLE_KEY.exec(body);
  if (!match) return unsupported(OTHER_DESCRIPTOR.test(body) ? 'descriptor-not-supported' : 'unknown');
  const scriptType = DESCRIPTOR_SCRIPT_TYPE[match[1] ?? 'sh'];
  const origin = match[2] ?? match[4];
  const key = (match[3] ?? match[5]) as string;
  try {
    // The origin is checked where the parser reads it (fingerprint and three hardened steps); wallet-api decides others.
    parseExtendedPublicKey(origin && ACCOUNT_ORIGIN.test(origin) ? `${origin}${key}` : key, network, scriptType);
  } catch (error) {
    if (codeOf(error) === 'extended-key-wrong-network') return unsupported('wrong-network');
    if (codeOf(error) === 'extended-key-script-type-conflict') return unsupported('descriptor-not-supported');
    return unsupported('unknown');
  }
  // A SLIP-132 key (exported so by some wallets) is sent as xpub/tpub with a new checksum; the input's was checked above.
  const standard = standardExtendedKey(key);
  if (standard === key) return { kind: 'descriptor', descriptor: input, scriptType };
  const normalised = body.replace(key, standard);
  return {
    kind: 'descriptor',
    descriptor: hash < 0 ? normalised : `${normalised}#${descriptorChecksum(normalised)}`,
    scriptType,
  };
}

/**
 * What a pasted, typed or scanned text is, for `bitcoinNetwork`:
 * - `addresses`: 1 to 50 addresses of the network, separated by whitespace, `,` or `;`, duplicates merged; a BIP-21
 *   `bitcoin:` URI (any case, query ignored) gives its address;
 * - `xpub`: an account xpub/ypub/zpub (tpub/upub/vpub) with or without its `[fingerprint/path]` origin; `scriptType`
 *   only when the origin's purpose or the SLIP-132 version fixes it (else wallet-api's candidates decide);
 * - `descriptor`: a single-key account descriptor `wpkh`, `tr`, `sh(wpkh)` or `pkh` over `[origin]xpub/<0;1>/*` or
 *   `/0/*`, at most 300 characters, its checksum checked when present; a SLIP-132 key comes back as xpub/tpub with a
 *   new checksum;
 * - `private-key`: a WIF key of the network;
 * - `seed`: BIP-39 recovery words (12 to 24, checksum valid; numbering is dropped), also a Standard SeedQR;
 * - `unsupported` with the reason otherwise.
 * Nothing is sent or logged; no error carries the input.
 */
export function recognizeWalletImport(text: string, bitcoinNetwork: BitcoinNetwork): RecognizedImport {
  const input = typeof text === 'string' ? text.trim() : '';
  if (input.length === 0) return unsupported('unknown');
  if (/^\d+$/.test(input)) return SEED_QR.test(input) ? recognizeSeedQr(input) : unsupported('unknown');
  if (DESCRIPTOR_START.test(input)) return recognizeDescriptor(input, bitcoinNetwork);
  const pieces = input.split(SEPARATORS).filter((token) => token.length > 0);
  const tokens = isSingleUri(input, pieces, bitcoinNetwork) ? [input] : pieces;
  if (tokens.length === 1) {
    const key = recognizeKey(tokens[0], bitcoinNetwork);
    if (key) return key;
  }
  // Addresses first: a base58 address may hold no digit but its leading `1` (vanity, burn and testnet `m`/`n`
  // addresses) and would otherwise pass for a word. No BIP-39 word is a valid address (base58check).
  if (tokens.every((token) => isAnyAddress(token, bitcoinNetwork))) return recognizeAddresses(tokens, bitcoinNetwork);
  const words = seedWords(tokens);
  if (words) return recognizeSeed(words.join(' '));
  return recognizeAddresses(tokens, bitcoinNetwork);
}

/**
 * Checks a single-key account descriptor before it is sent (`WalletManagement.addDescriptor`): a private key in it is
 * `plaintext-secret-refused`, a wrong checksum `descriptor-checksum`, another kind (e.g. multisig)
 * `descriptor-not-supported`, a key of another network `extended-key-wrong-network`, anything else
 * `invalid-descriptor`. No message carries the input.
 */
export function parseAccountDescriptor(
  input: string,
  bitcoinNetwork: BitcoinNetwork,
): { descriptor: string; scriptType: ImportScriptType } {
  const recognized = recognizeDescriptor(typeof input === 'string' ? input.trim() : '', bitcoinNetwork);
  if (recognized.kind === 'descriptor') return { descriptor: recognized.descriptor, scriptType: recognized.scriptType };
  switch ((recognized as { reason: UnsupportedImportReason }).reason) {
    case 'descriptor-private-key':
      throw new WalletError('plaintext-secret-refused', 'This descriptor holds a private key: it is not sent');
    case 'descriptor-checksum':
      throw new WalletError('descriptor-checksum', 'The descriptor does not match its checksum');
    case 'descriptor-not-supported':
      throw new WalletError('descriptor-not-supported', 'Only single-key account descriptors can be added');
    case 'wrong-network':
      throw new WalletError('extended-key-wrong-network', 'This key belongs to another network');
    default:
      throw new WalletError('invalid-descriptor', 'This is not an account descriptor');
  }
}

/** First 8 and last 6 characters of a key, for the confirmation. */
function shorten(key: string): string {
  return `${key.slice(0, 8)}...${key.slice(-6)}`;
}

/** The first BIP-84 receive address of recovery words without passphrase. */
function firstSeedAddress(mnemonic: string, network: BitcoinNetwork): string {
  const seed = seedFromMnemonic(normalizeImportMnemonic(mnemonic).mnemonic, '');
  try {
    const root = HDKey.fromMasterSeed(seed, BITCOIN_BIP32_VERSIONS[network]);
    try {
      // The derived node holds its own private key: it is wiped as well as the root and the seed.
      const child = root.derive(`m/84'/${BITCOIN_COIN_TYPE[network]}'/0'/0/0`);
      try {
        return p2wpkhAddress(child.publicKey as Uint8Array, network);
      } finally {
        child.wipePrivateData();
      }
    } finally {
      root.wipePrivateData();
    }
  } finally {
    wipeBytes(seed);
  }
}

/**
 * The address and type of a WIF key: P2WPKH for a compressed key, P2PKH for an uncompressed one (as wallet-api watches
 * it).
 */
function privateKeyAddress(wif: string, network: BitcoinNetwork): { address: string; scriptType: ImportScriptType } {
  const { privateKey, publicKey, compressed } = parseWif(wif, network);
  wipeBytes(privateKey);
  return compressed
    ? { address: p2wpkhAddress(publicKey, network), scriptType: 'wpkh' }
    : { address: btc.p2pkh(publicKey, btcNetwork(network)).address as string, scriptType: 'pkh' };
}

/**
 * What an import will add, for the confirmation, as data the app words in its language; never a secret. Seed: the word
 * count and the first BIP-84 receive address; WIF: its address and type; xpub and descriptor: the key shortened and the
 * script type when known; addresses: their count and the first one.
 */
export function importPreview(recognized: RecognizedImport, bitcoinNetwork: BitcoinNetwork): ImportPreview {
  switch (recognized.kind) {
    case 'addresses':
      return {
        kind: 'addresses',
        watchOnly: true,
        canSend: false,
        addressCount: recognized.addresses.length,
        firstAddress: recognized.addresses[0],
      };
    case 'xpub':
      return {
        kind: 'xpub',
        watchOnly: true,
        canSend: false,
        keyShort: shorten(recognized.extendedKey.replace(/^\[[^\]]*\]/, '')),
        ...(recognized.scriptType ? { scriptType: recognized.scriptType } : {}),
      };
    case 'descriptor': {
      const match = SINGLE_KEY.exec(recognized.descriptor.replace(/#.*$/s, ''));
      const key = match ? ((match[3] ?? match[5]) as string) : recognized.descriptor;
      return {
        kind: 'descriptor',
        watchOnly: true,
        canSend: false,
        keyShort: shorten(key),
        scriptType: recognized.scriptType,
      };
    }
    case 'private-key': {
      const { address, scriptType } = privateKeyAddress(recognized.wif, bitcoinNetwork);
      return {
        kind: 'private-key',
        watchOnly: false,
        canSend: IMPORT_SPENDABLE_TYPES.has(scriptType),
        firstAddress: address,
        scriptType,
      };
    }
    case 'seed':
      return {
        kind: 'seed',
        watchOnly: false,
        canSend: true,
        wordCount: recognized.wordCount,
        firstAddress: firstSeedAddress(recognized.mnemonic, bitcoinNetwork),
      };
    default:
      return { kind: 'unsupported', watchOnly: true, canSend: false };
  }
}
