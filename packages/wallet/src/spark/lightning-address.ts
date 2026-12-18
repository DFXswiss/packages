import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import type { WalletEnv } from '../config/environment';

/**
 * The wallet's own Lightning address `<name>@<address domain>` (wallet-api docs/lightning-address.md, sections 4 and
 * 5). The sync service of wallet-api registers it with the LNURL server; this device only checks and signs the one
 * register message of its own name, and shows the address only when it equals its own derivation.
 */

/**
 * The address domain per environment, pinned in the client and never taken from the server, a URL or user input: the
 * device signs a register message only for this domain. An environment without a domain signs no register message and
 * shows no Lightning address.
 */
export const LIGHTNING_ADDRESS_DOMAINS: Readonly<Record<WalletEnv, string | null>> = Object.freeze({
  prd: 'dfx.swiss',
  dev: 'dev.dfx.swiss',
  stg: null,
  loc: null,
});

/** The label of the name derivation, version 1 (section 5). */
export const LIGHTNING_ADDRESS_NAME_LABEL = 'dfx-lightning-address:v1';

/** A name is the first 16 lower-case hex characters of the derivation (the edge pattern `^[0-9a-f]{16}$`). */
export const LIGHTNING_ADDRESS_NAME_LENGTH = 16;

/** The LNURL server accepts a signed message within 600 seconds of its clock, in either direction. */
export const LNURL_MESSAGE_VALIDITY_SECONDS = 600;

/** The prefix of every message of the LNURL server's signed API from version 2 on; Breez reserves it. */
export const LNURL_MESSAGE_PREFIX = 'breez-lnurl:';

/** The version line of a register message. */
export const LNURL_MESSAGE_VERSION = 'breez-lnurl:v2';

/** The title of wallet-api's Spark identity proof; no Spark signature of this device ever covers it outside its flow. */
export const SPARK_IDENTITY_PROOF_TITLE = 'DFX wallet: prove Spark identity';

const DOMAIN_LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_PATTERN = new RegExp(`^${DOMAIN_LABEL}(\\.${DOMAIN_LABEL})*$`);
const IDENTITY_PATTERN = /^0[23][0-9a-f]{64}$/;

function invalid(message: string): WalletError {
  return new WalletError('invalid-lightning-address', message);
}

/** The domain in lower case; refused unless it is a host name of at most 253 characters. */
export function normalizeLightningAddressDomain(domain: string): string {
  const lower = typeof domain === 'string' ? domain.toLowerCase() : '';
  if (lower.length > 253 || !DOMAIN_PATTERN.test(lower)) throw invalid('Not a Lightning-address domain');
  return lower;
}

function normalizeIdentity(identityPublicKey: string): string {
  const lower = typeof identityPublicKey === 'string' ? identityPublicKey.toLowerCase() : '';
  if (!IDENTITY_PATTERN.test(lower)) throw invalid('Not a compressed Spark identity public key in hex');
  return lower;
}

/**
 * The name of the wallet's Lightning address on `domain` (section 5): the first 16 characters of the lower-case hex of
 * SHA-256 over the UTF-8 of `dfx-lightning-address:v1`, LF, the domain in lower case, LF, the identity public key as 66
 * lower-case hex characters. Fixed for an identity and a domain; never chosen.
 */
export function lightningAddressName(domain: string, identityPublicKey: string): string {
  const text = [
    LIGHTNING_ADDRESS_NAME_LABEL,
    normalizeLightningAddressDomain(domain),
    normalizeIdentity(identityPublicKey),
  ];
  return bytesToHex(sha256(utf8ToBytes(text.join('\n')))).slice(0, LIGHTNING_ADDRESS_NAME_LENGTH);
}

/** The wallet's Lightning address `<name>@<domain>` for its identity. */
export function lightningAddressOf(domain: string, identityPublicKey: string): string {
  return `${lightningAddressName(domain, identityPublicKey)}@${normalizeLightningAddressDomain(domain)}`;
}

/** The fixed description of the address, `Pay to <name>@<domain>`, whose SHA-256 the register message names. */
export function lightningAddressDescription(name: string, domain: string): string {
  return `Pay to ${name}@${domain}`;
}

export interface LightningAddressRegister {
  domain: string;
  name: string;
  /** Seconds since the epoch. */
  timestamp: number;
}

/**
 * The register message as the LNURL server verifies it: `breez-lnurl:v2`, `register`, the domain, the name, the SHA-256
 * hex of the description and the timestamp, joined by LF, without a final line end.
 */
export function lightningAddressRegisterMessage(register: LightningAddressRegister): string {
  const { domain, name, timestamp } = register;
  const descriptionHash = bytesToHex(sha256(utf8ToBytes(lightningAddressDescription(name, domain))));
  return [LNURL_MESSAGE_VERSION, 'register', domain, name, descriptionHash, String(timestamp)].join('\n');
}

/** Why the bytes are not the register message of this device's own name. */
export type LightningAddressRegisterRefusal =
  | 'message-format'
  | 'message-domain'
  | 'message-name'
  | 'message-description'
  | 'message-timestamp';

/** The decoded text of `bytes`, or `undefined` when they are no valid UTF-8 (a BOM stays in the text). */
function utf8Text(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Checks `bytes` against the register message of this device's own name (section 4): exactly six fields joined by LF
 * (no further field, no final line end, no BOM), `breez-lnurl:v2` and `register`, the pinned `domain`, the `name` the
 * device derived itself, the SHA-256 hex of `Pay to <name>@<domain>`, and a timestamp of digits only within 600
 * seconds of the device clock (`nowMs`). Returns `undefined` for that message and the first failed check otherwise.
 */
export function checkLightningAddressRegister(
  bytes: Uint8Array,
  expected: { domain: string; name: string },
  nowMs: number,
): LightningAddressRegisterRefusal | undefined {
  const text = utf8Text(bytes);
  if (text === undefined) return 'message-format';
  const fields = text.split('\n');
  if (fields.length !== 6 || fields[0] !== LNURL_MESSAGE_VERSION || fields[1] !== 'register') return 'message-format';
  const [, , domain, name, descriptionHash, timestamp] = fields;
  if (domain !== expected.domain) return 'message-domain';
  if (name !== expected.name) return 'message-name';
  const expectedHash = bytesToHex(sha256(utf8ToBytes(lightningAddressDescription(expected.name, expected.domain))));
  if (descriptionHash !== expectedHash) return 'message-description';
  // Digits only, no sign and no leading zero, as the SDK writes it; at most 12 digits keeps it an exact number.
  if (!/^(0|[1-9][0-9]{0,11})$/.test(timestamp)) return 'message-timestamp';
  // A clock that is no number cannot show the timestamp is fresh: refused, never passed.
  if (!Number.isFinite(nowMs)) return 'message-timestamp';
  if (Math.abs(Number(timestamp) - nowMs / 1000) > LNURL_MESSAGE_VALIDITY_SECONDS) return 'message-timestamp';
  return undefined;
}

const LNURL_PREFIX_BYTES = utf8ToBytes(LNURL_MESSAGE_PREFIX);

/**
 * The forms of the LNURL server's messages from before version 2 that it still accepts: a register `<name>-<timestamp>`,
 * an unregister `unregister:<name>-<timestamp>`, a recover or metadata read `<identity>-<timestamp>`, a transfer
 * `transfer:<name>-<to identity>`. Each is one text with a `-` and without white space or control characters. Every
 * such text is taken for one, more than the server's names allow, so no old form passes. U+FEFF (a BOM) counts as white
 * space in a pattern, but no number of them, at any place, may hide an old form: it is left out here.
 */
const NOT_IN_LNURL_LEGACY_FORM = /[^\S\uFEFF]|\p{Cc}/u;

/**
 * True when `bytes` are a message of the LNURL server in any form, the register included: bytes that start with
 * `breez-lnurl:`, also after any number of BOMs, or valid UTF-8 in one of the forms from before version 2, with BOMs at
 * any place. The device refuses such bytes on every call that signs caller-chosen bytes with the identity key, except
 * the one register message of the job `address`. Operator challenges and deposit or exit statements are binary protocol
 * data with control bytes, never such a text.
 */
export function isLnurlServerMessage(bytes: Uint8Array): boolean {
  let start = 0;
  while (bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf) start += 3;
  if (LNURL_PREFIX_BYTES.every((byte, index) => bytes[start + index] === byte)) return true;
  const text = utf8Text(bytes);
  return text !== undefined && text.includes('-') && !NOT_IN_LNURL_LEGACY_FORM.test(text);
}

/** True when `bytes` contain the title of wallet-api's Spark identity proof anywhere. */
export function isSparkIdentityProofText(bytes: Uint8Array): boolean {
  return new TextDecoder('utf-8').decode(bytes).includes(SPARK_IDENTITY_PROOF_TITLE);
}
