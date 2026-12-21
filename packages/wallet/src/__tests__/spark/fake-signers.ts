import { fixture } from '../spark-regtest-vectors';
import type { WalletApi } from '@dfx.swiss/core';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { p2tr } from '@scure/btc-signer';
import { KeyRing, withPrivateKey } from '../../derivation/keyring';
import { hexToBytes } from '../../util/bytes';
import { BREEZ_SIGNER_METHODS, SPARK_SIGNER_METHODS } from '../../spark/device/spark-device-signer';
import type { BreezSdkModule, SdkExternalSigners } from '../../spark/sdk-types';
import { SPARK_NETWORKS } from '../../config/spark-network';

/** First known-answer vector: mnemonic and its Breez account-1 identity (generated with Breez SDK Spark 0.28.3). */
export const KAT = fixture.vectors[0];
export const KAT_MNEMONIC = KAT.mnemonic;
export const KAT_IDENTITY = KAT.spark.identityPublicKey;
/** A valid identity of another vector, i.e. a wallet that is not ours. */
export const OTHER_IDENTITY = fixture.vectors[1].spark.identityPublicKey;

/** The ring of {@link KAT_MNEMONIC}, derived once per test file (BIP-39's PBKDF2); never handed out, never wiped. */
let katBase: KeyRing | undefined;

/**
 * A fresh ring of the known-answer mnemonic: a ring of its own with its own copy of the key material, so wiping it
 * leaves every other intact. Made from one ring per test file (`forBitcoinNetwork`), which gives the same seed, keys
 * and networks as `KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' })` without its PBKDF2 each time.
 */
export function katKeys(): KeyRing {
  katBase ??= KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' });
  return katBase.forBitcoinNetwork('mainnet');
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
 * What the SDK's `signMessage` answers for the known-answer wallet: ECDSA secp256k1 over SHA-256 of the bytes with
 * its Spark identity key, 64 bytes `r || s` as `{ bytes }` (`spark-real-sdk.test.ts` shows that the real SDK answers
 * the same bytes).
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

/** `POST spark/identity-challenge` of a wallet-api that issues challenges for `accountId`. */
export function identityChallenges(accountId = FAKE_ACCOUNT_ID, challenge = FAKE_CHALLENGE): jest.Mock {
  return jest.fn(async (request: { identityPublicKey: string; purpose: string }) => ({
    purpose: request.purpose,
    identityPublicKey: request.identityPublicKey,
    challenge,
    message: serverProofMessage(request.purpose, accountId, request.identityPublicKey, challenge),
    expiresAt: '2026-12-01T12:02:00.000Z',
  }));
}

/** A whole number as a protobuf varint in its shortest form. */
export function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = BigInt(value);
  do {
    const group = Number(rest & BigInt(0x7f));
    rest >>= BigInt(7);
    out.push(rest > BigInt(0) ? group | 0x80 : group);
  } while (rest > BigInt(0));
  return Buffer.from(out);
}

export interface LoginChallengeFields {
  /** Unix seconds. */
  timestamp: number;
  /** Hex; default 32 bytes of `0xa5`. */
  nonce?: string;
  /** Hex; default the identity of the known-answer wallet. */
  publicKey?: string;
  /** Hex; default 32 bytes of `0x5a` (SSP form only). */
  hmac?: string;
}

/**
 * The login challenge of a Spark operator, `spark_authn.Challenge`, written out field by field with Node's Buffer
 * (never by the code under test): `08 01`, `10` timestamp, `1a 20` nonce, `22 21` public key.
 */
export function operatorLoginChallenge(fields: LoginChallengeFields): Buffer {
  return Buffer.concat([
    Buffer.from([0x08, 0x01, 0x10]),
    varint(fields.timestamp),
    Buffer.from([0x1a, 0x20]),
    Buffer.from(fields.nonce ?? 'a5'.repeat(32), 'hex'),
    Buffer.from([0x22, 0x21]),
    Buffer.from(fields.publicKey ?? KAT_IDENTITY, 'hex'),
  ]);
}

/**
 * The login challenge of the SSP, `ssp_authn.ProtectedChallenge`, written out field by field: `08 01`, `52` length
 * { `08 01`, `50` timestamp, `a2 01 20` nonce, `f2 01 21` public key }, `a2 01 20` HMAC.
 */
export function sspLoginChallenge(fields: LoginChallengeFields): Buffer {
  const inner = Buffer.concat([
    Buffer.from([0x08, 0x01, 0x50]),
    varint(fields.timestamp),
    Buffer.from([0xa2, 0x01, 0x20]),
    Buffer.from(fields.nonce ?? 'a5'.repeat(32), 'hex'),
    Buffer.from([0xf2, 0x01, 0x21]),
    Buffer.from(fields.publicKey ?? KAT_IDENTITY, 'hex'),
  ]);
  return Buffer.concat([
    Buffer.from([0x08, 0x01, 0x52, inner.length]),
    inner,
    Buffer.from([0xa2, 0x01, 0x20]),
    Buffer.from(fields.hmac ?? '5a'.repeat(32), 'hex'),
  ]);
}

/**
 * A login challenge the known-answer wallet signs now (`Date.now()`, which a test with fake timers fixes): an
 * operator challenge issued to its identity, as the hex of the wire's `$bytes`.
 */
export function katLoginChallengeHex(nowMs: number = Date.now()): string {
  return operatorLoginChallenge({ timestamp: Math.floor(nowMs / 1000) }).toString('hex');
}

/** A public key made up from a text: the key of the secret SHA-256 of it. Compressed, as hex. */
export function madeUpKey(text: string): string {
  return Buffer.from(secp256k1.getPublicKey(sha256(Buffer.from(text)), true)).toString('hex');
}

/** The key the fake signer answers `getPublicKeyForLeaf` with: the wallet's own key of the leaf `id`. */
export function ownLeafKey(id: string): string {
  return madeUpKey(`own key of ${id}`);
}

/** The verifying key of the made-up leaf `id` ({@link leafData}). */
export function verifyingKeyOf(id: string): string {
  return madeUpKey(`verifying key of ${id}`);
}

function le(value: number | bigint, bytes: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer.subarray(0, bytes);
}

/**
 * A made-up leaf as the sync service describes it in a sign context (`WalletSparkSignLeaf` of `@dfx.swiss/core`),
 * written out with Node's Buffer and `p2tr` of `@scure/btc-signer`, never with the builders under test: a node
 * transaction (version 3, one input, sequence 2000) that pays `value` sats to the taproot script of the leaf's
 * verifying key and carries the anchor, a direct transaction that pays 955 sats less without an anchor, and a refund
 * whose sequence stands at `refundSequence`.
 */
export function leafData(id: string, value = 1000, change: Record<string, unknown> = {}): Record<string, unknown> {
  const verifyingKey = verifyingKeyOf(id);
  const script = Buffer.from(p2tr(Buffer.from(verifyingKey, 'hex').subarray(1)).script);
  const input = (sequence: number) =>
    Buffer.concat([Buffer.from(sha256(Buffer.from(`parent of ${id}`))), le(0, 4), Buffer.from([0]), le(sequence, 4)]);
  const output = (sats: number) => Buffer.concat([le(sats, 8), Buffer.from([script.length]), script]);
  const anchor = Buffer.from('00000000000000000451024e73', 'hex');
  const nodeTx = Buffer.concat([
    le(3, 4),
    Buffer.from([1]),
    input(2000),
    Buffer.from([2]),
    output(value),
    anchor,
    le(0, 4),
  ]);
  const directTx = Buffer.concat([
    le(3, 4),
    Buffer.from([1]),
    input(2050),
    Buffer.from([1]),
    output(value > 955 ? value - 955 : value),
    le(0, 4),
  ]);
  return {
    leafId: id,
    nodeTx: nodeTx.toString('hex'),
    directTx: directTx.toString('hex'),
    refundSequence: 2000,
    verifyingKey,
    ...change,
  };
}

/** The sign context of a request about the leaves `ids` (`WalletSparkSignContext`), each worth `value` sats. */
export function signContext(purpose: string, ids: string[], value = 1000): Record<string, unknown> {
  return { purpose, leaves: ids.map((id) => leafData(id, value)) };
}

/** The id of the key a leaf of a `prepareTransfer` request is held under, or of the node of a claim leaf. */
function idOfLeaf(leaf: unknown): string | undefined {
  const item = leaf as { signingKey?: { derivedFrom?: { id?: unknown } }; nodeId?: { id?: unknown } } | null;
  const id = item?.signingKey?.derivedFrom?.id ?? item?.nodeId?.id;
  return typeof id === 'string' ? id : undefined;
}

/** The sign context of the leaves of a `prepareTransfer` or `prepareClaim` request, each worth `value` sats. */
export function contextOf(purpose: string, leaves: unknown[], value = 1000): Record<string, unknown> {
  return signContext(
    purpose,
    leaves.map(idOfLeaf).filter((id): id is string => id !== undefined),
    value,
  );
}

/**
 * A sign request as a sync service sends it together with the sign context of its leaves: a `prepareClaim` (purpose
 * `claim`) and a `prepareTransfer` (purpose `swap`) whose first argument names leaves get `request.context` for them.
 * Any other request, and one that has a `context` already, is answered as it is.
 */
export function withRequestContext<T extends { method: string; request: unknown }>(request: T): T {
  const envelope = request.request as { args?: unknown[]; context?: unknown } | null;
  const purposes: Record<string, string> = { prepareClaim: 'claim', prepareTransfer: 'swap' };
  const purpose = Object.prototype.hasOwnProperty.call(purposes, request.method) ? purposes[request.method] : undefined;
  const first = envelope && Array.isArray(envelope.args) ? envelope.args[0] : undefined;
  const leaves = (first as { leaves?: unknown } | null | undefined)?.leaves;
  if (!purpose || !envelope || 'context' in envelope || !Array.isArray(leaves)) return request;
  return { ...request, request: { ...envelope, context: contextOf(purpose, leaves) } };
}

/**
 * A prepared send as a sync service answers it together with the sign context of its package: `signContext` names
 * the leaves the package gives away, and their values add up to the amount and the fee of the package (the first
 * leaf takes what the others leave). A package without leaves gets one. A row without a transfer
 * package, and a row that has a `signContext` already, is answered as it is.
 */
export function withSignContext<T>(row: T): T {
  const send = row as { package?: unknown; signContext?: unknown };
  const pkg = send.package as {
    type?: unknown;
    prepareTransfer?: { leaves?: unknown };
    amountSat?: unknown;
    feeSat?: unknown;
  } | null;
  if (!pkg || pkg.type !== 'transfer' || !pkg.prepareTransfer || 'signContext' in send) return row;
  const given = pkg.prepareTransfer.leaves;
  const leaves = Array.isArray(given) && given.length > 0 ? given : [transferLeaf('leaf-of-the-package')];
  const ids = leaves.map(idOfLeaf).filter((id): id is string => id !== undefined);
  const total = Number(pkg.amountSat) + Number(pkg.feeSat);
  // A package whose amounts are no sats has no leaves that could be worth them.
  if (!Number.isSafeInteger(total) || total < ids.length) return row;
  // What every leaf but the first is worth: 1000 sats, or one sat where the total is too small for that.
  const share = total > 1000 * (ids.length - 1) ? 1000 : 1;
  const context = {
    purpose: 'send',
    leaves: ids.map((id, index) => leafData(id, index === 0 ? total - share * (ids.length - 1) : share)),
  };
  return {
    ...row,
    package: { ...pkg, prepareTransfer: { ...pkg.prepareTransfer, leaves } },
    signContext: context,
  };
}

export type FakeHandle = Record<string, jest.Mock> & { free: jest.Mock };

/**
 * The payment hash the fake signer answers `prepareLightningReceive` with (`ExternalPreparedLightningReceive` of SDK
 * 0.28.3: `paymentHash` and the preimage packages for the operators).
 */
export const FAKE_PAYMENT_HASH = '6d'.repeat(32);

/**
 * Signers whose every method is a jest mock; `getIdentityPublicKey` answers `identity`, and `signMessage` signs like
 * the SDK does for the known-answer wallet.
 */
export function fakeSigners(identity: string = KAT_IDENTITY): SdkExternalSigners & {
  sparkSigner: FakeHandle;
  breezSigner: FakeHandle;
  free: jest.Mock;
} {
  const spark: FakeHandle = { free: jest.fn() } as FakeHandle;
  for (const method of SPARK_SIGNER_METHODS) spark[method] = jest.fn(async () => ({ bytes: [1, 2, 3] }));
  spark.getIdentityPublicKey = jest.fn(async () => bytesOf(identity));
  spark.signMessage = jest.fn(async (message: Uint8Array) => katSignMessage(message));
  spark.getPublicKeyForLeaf = jest.fn(async (leaf: { id: string }) => bytesOf(ownLeafKey(leaf.id)));
  spark.prepareLightningReceive = jest.fn(async () => ({
    paymentHash: Array.from(hexToBytes(FAKE_PAYMENT_HASH)),
    operatorPreimagePackages: [],
  }));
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

/** Every Spark route of WalletApi, and the LNURL lookup the device reads for a send of a scanned link, as jest mocks. */
export type FakeWalletApi = { [K in keyof WalletApi as K extends `spark${string}` ? K : never]: jest.Mock } & {
  lnurlLookup: jest.Mock;
};

export function fakeWalletApi(): FakeWalletApi & WalletApi {
  const api: FakeWalletApi = {
    sparkIdentityChallenge: identityChallenges(),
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
    sparkRenewSend: jest.fn(),
    sparkConfirmSend: jest.fn(),
    sparkSends: jest.fn(async () => ({ sends: [] })),
    lnurlLookup: jest.fn(),
    sparkLightningAddress: jest.fn(async () => ({ status: 'pending' })),
  };
  return api as unknown as FakeWalletApi & WalletApi;
}

/** An `ApiException`-like error with a wallet-api error code. */
export function apiError(code: string, statusCode = 409): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(code), { code, statusCode });
}

/**
 * `operatorRecipients` of a signer request as the SDK builds them from its configuration: the operators the device
 * pins (the same for mainnet and regtest), with their threshold {@link OPERATOR_THRESHOLD}.
 */
export const OPERATOR_RECIPIENTS = SPARK_NETWORKS.mainnet.operators.operators.map((operator) => ({
  id: operator.id,
  identifier: bytesOf(operator.identifier),
  publicKey: Array.from(hexToBytes(operator.identityPublicKey)),
}));
export const OPERATOR_THRESHOLD = SPARK_NETWORKS.mainnet.operators.threshold;

/** A leaf of a `prepareClaim` request (`ExternalClaimLeafInput`): the leaf `id` comes to this wallet. */
export function claimLeaf(id: string): Record<string, unknown> {
  return { nodeId: { id }, senderSignature: [1, 2, 3], leafKeyCiphertext: [4, 5, 6] };
}

/**
 * A leaf of a `prepareTransfer` request (`ExternalTransferLeafInput`): the leaf `id` is given away; it is held under
 * the key derived from `heldUnder`, which SDK 0.28.3 always sets to the id of the leaf.
 */
export function transferLeaf(id: string, heldUnder: string = id): Record<string, unknown> {
  return { nodeId: { id }, newLeafId: { id: `${id}-new` }, signingKey: { derivedFrom: { id: heldUnder } } };
}

/** A FROST job (`ExternalFrostJob` of SDK 0.28.3) that signs with the key of the leaf `id`. */
export function frostJob(id: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    derivation: { type: 'signingLeaf', leafId: { id } },
    sighash: [1],
    verifyingKey: [2],
    operatorCommitments: [],
    adaptorV2: false,
    ...change,
  };
}

/** The transfer id of {@link seenLeafRequest}. */
export const SEEN_LEAF_TRANSFER_ID = '01a26576-a3f9-7f03-8dc2-a1264c16ff01';

/**
 * The `request` of a `prepareClaim` sign request that brings the leaves `ids` to this wallet. A session that has
 * answered it in a job signs FROST jobs for these leaves in that job (README "FROST rule").
 */
export function seenLeafRequest(...ids: string[]): { args: unknown[] } {
  return { args: [claimRequest(SEEN_LEAF_TRANSFER_ID, { leaves: ids.map(claimLeaf) })] };
}

/** A `prepareClaim` request (`ExternalPrepareClaimRequest`) for `transferId` that the device answers. */
export function claimRequest(transferId: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    transferId,
    senderIdentityPublicKey: Array.from(hexToBytes(OTHER_IDENTITY)),
    leaves: [{ nodeId: { id: 'leaf-1' }, senderSignature: [1, 2, 3], leafKeyCiphertext: [4, 5, 6] }],
    operatorRecipients: OPERATOR_RECIPIENTS,
    threshold: OPERATOR_THRESHOLD,
    ...change,
  };
}
