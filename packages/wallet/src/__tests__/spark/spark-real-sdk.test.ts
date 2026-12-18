/**
 * Proof with the REAL Breez SDK Spark 0.28.3 (its Node build, the same Rust signer code as the web build the app
 * loads): the device signer only computes and opens no connection. Every way out of the process (fetch, WebSocket,
 * XMLHttpRequest, EventSource and sockets, which TLS and HTTPS use too) is replaced by a failing spy BEFORE the SDK is
 * loaded; the signers are created for a known-answer mnemonic and sign fixed inputs; no spy may have been called.
 *
 * The wallet's SDK types are structural copies and the build cannot see a change of the SDK's API, so the tests here
 * also compare the method lists of the device signer with the signers of the installed SDK.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import * as net from 'net';
import { SPARK_NETWORK_NAMES, SPARK_NETWORKS } from '../../config/spark-network';
import { encodeSparkAddress } from '../../derivation/spark-keys';
import { encodeSparkJson } from '../../spark/device/spark-codec';
import { BREEZ_SIGNER_METHODS, SPARK_SIGNER_METHODS, SparkDeviceSigner } from '../../spark/device/spark-device-signer';
import { decideSignRequest } from '../../spark/device/spark-sign-policy';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { SparkSdkLoader } from '../../spark/loader';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../../util/bytes';
import {
  proveSparkIdentity,
  signSparkIdentityProof,
  sparkIdentitySignatureHex,
} from '../../spark/device/spark-identity-proof';
import {
  FAKE_ACCOUNT_ID,
  FAKE_CHALLENGE,
  identityChallenges,
  KAT,
  katKeys,
  katSignMessage,
  KAT_MNEMONIC,
  operatorLoginChallenge,
  serverProofMessage,
  sspLoginChallenge,
} from './fake-signers';
import { SparkSighashRule } from '../../spark/device/spark-sighash-rule';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { checkSparkClaimRequest } from '../../spark/device/spark-operators';

/**
 * Known answer: the signature of the KAT vector `prf-00-1f` for the identity proof message of purpose `session`,
 * account {@link FAKE_ACCOUNT_ID} and challenge {@link FAKE_CHALLENGE}, as SDK 0.28.3 `signMessage` answers it.
 */
const KNOWN_PROOF_SIGNATURE =
  'd4e43faa09802b5ea8c18515d0a320b8aca35d7672f02ad37f275c5b7812bd7e779d48154e580409fd42c70bd55c4b1be25d8724d008e2005c4841b21fd18b25';

const GLOBALS = ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'] as const;
const calls: string[] = [];
const saved: Record<string, unknown> = {};
let socketConnect: jest.SpyInstance;

/** 32 bytes of 0x07: the fixed challenge and message. */
const INPUT = new Uint8Array(32).fill(7);
/**
 * Known answer of the KAT vector `prf-00-1f` for {@link INPUT}: the compact ECDSA signature of its account-1 identity
 * key, produced by the SDK 0.28.3 (`signAuthenticationChallenge` and `signMessage` give the same signature; SDK 0.27.2
 * gave the same value).
 */
const KNOWN_SIGNATURE =
  'e8bebd75678f75308dbd43c9070f1b4bc336094616217488a29e154518a51b8347dde699f4cf7ec19ae997b1b4fc678a1b8ef01860f65a1ce0ee6dbe84a0c2e3';

/**
 * The synchronous questions of the SDK's `ExternalSparkSigner` that are no sign requests: the proxy signer of
 * wallet-api's sync service answers them itself (`supportsAdaptorV2` is new in SDK 0.28.3).
 */
const LOCAL_SPARK_METHODS = ['isRemote', 'supportsAdaptorV2'];
/** Members every handle of the SDK's bindings has; they are no signer methods. */
const BINDING_MEMBERS = ['constructor', 'free', '__destroy_into_raw'];

type SignerHandle = Record<string, (...args: unknown[]) => unknown>;
type NodeSdk = {
  defaultConfig(network: string): { sparkConfig: { sspConfig: { identityPublicKey: string } } };
  defaultExternalSigners(
    mnemonic: string,
    passphrase: null,
    network: string,
    accountNumber: number,
  ): { sparkSigner: SignerHandle; breezSigner: SignerHandle; free(): void };
};

let sdk: NodeSdk;

function methodsOf(handle: object): string[] {
  return Object.getOwnPropertyNames(Object.getPrototypeOf(handle))
    .filter((name) => !BINDING_MEMBERS.includes(name))
    .sort();
}

function noConnection(): void {
  expect(calls).toEqual([]);
  expect(socketConnect).not.toHaveBeenCalled();
}

beforeAll(async () => {
  for (const name of GLOBALS) {
    saved[name] = (globalThis as Record<string, unknown>)[name];
    (globalThis as Record<string, unknown>)[name] = () => {
      calls.push(name);
      throw new Error(`${name} must not be used by the device signer`);
    };
  }
  socketConnect = jest.spyOn(net.Socket.prototype, 'connect').mockImplementation(() => {
    calls.push('net.Socket.connect');
    throw new Error('sockets must not be used by the device signer');
  });
  jest.spyOn(console, 'log').mockImplementation(() => undefined); // the SDK announces its storage on load
  sdk = (await import('@breeztech/breez-sdk-spark/nodejs')) as unknown as NodeSdk;
});

afterAll(() => {
  for (const name of GLOBALS) (globalThis as Record<string, unknown>)[name] = saved[name];
  jest.restoreAllMocks();
});

describe('device signer with the real Breez SDK Spark', () => {
  it('pins the SSP identity of the SDK mainnet configuration', () => {
    expect(sdk.defaultConfig('mainnet').sparkConfig.sspConfig.identityPublicKey).toBe(SPARK_SSP_IDENTITY_PUBLIC_KEY);
  });

  it.each(SPARK_NETWORK_NAMES)('pins the SSP identity of the SDK %s configuration in SPARK_NETWORKS', (network) => {
    const { sdkNetwork, sspIdentityPublicKey } = SPARK_NETWORKS[network];
    expect(sdkNetwork).toBe(network);
    expect(sdk.defaultConfig(sdkNetwork).sparkConfig.sspConfig.identityPublicKey).toBe(sspIdentityPublicKey);
    noConnection();
  });

  it('derives the same account-1 identity on regtest, signs the same and opens no connection', async () => {
    const loader = new SparkSdkLoader(async () => sdk);
    const options = { enabled: true, keys: katKeys(), loader, network: 'regtest' as const, env: 'stg' as const };
    const signer = await SparkDeviceSigner.open(options);
    expect(signer.network).toBe('regtest');
    expect(signer.identityPublicKey).toBe(KAT.spark.identityPublicKey);
    // The known-answer regtest address of the fixture is the address of the identity the SDK derives on regtest.
    const identity = (await signer.call('spark', 'getIdentityPublicKey', [])) as { bytes: number[] };
    expect(encodeSparkAddress(Uint8Array.from(identity.bytes), 'regtest')).toBe(KAT.spark.regtest.address);

    const auth = await signer.call('spark', 'signAuthenticationChallenge', [INPUT]);
    expect(bytesToHex(Uint8Array.from((auth as { bytes: number[] }).bytes))).toBe(KNOWN_SIGNATURE);

    signer.close();
    noConnection();
  });

  it('opens no regtest signer in a production build: the SDK is not asked for it', async () => {
    const load = jest.fn(async () => sdk);
    const options = { enabled: true, keys: katKeys(), loader: new SparkSdkLoader(load), network: 'regtest' as const };
    await expect(SparkDeviceSigner.open({ ...options, env: 'prd' })).rejects.toMatchObject({
      code: 'network-not-allowed',
    });
    expect(load).not.toHaveBeenCalled();
    noConnection();
  });

  it('derives the account-1 identity, signs fixed inputs and opens no connection', async () => {
    const loader = new SparkSdkLoader(async () => sdk);
    const signer = await SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader });
    expect(signer.identityPublicKey).toBe(KAT.spark.identityPublicKey);

    const identity = (await signer.call('spark', 'getIdentityPublicKey', [])) as { bytes: number[] };
    expect(bytesToHex(Uint8Array.from(identity.bytes))).toBe(KAT.spark.identityPublicKey);

    const auth = await signer.call('spark', 'signAuthenticationChallenge', [INPUT]);
    const message = await signer.call('spark', 'signMessage', [INPUT]);
    expect(bytesToHex(Uint8Array.from((auth as { bytes: number[] }).bytes))).toBe(KNOWN_SIGNATURE);
    expect(bytesToHex(Uint8Array.from((message as { bytes: number[] }).bytes))).toBe(KNOWN_SIGNATURE);
    // The answer travels as plain JSON: the SDK's byte wrappers are number[] fields.
    expect(encodeSparkJson(auth)).toEqual(auth);

    signer.close();
    noConnection();
  });

  it('signs an identity proof as wallet-api verifies it: 64 bytes r || s over SHA-256, by the identity key', async () => {
    const loader = new SparkSdkLoader(async () => sdk);
    const signer = await SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader });
    const message = serverProofMessage('session', FAKE_ACCOUNT_ID, KAT.spark.identityPublicKey, FAKE_CHALLENGE);
    const bytes = utf8ToBytes(message);

    // What the real SDK 0.28.3 answers: `{ bytes: number[] }` of exactly 64 bytes, no DER, no recovery byte.
    const answer = (await signer.call('spark', 'signMessage', [bytes])) as { bytes: number[] };
    expect(Object.keys(answer)).toEqual(['bytes']);
    expect(Array.isArray(answer.bytes)).toBe(true);
    expect(answer.bytes).toHaveLength(64);

    // Known answer, verified by an implementation independent of the SDK (@noble/curves): the signature is valid
    // for SHA-256 of the UTF-8 text under the identity key, has a low s, and is the RFC 6979 signature of that key.
    const hex = sparkIdentitySignatureHex(answer, bytes, KAT.spark.identityPublicKey);
    expect(hex).toBe(KNOWN_PROOF_SIGNATURE);
    const identity = hexToBytes(KAT.spark.identityPublicKey);
    expect(secp256k1.verify(hexToBytes(hex), sha256(bytes), identity, { lowS: true })).toBe(true);
    expect(secp256k1.verify(hexToBytes(hex), sha256(utf8ToBytes(`${message}\n`)), identity)).toBe(false);
    expect(katSignMessage(bytes)).toEqual(answer);
    // What login and the session sign with, the key ring alone, are the very bytes of the real SDK signer.
    expect(Array.from(signSparkIdentityProof(katKeys(), bytes))).toEqual(answer.bytes);
    const viaKeyRing = await proveSparkIdentity({
      api: { sparkIdentityChallenge: identityChallenges() },
      accountId: FAKE_ACCOUNT_ID,
      identityPublicKey: KAT.spark.identityPublicKey,
      purpose: 'session',
      sign: (text) => signSparkIdentityProof(katKeys(), text),
    });
    expect(viaKeyRing).toEqual({ challenge: FAKE_CHALLENGE, signature: KNOWN_PROOF_SIGNATURE });

    // The whole foreground flow with the real signer gives the same proof.
    const proof = await proveSparkIdentity({
      api: { sparkIdentityChallenge: identityChallenges() },
      accountId: FAKE_ACCOUNT_ID,
      identityPublicKey: signer.identityPublicKey,
      purpose: 'session',
      sign: (text) => signer.call('spark', 'signMessage', [text]),
    });
    expect(proof).toEqual({ challenge: FAKE_CHALLENGE, signature: KNOWN_PROOF_SIGNATURE });

    signer.close();
    noConnection();
  });

  it.each([
    ['an operator', operatorLoginChallenge],
    ['the SSP', sspLoginChallenge],
  ] as const)(
    'signs a login challenge of %s that the policy accepts, and the signature verifies under the identity key',
    async (_issuer, build) => {
      const loader = new SparkSdkLoader(async () => sdk);
      const signer = await SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader });
      const now = Date.parse('2026-12-01T12:00:00.000Z');
      const challenge = Uint8Array.from(build({ timestamp: now / 1000, publicKey: signer.identityPublicKey }));
      const decide = (bytes: Uint8Array) =>
        decideSignRequest(
          { job: 'session', jobRef: null, signer: 'spark', method: 'signAuthenticationChallenge', args: [bytes] },
          { ...context, identityPublicKey: signer.identityPublicKey, now },
        );
      expect(decide(challenge)).toEqual({ allow: true });

      const answer = (await signer.call('spark', 'signAuthenticationChallenge', [challenge])) as { bytes: number[] };
      expect(answer.bytes).toHaveLength(64);
      // Verified by an implementation independent of the SDK: ECDSA over SHA-256 of exactly the challenge bytes.
      const identity = hexToBytes(KAT.spark.identityPublicKey);
      const signature = Uint8Array.from(answer.bytes);
      expect(secp256k1.verify(signature, sha256(challenge), identity, { lowS: true })).toBe(true);
      const other = Uint8Array.from(challenge);
      other[other.length - 1] ^= 1;
      expect(secp256k1.verify(signature, sha256(other), identity)).toBe(false);
      // The scheme is the one of `signMessage`, which is why the bytes must be a login challenge and nothing else:
      // the policy refuses the fixed input the known-answer tests above sign with the bare signer.
      expect(katSignMessage(challenge)).toEqual(answer);
      expect(decide(INPUT)).toEqual({ allow: false, code: 'policy', reason: 'login-challenge' });

      signer.close();
      noConnection();
    },
  );

  it('lists exactly the signer methods of the installed SDK', () => {
    const signers = sdk.defaultExternalSigners(KAT_MNEMONIC, null, 'mainnet', 1);
    try {
      expect(methodsOf(signers.sparkSigner)).toEqual([...SPARK_SIGNER_METHODS, ...LOCAL_SPARK_METHODS].sort());
      expect(methodsOf(signers.breezSigner)).toEqual([...BREEZ_SIGNER_METHODS].sort());
      // The SDK's own signer computes locally and knows version 2 adaptor signing.
      expect(signers.sparkSigner.isRemote()).toBe(false);
      expect(signers.sparkSigner.supportsAdaptorV2()).toBe(true);
    } finally {
      signers.free();
    }
    noConnection();
  });

  it('does not run the synchronous questions of the SDK signer as sign requests', async () => {
    const loader = new SparkSdkLoader(async () => sdk);
    const signer = await SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader });
    for (const method of LOCAL_SPARK_METHODS) {
      await expect(signer.call('spark', method, [])).rejects.toMatchObject({ code: 'spark-unknown-method' });
      expect(decideSignRequest({ job: 'session', jobRef: null, signer: 'spark', method, args: [] }, context)).toEqual({
        allow: false,
        code: 'unknown-method',
        reason: 'unknown-method',
      });
    }
    signer.close();
    noConnection();
  });

  it.each([
    ['without an adaptor', {}],
    ['with a version 1 adaptor', { adaptor: true, adaptorV2: false }],
    ['with a version 2 adaptor', { adaptor: true, adaptorV2: true }],
  ])('signs a FROST job in the form of SDK 0.28.3 %s and opens no connection', async (_label, options) => {
    const loader = new SparkSdkLoader(async () => sdk);
    const signer = await SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader });
    const identity = Array.from(hexToBytes(KAT.spark.identityPublicKey));
    const job = {
      derivation: { type: 'signingLeaf', leafId: { id: 'leaf' } },
      sighash: Array.from(INPUT),
      verifyingKey: identity,
      operatorCommitments: [],
      // Any valid public key serves as the adaptor point of this check.
      ...('adaptor' in options ? { adaptorPublicKey: identity } : {}),
      adaptorV2: 'adaptorV2' in options ? options.adaptorV2 : false,
    };
    // The same arguments pass the device's policy (`adaptorV2` is the field SDK 0.28.3 requires in every job), except
    // a version 2 adaptor signature: the real signer can make one, the policy refuses it (no flow of this stage does).
    // The hash is one the device computed itself for this leaf in this job (here: handed to the rule by the test),
    // for a refund that may be signed with an adaptor: only then the policy lets the job through.
    const sighashes = new SparkSighashRule();
    const expected = { leafId: 'leaf', sighash: bytesToHex(INPUT), verifyingKey: KAT.spark.identityPublicKey };
    sighashes.expect('claim', null, [{ ...expected, adaptor: true }]);
    const frost = { job: 'claim', jobRef: null, signer: 'spark', method: 'signFrost', args: [[job]] };
    expect(decideSignRequest(frost, { ...context, sighashes })).toEqual(
      job.adaptorV2 ? { allow: false, code: 'policy', reason: 'adaptor-v2' } : { allow: true },
    );
    if (!job.adaptorV2) {
      expect(decideSignRequest(frost, context)).toEqual({ allow: false, code: 'policy', reason: 'unexpected-sighash' });
    }

    const shares = (await signer.call('spark', 'signFrost', [[job]])) as Record<string, unknown>[];
    expect(shares).toHaveLength(1);
    expect(Object.keys(shares[0]).sort()).toEqual(['commitment', 'signatureShare']);
    expect(encodeSparkJson(shares)).toEqual(shares);

    signer.close();
    noConnection();
  });
});

const context = { receives: new Map(), sends: new Set<string>() };

/**
 * Why the device pins the operators (security review of the claim signature rule, finding 1). Shown with the real
 * signer of the installed SDK: it encrypts the key shares of a claim to whatever public keys its request names and
 * splits them with whatever threshold its request names, and it does not check the sender's signature either. In the
 * SDK those values come from its own configuration; on the device they arrive from the server, so the device compares
 * them with its pins before the signer sees them (`checkSparkClaimRequest`).
 */
describe('operators: the real SDK signer and the pins of the device', () => {
  type OperatorConfig = {
    sparkConfig: {
      threshold: number;
      signingOperators: { id: number; identifier: string; identityPublicKey: string }[];
    };
  };
  type Prepared = { operatorPackages: { operatorIdentifier: { bytes: number[] }; encryptedPackage: number[] }[] };

  /** ECIES as the SDK's signer uses it: ephemeral key (65 bytes), nonce (16), tag (16), AES-256-GCM ciphertext. */
  function eciesKey(ephemeral: Uint8Array, shared: Uint8Array): Buffer {
    return Buffer.from(hkdfSync('sha256', Buffer.concat([ephemeral, shared]), Buffer.alloc(0), Buffer.alloc(0), 32));
  }

  function eciesEncrypt(publicKey: Uint8Array, plaintext: Uint8Array): number[] {
    const secret = randomBytes(32);
    const ephemeral = secp256k1.getPublicKey(secret, false);
    const nonce = randomBytes(16);
    const cipher = createCipheriv(
      'aes-256-gcm',
      eciesKey(ephemeral, secp256k1.getSharedSecret(secret, publicKey, false)),
      nonce,
    );
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return [...Buffer.concat([ephemeral, nonce, cipher.getAuthTag(), ciphertext])];
  }

  /** The plaintext of `blob` for the holder of `secret`; throws when it was not encrypted to that key. */
  function eciesDecrypt(secret: Uint8Array, blob: number[]): Buffer {
    const bytes = Buffer.from(blob);
    const ephemeral = bytes.subarray(0, 65);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      eciesKey(ephemeral, secp256k1.getSharedSecret(secret, ephemeral, false)),
      bytes.subarray(65, 81),
    );
    decipher.setAuthTag(bytes.subarray(81, 97));
    return Buffer.concat([decipher.update(bytes.subarray(97)), decipher.final()]);
  }

  const TRANSFER_ID = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';
  const LEAF_ID = '019a0000-0000-7000-8000-000000000001';

  /** Operators whose secret keys this test holds: nobody's real operators. */
  function madeUpOperators(count: number) {
    return Array.from({ length: count }, (_, index) => {
      const secret = randomBytes(32);
      return {
        secret,
        recipient: {
          id: index,
          identifier: { bytes: [...new Array<number>(31).fill(0), index + 1] },
          publicKey: [...secp256k1.getPublicKey(secret, true)],
        },
      };
    });
  }

  /** A claim request for one leaf whose key is encrypted to this wallet, as a sender does it. */
  async function claimFor(signer: SignerHandle, recipients: unknown[], threshold: number) {
    const identity = (await signer.getIdentityPublicKey()) as { bytes: number[] };
    return {
      transferId: TRANSFER_ID,
      senderIdentityPublicKey: [...secp256k1.getPublicKey(randomBytes(32), true)],
      leaves: [
        {
          nodeId: { id: LEAF_ID },
          // Random bytes: the signer does not check the sender's signature.
          senderSignature: [...randomBytes(64)],
          leafKeyCiphertext: eciesEncrypt(Uint8Array.from(identity.bytes), randomBytes(32)),
        },
      ],
      operatorRecipients: recipients,
      threshold,
    };
  }

  it.each(SPARK_NETWORK_NAMES)('pins exactly the operators and the threshold of defaultConfig on %s', (network) => {
    const { sparkConfig } = sdk.defaultConfig(SPARK_NETWORKS[network].sdkNetwork) as unknown as OperatorConfig;
    expect(SPARK_NETWORKS[network].operators).toEqual({
      threshold: sparkConfig.threshold,
      operators: sparkConfig.signingOperators.map(({ id, identifier, identityPublicKey }) => ({
        id,
        identifier,
        identityPublicKey,
      })),
    });
    expect(sparkConfig.signingOperators).toHaveLength(3);
    noConnection();
  });

  it('the signer encrypts the key shares of a claim to the keys its request names: a made-up key decrypts them', async () => {
    const signers = sdk.defaultExternalSigners(KAT_MNEMONIC, null, 'mainnet', 1);
    const operators = madeUpOperators(3);
    const request = await claimFor(
      signers.sparkSigner,
      operators.map((operator) => operator.recipient),
      2,
    );

    const prepared = (await signers.sparkSigner.prepareClaim(request)) as Prepared;

    expect(prepared.operatorPackages).toHaveLength(3);
    for (const [index, operator] of operators.entries()) {
      // The holder of the made-up key reads the package: the leaf it is for, and a share of its key tweak.
      const plaintext = eciesDecrypt(operator.secret, prepared.operatorPackages[index].encryptedPackage);
      expect(plaintext.length).toBeGreaterThan(64);
      expect(plaintext.includes(Buffer.from(LEAF_ID))).toBe(true);
      // Nobody else does.
      const other = operators[(index + 1) % 3];
      expect(() => eciesDecrypt(other.secret, prepared.operatorPackages[index].encryptedPackage)).toThrow();
    }
    // The device refuses this very request before its signer sees it.
    expect(checkSparkClaimRequest(request, SPARK_NETWORKS.mainnet.operators)).toBe('operators');
    expect(
      decideSignRequest(
        { job: 'claim', jobRef: null, signer: 'spark', method: 'prepareClaim', args: [request] },
        { receives: new Map(), sends: new Set() },
      ),
    ).toEqual({ allow: false, code: 'policy', reason: 'operators' });
    signers.free();
    noConnection();
  });

  it.each([
    ['a threshold of 1 with three recipients', 3, 1],
    ['a single recipient', 1, 1],
    ['five recipients', 5, 2],
  ])('the signer pins nothing itself: it answers %s', async (_label, count, threshold) => {
    const signers = sdk.defaultExternalSigners(KAT_MNEMONIC, null, 'mainnet', 1);
    const operators = madeUpOperators(count);
    const request = await claimFor(
      signers.sparkSigner,
      operators.map((operator) => operator.recipient),
      threshold,
    );

    const prepared = (await signers.sparkSigner.prepareClaim(request)) as Prepared;

    expect(prepared.operatorPackages).toHaveLength(count);
    expect(checkSparkClaimRequest(request, SPARK_NETWORKS.mainnet.operators)).not.toBeUndefined();
    signers.free();
    noConnection();
  });

  it('answers a claim for the pinned operators, which the device lets through, and no made-up key reads it', async () => {
    const signers = sdk.defaultExternalSigners(KAT_MNEMONIC, null, 'mainnet', 1);
    const pinned = SPARK_NETWORKS.mainnet.operators;
    const recipients = pinned.operators.map((operator) => ({
      id: operator.id,
      identifier: { bytes: [...Buffer.from(operator.identifier, 'hex')] },
      publicKey: [...Buffer.from(operator.identityPublicKey, 'hex')],
    }));
    const request = await claimFor(signers.sparkSigner, recipients, pinned.threshold);
    expect(checkSparkClaimRequest(request, pinned)).toBeUndefined();

    const prepared = (await signers.sparkSigner.prepareClaim(request)) as Prepared;

    expect(prepared.operatorPackages).toHaveLength(3);
    const stranger = randomBytes(32);
    for (const item of prepared.operatorPackages) expect(() => eciesDecrypt(stranger, item.encryptedPackage)).toThrow();
    signers.free();
    noConnection();
  });
});
