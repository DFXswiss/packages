import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import type { BitcoinNetwork } from '../config/environment';
import {
  BITCOIN_BASE58_VERSIONS,
  BITCOIN_BIP32_VERSIONS,
  BITCOIN_HRP,
  BitcoinChain,
  checkChain,
  checkIndex,
} from '../derivation/bitcoin-keys';
import { KeyRing, importAccountNodes } from '../derivation/keyring';
import { WalletError } from '../util/errors';
import { IMPORT_PURPOSE, IMPORT_SCRIPT_TYPES, ImportScriptType } from './script-types';

const INPUT_CHARSET =
  '0123456789()[],\'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#"\\ ';
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0xf5dee51989n, 0xa9fdca3312n, 0x1bab10e32dn, 0x3706b1677an, 0x644d626ffdn];

function polymod(symbols: number[]): bigint {
  let chk = 1n;
  for (const value of symbols) {
    const top = chk >> 35n;
    chk = ((chk & 0x7ffffffffn) << 5n) ^ BigInt(value);
    for (let i = 0; i < 5; i++) if ((top >> BigInt(i)) & 1n) chk ^= GENERATOR[i];
  }
  return chk;
}

/** The BIP-380 checksum of a descriptor of the descriptor character set. */
export function descriptorChecksum(descriptor: string): string {
  const symbols: number[] = [];
  const groups: number[] = [];
  for (const char of descriptor) {
    const value = INPUT_CHARSET.indexOf(char);
    if (value < 0) throw new WalletError('invalid-descriptor', 'Character outside the descriptor set');
    symbols.push(value & 31);
    groups.push(value >> 5);
    if (groups.length === 3) {
      symbols.push(groups[0] * 9 + groups[1] * 3 + groups[2]);
      groups.length = 0;
    }
  }
  if (groups.length === 1) symbols.push(groups[0]);
  else if (groups.length === 2) symbols.push(groups[0] * 3 + groups[1]);
  const checksum = polymod([...symbols, 0, 0, 0, 0, 0, 0, 0, 0]) ^ 1n;
  return Array.from({ length: 8 }, (_, i) => CHECKSUM_CHARSET[Number((checksum >> BigInt(5 * (7 - i))) & 31n)]).join(
    '',
  );
}

/** The public account of one script type of an imported seed, as wallet-api registers it. */
export interface ImportAccount {
  scriptType: ImportScriptType;
  /** `m/<purpose>'/<coin>'/0'`. */
  path: string;
  /** Extended public key of the account (xpub, tpub on the test networks). */
  xpub: string;
  fingerprint: string;
  /** Public descriptor for receive and change with origin and BIP-380 checksum, e.g. `tr([fp/86h/0h/0h]xpub/<0;1>/*)#…`. */
  descriptor: string;
}

function wrap(type: ImportScriptType, key: string): string {
  switch (type) {
    case 'tr':
      return `tr(${key})`;
    case 'sh-wpkh':
      return `sh(wpkh(${key}))`;
    case 'pkh':
      return `pkh(${key})`;
    default:
      return `wpkh(${key})`;
  }
}

/** The four public accounts (BIP-84, BIP-86, BIP-49, BIP-44) of an imported seed's ring, in registration order. */
export function importAccounts(keys: KeyRing): ImportAccount[] {
  const nodes = importAccountNodes(keys);
  return IMPORT_SCRIPT_TYPES.map((scriptType) => {
    const { path, xpub, fingerprint } = nodes[scriptType];
    const origin = path.replace(/^m/, fingerprint).replace(/'/g, 'h');
    const body = wrap(scriptType, `[${origin}]${xpub}/<0;1>/*`);
    return { scriptType, path, xpub, fingerprint, descriptor: `${body}#${descriptorChecksum(body)}` };
  });
}

/**
 * The address of `chain/index` of a public import account, by its script type: P2WPKH, P2TR with the BIP-86 key-path
 * tweak, P2SH-P2WPKH, or P2PKH. Uses only the extended public key.
 */
export function importAddress(
  account: Pick<ImportAccount, 'scriptType' | 'xpub'>,
  network: BitcoinNetwork,
  chain: BitcoinChain,
  index: number,
): string {
  checkChain(chain);
  checkIndex(index);
  if (!IMPORT_SCRIPT_TYPES.includes(account.scriptType)) {
    throw new WalletError('invalid-descriptor', `Unknown script type: ${String(account.scriptType)}`);
  }
  const publicKey = HDKey.fromExtendedKey(account.xpub, BITCOIN_BIP32_VERSIONS[network])
    .deriveChild(chain)
    .deriveChild(index).publicKey as Uint8Array;
  const params = { bech32: BITCOIN_HRP[network], ...BITCOIN_BASE58_VERSIONS[network] };
  switch (account.scriptType) {
    case 'tr':
      return btc.p2tr(publicKey.subarray(1), undefined, params).address as string;
    case 'sh-wpkh':
      return btc.p2sh(btc.p2wpkh(publicKey, params), params).address as string;
    case 'pkh':
      return btc.p2pkh(publicKey, params).address as string;
    default:
      return btc.p2wpkh(publicKey, params).address as string;
  }
}

/** The BIP-44 purpose of a type, e.g. for its display name. */
export function importPurpose(type: ImportScriptType): number {
  return IMPORT_PURPOSE[type];
}
