import fixture from '../fixtures/derivation-v1.json';
import type { WalletApi } from '@dfx.swiss/core';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { KeyRing, withPrivateKey } from '../../derivation/keyring';
import { hexToBytes } from '../../util/bytes';
import { BREEZ_SIGNER_METHODS, SPARK_SIGNER_METHODS } from '../../spark/device/spark-device-signer';
import type { BreezSdkModule, SdkExternalSigners } from '../../spark/sdk-types';

/** First known-answer vector: mnemonic and its Breez account-1 identity (generated with Breez SDK Spark 0.27.2). */
export const KAT = fixture.vectors[0];
export const KAT_MNEMONIC = KAT.mnemonic;
export const KAT_IDENTITY = KAT.spark.identityPublicKey;
/** A valid identity of another vector, i.e. a wallet that is not ours. */
export const OTHER_IDENTITY = fixture.vectors[1].spark.identityPublicKey;

export function katKeys(): KeyRing {
  return KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' });
}

export function bytesOf(hex: string): { bytes: number[] } {
  return { bytes: Array.from(hexToBytes(hex)) };
}

/** The wallet account the fake wallet-api issues identity challenges for. */
export const FAKE_ACCOUNT_ID = '0193002d-0000-7000-8000-00000000aaaa';
/** The challenge the fake wallet-api issues: 32 bytes, hex. */
export const FAKE_CHALLENGE = 'c0ffee'.padEnd(64, '0');

let katRing: KeyRing | undefined;

/**
 * A signature of the known-answer wallet's Spark identity key over `message`, as wallet-api verifies it: ECDSA
 * secp256k1 over SHA-256 of the bytes, 64 bytes `r || s` as `{ bytes }`.
 */
export function katSignMessage(message: Uint8Array): { bytes: number[] } {
  katRing ??= katKeys();
  return withPrivateKey(katRing, { family: 'spark' }, (key) => ({
    bytes: Array.from(secp256k1.sign(sha256(message), key).toBytes('compact')),
  }));
}

/**
 * The message wallet-api builds for an identity challenge (its `sparkIdentityProofMessage`), written out here on its
 * own so that the tests do not take it from the code under test.
 */
export function serverProofMessage(purpose: string, accountId: string, identity: string, challenge: string): string {
  return `DFX wallet: prove Spark identity\npurpose: ${purpose}\naccount: ${accountId}\nidentity: ${identity}\nchallenge: ${challenge}`;
}

/** `POST wallet/spark/identity-challenge` of a wallet-api that issues challenges for `accountId`. */
export function identityChallenges(accountId = FAKE_ACCOUNT_ID, challenge = FAKE_CHALLENGE): jest.Mock {
  return jest.fn(async (request: { identityPublicKey: string; purpose: string }) => ({
    purpose: request.purpose,
    identityPublicKey: request.identityPublicKey,
    challenge,
    message: serverProofMessage(request.purpose, accountId, request.identityPublicKey, challenge),
    expiresAt: '2026-12-01T12:02:00.000Z',
  }));
}

export type FakeHandle = Record<string, jest.Mock> & { free: jest.Mock };

/** Signers whose every method is a jest mock; `getIdentityPublicKey` answers `identity`. */
export function fakeSigners(identity: string = KAT_IDENTITY): SdkExternalSigners & {
  sparkSigner: FakeHandle;
  breezSigner: FakeHandle;
  free: jest.Mock;
} {
  const spark: FakeHandle = { free: jest.fn() } as FakeHandle;
  for (const method of SPARK_SIGNER_METHODS) spark[method] = jest.fn(async () => ({ bytes: [1, 2, 3] }));
  spark.getIdentityPublicKey = jest.fn(async () => bytesOf(identity));
  const breez: FakeHandle = { free: jest.fn() } as FakeHandle;
  for (const method of BREEZ_SIGNER_METHODS) breez[method] = jest.fn(async () => ({ bytes: [4] }));
  return { sparkSigner: spark, breezSigner: breez, free: jest.fn() };
}

export function fakeModule(signers = fakeSigners()): BreezSdkModule & { defaultExternalSigners: jest.Mock } {
  return { defaultExternalSigners: jest.fn(() => signers) };
}

export function fakeLoader(module: BreezSdkModule = fakeModule()): { load: jest.Mock } {
  return { load: jest.fn(async () => module) };
}

/** Every Spark route of WalletApi as a jest mock with harmless defaults. */
export type FakeWalletApi = { [K in keyof WalletApi as K extends `spark${string}` ? K : never]: jest.Mock };

export function fakeWalletApi(): FakeWalletApi & WalletApi {
  const api: FakeWalletApi = {
    sparkStartSession: jest.fn(async () => ({ session: null, wallet: {} })),
    sparkEndSession: jest.fn(async () => undefined),
    sparkState: jest.fn(async () => ({ session: null, wallet: { status: 'idle' } })),
    sparkSignRequests: jest.fn(async () => ({ requests: [] })),
    sparkAnswerSignRequest: jest.fn(async () => undefined),
    sparkRefuseSignRequest: jest.fn(async () => undefined),
    sparkPayments: jest.fn(async () => ({ payments: [] })),
    sparkCreateReceive: jest.fn(),
    sparkReceive: jest.fn(),
    sparkCreateSend: jest.fn(),
    sparkSend: jest.fn(),
    sparkSignSend: jest.fn(),
    sparkRefuseSend: jest.fn(async () => ({ status: 'refused' })),
    sparkLightningAddress: jest.fn(async () => ({ status: 'pending' })),
  };
  return api as unknown as FakeWalletApi & WalletApi;
}

/** An `ApiException`-like error with a wallet-api error code. */
export function apiError(code: string, statusCode = 409): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(code), { code, statusCode });
}
