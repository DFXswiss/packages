/**
 * Proof with the REAL Breez SDK Spark 0.27.2 (its Node build, the same Rust signer code as the web build the app
 * loads): the device signer only computes and opens no connection. Every way out of the process (fetch, WebSocket,
 * XMLHttpRequest, EventSource and sockets, which TLS and HTTPS use too) is replaced by a failing spy BEFORE the SDK is
 * loaded; the signers are created for a known-answer mnemonic and sign fixed inputs; no spy may have been called.
 */
import * as net from 'net';
import { encodeSparkJson } from '../../spark/device/spark-codec';
import { SparkDeviceSigner } from '../../spark/device/spark-device-signer';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { SparkSdkLoader } from '../../spark/loader';
import { bytesToHex } from '../../util/bytes';
import { KAT, katKeys } from './fake-signers';

const GLOBALS = ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'] as const;
const calls: string[] = [];
const saved: Record<string, unknown> = {};
let socketConnect: jest.SpyInstance;

/** 32 bytes of 0x07: the fixed challenge and message. */
const INPUT = new Uint8Array(32).fill(7);
/**
 * Known answer of the KAT vector `prf-00-1f` for {@link INPUT}: the compact ECDSA signature of its account-1 identity
 * key, produced by the SDK 0.27.2 (`signAuthenticationChallenge` and `signMessage` give the same signature).
 */
const KNOWN_SIGNATURE =
  'e8bebd75678f75308dbd43c9070f1b4bc336094616217488a29e154518a51b8347dde699f4cf7ec19ae997b1b4fc678a1b8ef01860f65a1ce0ee6dbe84a0c2e3';

type NodeSdk = {
  defaultConfig(network: string): { sparkConfig: { sspConfig: { identityPublicKey: string } } };
  defaultExternalSigners: unknown;
};

let sdk: NodeSdk;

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
    expect(calls).toEqual([]);
    expect(socketConnect).not.toHaveBeenCalled();
  });
});
