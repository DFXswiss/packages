// EXPERIMENTAL Waystone live harness: a software passkey for the contract test (contract.mjs). It answers wallet-api's
// registration ceremony like a platform authenticator with user verification and attestation `none` (the type
// wallet-api asks for): a fresh P-256 key per credential, the authenticator data of WebAuthn Level 2 and a CBOR
// attestation object. It holds no secret beyond the run and is used only against the harness's own wallet-api on
// 127.0.0.1, so that the contract test needs no browser.
import { createHash, generateKeyPairSync, randomBytes as cryptoRandomBytes } from 'node:crypto';

export const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

/** The CBOR encoding (RFC 8949) of unsigned and negative integers, byte and text strings, arrays and maps. */
export function encodeCbor(value) {
  const head = (major, length) => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
    if (length < 0x10000) return Buffer.from([(major << 5) | 25, length >> 8, length & 0xff]);
    if (length <= 0xffffffff) {
      const out = Buffer.alloc(5);
      out[0] = (major << 5) | 26;
      out.writeUInt32BE(length, 1);
      return out;
    }
    throw new Error('cbor: length or integer too large');
  };
  if (Number.isInteger(value)) return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, text.length), text]);
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encodeCbor)]);
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value ?? {});
  if (value === null || typeof value !== 'object') throw new Error(`cbor: cannot encode ${typeof value}`);
  return Buffer.concat([
    head(5, entries.length),
    ...entries.flatMap(([key, item]) => [encodeCbor(key), encodeCbor(item)]),
  ]);
}

/** The COSE_Key (RFC 9053) of a P-256 public key in JWK form: kty EC2, alg ES256, crv P-256, x, y. */
export function coseEc2Key(jwk) {
  return new Map([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ]);
}

/** Flags of the authenticator data: user present, user verified, attested credential data. */
export const FLAGS = Object.freeze({ UP: 0x01, UV: 0x04, AT: 0x40 });

/** Authenticator data with attested credential data (AAGUID all zero, sign count 0). */
export function authenticatorData({ rpId, credentialId, coseKey, flags = FLAGS.UP | FLAGS.UV | FLAGS.AT }) {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(credentialId.length);
  return Buffer.concat([
    createHash('sha256').update(rpId, 'utf8').digest(),
    Buffer.from([flags]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    length,
    Buffer.from(credentialId),
    encodeCbor(coseKey),
  ]);
}

/**
 * The `RegistrationResponseJSON` for the creation options wallet-api answered (`registerBegin`): its challenge and
 * relying party, the page `origin` (wallet-api's PASSKEY_ORIGIN). No client extension results (wallet-api refuses PRF
 * results), attachment `platform`.
 */
export function registrationResponse({ options, origin, randomBytes = cryptoRandomBytes }) {
  const rpId = options.rp?.id ?? options.rpId;
  if (typeof rpId !== 'string' || typeof options.challenge !== 'string') {
    throw new Error('soft passkey: the creation options carry no relying party or challenge');
  }
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const credentialId = randomBytes(32);
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }),
    'utf8',
  );
  const authData = authenticatorData({ rpId, credentialId, coseKey: coseEc2Key(publicKey.export({ format: 'jwk' })) });
  const attestationObject = encodeCbor(
    new Map([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]),
  );
  return {
    id: b64url(credentialId),
    rawId: b64url(credentialId),
    type: 'public-key',
    response: {
      clientDataJSON: b64url(clientDataJSON),
      attestationObject: b64url(attestationObject),
      transports: ['internal'],
    },
    clientExtensionResults: {},
    authenticatorAttachment: 'platform',
  };
}
