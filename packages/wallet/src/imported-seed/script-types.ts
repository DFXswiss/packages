/**
 * Script types of an imported seed (M-03 part B, decision E-28): BIP-84 P2WPKH, BIP-86 P2TR (key path), BIP-49
 * P2SH-P2WPKH, BIP-44 P2PKH, each account 0. The names are those of wallet-api (`scriptType`).
 */
export type ImportScriptType = 'wpkh' | 'tr' | 'sh-wpkh' | 'pkh';

export const IMPORT_SCRIPT_TYPES: readonly ImportScriptType[] = Object.freeze(['wpkh', 'tr', 'sh-wpkh', 'pkh']);

/** The BIP-44 purpose of each type. */
export const IMPORT_PURPOSE: Readonly<Record<ImportScriptType, number>> = Object.freeze({
  wpkh: 84,
  tr: 86,
  'sh-wpkh': 49,
  pkh: 44,
});

/**
 * Types the device can spend from in this release. Coins of the other types are shown, not spent: wallet-api prepares
 * and checks only P2WPKH inputs so far (README of wallet-api, section "Imported seeds"), so the app moves them with
 * another wallet that holds the words.
 */
export const IMPORT_SPENDABLE_TYPES: ReadonlySet<ImportScriptType> = new Set<ImportScriptType>(['wpkh']);
