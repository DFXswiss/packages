// node:test of lib/soft-passkey.mjs: CBOR (RFC 8949 appendix A vectors), the COSE key, the authenticator data and the
// registration response. Its acceptance by wallet-api is shown by the contract test against the real server.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  authenticatorData,
  b64url,
  coseEc2Key,
  encodeCbor,
  FLAGS,
  registrationResponse,
} from '../lib/soft-passkey.mjs';

const hex = (value) => encodeCbor(value).toString('hex');

test('encodeCbor matches the vectors of RFC 8949 appendix A', () => {
  assert.equal(hex(0), '00');
  assert.equal(hex(23), '17');
  assert.equal(hex(24), '1818');
  assert.equal(hex(255), '18ff');
  assert.equal(hex(256), '190100');
  assert.equal(hex(65536), '1a00010000');
  assert.equal(hex(4294967295), '1affffffff');
  assert.equal(hex(-1), '20');
  assert.equal(hex(-24), '37');
  assert.equal(hex(-25), '3818');
  assert.equal(hex(-500), '3901f3');
  assert.equal(hex(Uint8Array.of(1, 2, 3, 4)), '4401020304');
  assert.equal(hex(''), '60');
  assert.equal(hex('a'), '6161');
  assert.equal(hex('ü'), '62c3bc');
  assert.equal(hex('x'.repeat(30)), `781e${'78'.repeat(30)}`);
  assert.equal(hex([1, [2, 3]]), '8201820203');
  assert.equal(hex({ a: 1, b: [2, 3] }), 'a26161016162820203');
  assert.equal(
    hex(
      new Map([
        [1, 2],
        [-1, 'x'],
      ]),
    ),
    'a20102206178',
  );
});

test('encodeCbor refuses what it cannot encode', () => {
  assert.throws(() => encodeCbor(2 ** 32), /too large/);
  assert.throws(() => encodeCbor(null), /cannot encode object/);
  assert.throws(() => encodeCbor(true), /cannot encode boolean/);
  assert.throws(() => encodeCbor(1.5), /cannot encode number/);
});

const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });

test('coseEc2Key is an EC2 ES256 P-256 key with x and y', () => {
  const key = coseEc2Key(jwk);
  assert.deepEqual([...key.keys()], [1, 3, -1, -2, -3]);
  assert.equal(key.get(1), 2);
  assert.equal(key.get(3), -7);
  assert.equal(key.get(-1), 1);
  assert.equal(b64url(key.get(-2)), jwk.x);
  assert.equal(b64url(key.get(-3)), jwk.y);
});

test('authenticatorData lays out rpIdHash, flags, count, AAGUID, the credential id and the key', () => {
  const credentialId = Buffer.alloc(32, 7);
  const coseKey = coseEc2Key(jwk);
  const data = authenticatorData({ rpId: 'localhost', credentialId, coseKey });
  assert.deepEqual(data.subarray(0, 32), createHash('sha256').update('localhost').digest());
  assert.equal(data[32], FLAGS.UP | FLAGS.UV | FLAGS.AT);
  assert.deepEqual(data.subarray(33, 37), Buffer.alloc(4));
  assert.deepEqual(data.subarray(37, 53), Buffer.alloc(16));
  assert.equal(data.readUInt16BE(53), 32);
  assert.deepEqual(data.subarray(55, 87), credentialId);
  assert.deepEqual(data.subarray(87), encodeCbor(coseKey));
  assert.equal(authenticatorData({ rpId: 'x', credentialId, coseKey, flags: FLAGS.UP })[32], 1);
});

test('registrationResponse answers the creation options like a platform authenticator without PRF', () => {
  const options = { rp: { id: 'localhost', name: 'DFX' }, challenge: 'Y2hhbGxlbmdl', challengeId: 'c' };
  const response = registrationResponse({
    options,
    origin: 'http://localhost:3001',
    randomBytes: (n) => Buffer.alloc(n, 9),
  });
  assert.equal(response.id, b64url(Buffer.alloc(32, 9)));
  assert.equal(response.rawId, response.id);
  assert.equal(response.type, 'public-key');
  assert.equal(response.authenticatorAttachment, 'platform');
  assert.deepEqual(response.clientExtensionResults, {});
  assert.deepEqual(JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url')), {
    type: 'webauthn.create',
    challenge: 'Y2hhbGxlbmdl',
    origin: 'http://localhost:3001',
    crossOrigin: false,
  });
  const attestation = Buffer.from(response.response.attestationObject, 'base64url');
  // map(3) "fmt" "none" "attStmt" map(0) "authData" bytes(...)
  assert.equal(attestation.subarray(0, 19).toString('hex'), `a363666d74646e6f6e656761747453746d74a0`);
  const authData = attestation.subarray(19 + 9 + 2);
  assert.deepEqual(authData.subarray(0, 32), createHash('sha256').update('localhost').digest());
  assert.deepEqual(authData.subarray(55, 87), Buffer.alloc(32, 9));
});

test('registrationResponse takes rpId when rp is absent, uses the CSPRNG by default, and refuses incomplete options', () => {
  const a = registrationResponse({ options: { rpId: 'localhost', challenge: 'x' }, origin: 'http://localhost:3001' });
  const b = registrationResponse({ options: { rpId: 'localhost', challenge: 'x' }, origin: 'http://localhost:3001' });
  assert.notEqual(a.id, b.id);
  assert.throws(() => registrationResponse({ options: { challenge: 'x' }, origin: 'o' }), /no relying party/);
  assert.throws(
    () => registrationResponse({ options: { rpId: 'localhost' }, origin: 'o' }),
    /no relying party or challenge/,
  );
});
