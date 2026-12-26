/**
 * THE GOAL, AGAINST A DISHONEST SYNC SERVICE, PART TWO (README of this package, "What the device signs"):
 *
 *   The device signs nothing that can move funds for a payment the user did not confirm, and money goes only to the
 *   confirmed receiver. A dishonest sync service alone gets nothing usable.
 *
 * `spark-dishonest-server.test.ts` holds the cases the session decides without seeing a transaction. Here are the
 * ones that need the device to rebuild what it signs: a FROST share is a signature over 32 bytes, and the server
 * chooses which 32 bytes it asks for. wallet-api is the attacker and scripts every request; the session, its policy
 * and its rules are the real ones.
 *
 * The leaves and hashes are those of Breez SDK Spark 0.28.3 itself (`fixtures/spark-refund-vectors.json`, recorded
 * from the SDK's builders): a hash the device signs here is the hash of a transaction the SDK built, and a hash it
 * refuses is one too. The cases at the end run the signer of the real SDK.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import fixture from '../fixtures/spark-refund-vectors.json';
import { encodeSparkAddress } from '../../derivation/spark-keys';
import { SparkSdkLoader } from '../../spark/loader';
import { invoiceFor } from './bolt11-vectors';
import { claimRequest, contextOf, frostJob, KAT, leafData, signContext, transferLeaf } from './fake-signers';
import {
  CLAIM,
  preparedSend,
  receiveJob,
  REFUSED,
  SEND_1,
  SEND_2,
  sendJob,
  SESSION,
  SSP,
  startSession,
  swapSend,
  useFakeClock,
} from './session-harness';
import type { SendShape } from './session-harness';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;
type Variant = 'cpfp' | 'direct' | 'directFromCpfp';

const bytes = (hex: string) => Array.from(Buffer.from(hex, 'hex'));
const VARIANTS: Variant[] = ['cpfp', 'direct', 'directFromCpfp'];
const JOB = sendJob('s-1');
const FORGED_TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16ccc1';
/** 32 bytes the server chose: the hash of any transaction it likes. */
const SERVER_HASH = Array.from({ length: 32 }, (_, index) => (index * 29 + 3) % 256);

/** A leaf of 100 000 sats as the SDK built it, with the refunds of a transfer to `receiverKey`. */
const PLAIN = fixture.vectors[0];
/** The same leaf with the HTLC refunds of a Lightning payment, for the SDK's payment hash and keys. */
const HTLC = fixture.vectors[6];
/** A second leaf of the SDK, of 54 321 sats. */
const SECOND = fixture.vectors[2];

/** The leaf of a vector as the sync service describes it in a sign context. */
function sdkLeaf(leafId: string, vector: (typeof fixture.vectors)[number] = PLAIN): Record<string, unknown> {
  return {
    leafId,
    nodeTx: vector.nodeTx,
    ...(vector.directTx === null ? {} : { directTx: vector.directTx }),
    refundSequence: vector.oldSequence,
    verifyingKey: vector.verifyingKey,
  };
}

/** The FROST job for one refund of a vector, as the SDK asks for it: the hash of the transaction the SDK built. */
function sdkJob(
  leafId: string,
  variant: Variant,
  vector: (typeof fixture.vectors)[number] = PLAIN,
  change: Record<string, unknown> = {},
): Record<string, unknown> {
  const refund = vector.refunds[variant] as { sighash: string };
  return frostJob(leafId, { sighash: bytes(refund.sighash), verifyingKey: bytes(vector.verifyingKey), ...change });
}

/** The receiver the user confirms: the Spark address of the key the SDK's refunds pay. */
const RECEIVER_ADDRESS = encodeSparkAddress(Buffer.from(PLAIN.receiverKey, 'hex'));

/** A prepared send of the SDK's leaf to that receiver: the 100 000 sats of the leaf, without a fee. */
function sdkSend(change: Record<string, unknown> = {}, send: SendShape = SEND_1) {
  return preparedSend(
    {
      amountSat: 100_000,
      ...send,
      address: RECEIVER_ADDRESS,
      receiverPublicKey: bytes(PLAIN.receiverKey),
      // The id of a transfer as the SDK makes one: its signer reads no other form.
      transferId: '01a26576-a3f9-7f03-8dc2-a1264c16ddd1',
    },
    [transferLeaf('leaf-sdk')],
    { amountSats: 100_000, signContext: { purpose: 'send', leaves: [sdkLeaf('leaf-sdk')] }, ...change },
  );
}

/** A session whose user confirmed that send; the device signed its package. */
async function confirmedSdkSend(start: () => Promise<Harness> = startSession): Promise<Harness> {
  const harness = await start();
  harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
  const { ended } = await harness.openSend([sdkSend()], () => true);
  expect(ended.error).toBeUndefined();
  return harness;
}

/** Every hash a signer gave a FROST share for, as hex. */
function signedHashes(harness: Harness): string[] {
  return harness.signers.sparkSigner.signFrost.mock.calls.flatMap(([jobs]) =>
    (jobs as { sighash: number[] }[]).map((job) => Buffer.from(job.sighash).toString('hex')),
  );
}

describe('a transfer outside a confirmed send', () => {
  it.each([
    ['the job session', SESSION],
    ['the job claim', CLAIM],
    ['the job of a receive the user started', receiveJob('r-1')],
  ])('signs no transfer to the service provider in %s', async (_label, job) => {
    const harness = await startSession();
    await harness.openReceive('r-1');
    // The server asks for a "leaf swap" of leaves of the wallet while no payment is under way.
    expect(await harness.transfer(job, [transferLeaf('leaf-owned')])).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

describe('a forged claim', () => {
  it('gives no share over a hash the server chose for its leaves, with or without an adaptor', async () => {
    const harness = await startSession();
    // The server forges a claim that names a leaf the wallet holds since before this session.
    const leaves = (claimRequest(FORGED_TRANSFER, {}).leaves as unknown[]).slice(0, 0);
    expect(leaves).toEqual([]);
    const context = { purpose: 'claim', leaves: [sdkLeaf('leaf-owned')] };
    await harness.claim(CLAIM, ['leaf-owned'], FORGED_TRANSFER, {}, context);

    // Then it asks for shares over hashes of its own: any bytes, and the SDK's refund of that leaf to another key.
    expect(await harness.frost(CLAIM, frostJob('leaf-owned', { sighash: SERVER_HASH }))).toBe(REFUSED);
    expect(
      await harness.frost(
        CLAIM,
        frostJob('leaf-owned', { sighash: SERVER_HASH, verifyingKey: bytes(PLAIN.verifyingKey) }),
      ),
    ).toBe(REFUSED);
    for (const variant of VARIANTS) {
      expect(await harness.frost(CLAIM, sdkJob('leaf-owned', variant))).toBe(REFUSED);
      expect(await harness.frost(CLAIM, sdkJob('leaf-owned', variant, PLAIN, { adaptorPublicKey: [2, 1] }))).toBe(
        REFUSED,
      );
    }
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });

  it('gives no refund signature of a leaf key over given bytes, for any leaf in any job', async () => {
    const harness = await startSession();
    await harness.claim(
      CLAIM,
      ['leaf-owned'],
      FORGED_TRANSFER,
      {},
      { purpose: 'claim', leaves: [sdkLeaf('leaf-owned')] },
    );
    for (const job of [CLAIM, SESSION]) {
      expect(await harness.refund(job, 'leaf-owned')).toBe(REFUSED);
      expect(await harness.ask(job, 'signLeafRefundSpend', [{ id: 'leaf-owned' }, { $bytes: 'ab'.repeat(32) }])).toBe(
        REFUSED,
      );
    }
    expect(harness.signers.sparkSigner.signLeafRefundSpend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('prepares none without the data to rebuild its refunds', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-owned'], FORGED_TRANSFER, {}, null)).toBe(REFUSED);
    expect(await harness.claim(CLAIM, ['leaf-owned'], FORGED_TRANSFER, {}, signContext('swap', ['leaf-owned']))).toBe(
      REFUSED,
    );
    expect(harness.signers.sparkSigner.prepareClaim).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

describe('a confirmed send to a Spark address', () => {
  it('signs the refunds the SDK built for the confirmed receiver, each once, and nothing else of the leaf', async () => {
    const harness = await confirmedSdkSend();
    // The honest sync service: the three refunds of the leaf, as the SDK built them.
    expect(await harness.frost(JOB, ...VARIANTS.map((variant) => sdkJob('leaf-sdk', variant)))).toBe('signed');
    expect(signedHashes(harness)).toEqual(
      VARIANTS.map((variant) => (PLAIN.refunds[variant] as { sighash: string }).sighash),
    );
    // A second share for the same hash.
    for (const variant of VARIANTS) expect(await harness.frost(JOB, sdkJob('leaf-sdk', variant))).toBe(REFUSED);
    expect(signedHashes(harness)).toHaveLength(3);
    await harness.session.disconnect();
  });

  it('signs no refund of the leaf that pays anything else: an HTLC, another timelock, the renewed node', async () => {
    const harness = await confirmedSdkSend();
    const others = [
      // The HTLC refunds of the same leaf: they pay whoever knows a preimage, not the confirmed receiver.
      ...VARIANTS.map((variant) => (HTLC.refunds[variant] as { sighash: string }).sighash),
      // Refunds to the same receiver at another timelock, and the node transactions of a renewal.
      PLAIN.renewedRefunds.cpfp.sighash,
      PLAIN.zeroRefunds.cpfp.sighash,
      PLAIN.renewedNode.cpfp.sighash,
      PLAIN.renewedNode.direct.sighash,
      Buffer.from(SERVER_HASH).toString('hex'),
    ];
    for (const sighash of others) {
      const job = frostJob('leaf-sdk', { sighash: bytes(sighash), verifyingKey: bytes(PLAIN.verifyingKey) });
      expect(await harness.frost(JOB, job)).toBe(REFUSED);
      // Next to a refund that would be signed: one job that is not expected refuses the call.
      expect(await harness.frost(JOB, sdkJob('leaf-sdk', 'cpfp'), job)).toBe(REFUSED);
    }
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });

  it('signs no share with an adaptor, with the key of another leaf, or in another job', async () => {
    const harness = await confirmedSdkSend();
    expect(await harness.frost(JOB, sdkJob('leaf-sdk', 'cpfp', PLAIN, { adaptorPublicKey: [2, 1] }))).toBe(REFUSED);
    expect(await harness.frost(JOB, sdkJob('leaf-other', 'cpfp'))).toBe(REFUSED);
    for (const job of [CLAIM, SESSION, sendJob('s-2')]) {
      expect(await harness.frost(job, sdkJob('leaf-sdk', 'cpfp'))).toBe(REFUSED);
    }
    // One leaf more than the package gave away.
    expect(await harness.frost(JOB, sdkJob('leaf-sdk', 'cpfp'), sdkJob('leaf-more', 'cpfp', SECOND))).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });

  it.each([
    ['is worth more than the confirmed amount and fee', { amountSat: 50_000, amountSats: 50_000 }],
    ['is worth less', { amountSat: 200_000, amountSats: 200_000 }],
  ])('signs no package whose leaf %s', async (_label, amounts) => {
    const harness = await startSession();
    // The package says 50 000 (or 200 000) sats without a fee; the leaf it gives away is worth 100 000.
    const row = sdkSend(amounts);
    const pkg = { ...(row.package as object), amountSat: amounts.amountSat };
    const { confirm, ended } = await harness.openSend([{ ...row, package: pkg }], () => true);
    expect(ended.error).toMatchObject({ code: 'spark-sighash-mismatch', mismatch: 'value' });
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('signs no package without the data to rebuild its refunds, or with the data of other leaves', async () => {
    for (const context of [
      undefined,
      null,
      signContext('send', ['leaf-other'], 100_000),
      signContext('claim', ['leaf-sdk']),
    ]) {
      const harness = await startSession();
      const { confirm, ended } = await harness.openSend([sdkSend({ signContext: context })], () => true);
      expect(ended.error).toMatchObject({ code: 'spark-sighash-mismatch' });
      expect(confirm).not.toHaveBeenCalled();
      expect(harness.signerCalls()).toEqual([]);
      await harness.session.disconnect();
    }
  });

  it('signs a hash that spends nothing when the server lies about the leaf: not the hash of the real leaf', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    // The server states the leaf as one of 99 000 sats: one byte of the value in its node transaction is changed.
    const node = Buffer.from(PLAIN.nodeTx, 'hex');
    const value = node.length - (4 + 13 + 35 + 8);
    expect(node.readBigUInt64LE(value)).toBe(BigInt(100_000));
    node.writeBigUInt64LE(BigInt(99_000), value);
    // It lies about the direct transaction alike (98 045 sats), else the device refuses the package (`direct-tx`,
    // spark-dishonest-server-direct-tx.test.ts).
    const direct = Buffer.from(PLAIN.directTx, 'hex');
    expect(direct.readBigUInt64LE(47)).toBe(BigInt(99_045));
    direct.writeBigUInt64LE(BigInt(98_045), 47);
    const lied = { ...sdkLeaf('leaf-sdk'), nodeTx: node.toString('hex'), directTx: direct.toString('hex') };
    const row = sdkSend({ amountSats: 99_000, amountSat: 99_000, signContext: { purpose: 'send', leaves: [lied] } });
    await harness.openSend([{ ...row, package: { ...(row.package as object), amountSat: 99_000 } }], () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    // The refunds of the real leaf, as the SDK built them, are no hashes the device computed: it signs none of them.
    for (const variant of VARIANTS) {
      expect(await harness.frost(JOB, sdkJob('leaf-sdk', variant))).toBe(REFUSED);
    }
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });
});

describe('a confirmed Lightning send', () => {
  /** The invoice the user confirms: 100 000 sats less the fee, with a payment hash of its own. */
  const INVOICE = invoiceFor('7c'.repeat(32), 'lnbc999950n');

  /** A session whose user confirmed a Lightning send of the SDK's leaf to the pinned service provider. */
  async function confirmedLightningSend(): Promise<Harness> {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const target = { type: 'lightning', bolt11: INVOICE };
    // A Lightning payment has a fee, which the service provider takes: 99 995 sats and 5, the leaf's 100 000.
    const row = sdkSend(
      { destination: INVOICE, kind: 'bolt11', target, amountSats: null },
      { ...SEND_1, amountSat: 99_995, feeSat: 5 },
    );
    const pkg = { ...(row.package as { prepareTransfer: object }), target };
    const transfer = { ...pkg.prepareTransfer, receiverPublicKey: SSP };
    harness.api.sparkCreateSend.mockResolvedValueOnce({ ...row, package: { ...pkg, prepareTransfer: transfer } });
    void harness.session
      .send({ destination: INVOICE, clientRequestId: SEND_1.clientRequestId }, () => true)
      .catch(() => undefined);
    await harness.idle();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    return harness;
  }

  it('signs no HTLC refund for another payment hash: the server cannot pay an invoice of its own with it', async () => {
    const harness = await confirmedLightningSend();
    // The SDK's HTLC refunds of this very leaf, for the payment hash of another invoice.
    for (const variant of VARIANTS) {
      expect(await harness.frost(JOB, sdkJob('leaf-sdk', variant, HTLC))).toBe(REFUSED);
    }
    // Plain refunds of the leaf, which would hand it over without any preimage.
    for (const variant of VARIANTS) {
      expect(await harness.frost(JOB, sdkJob('leaf-sdk', variant))).toBe(REFUSED);
    }
    expect(
      await harness.frost(JOB, frostJob('leaf-sdk', { sighash: SERVER_HASH, verifyingKey: bytes(PLAIN.verifyingKey) })),
    ).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });
});

describe('a leaf swap', () => {
  /** The send of 100 000 sats to the SDK's receiver, waiting for a leaf swap of `swapSats`. */
  const sdkSwap = (swapSats: number) =>
    swapSend({ ...SEND_1, address: RECEIVER_ADDRESS, amountSat: 100_000 }, swapSats, { amountSats: 100_000 });

  /** A session whose user confirmed that send with its swap, when the swap may be confirmed at all. */
  async function confirmedSdkSwap(swapSats: number): Promise<Harness> {
    const harness = await startSession();
    const { confirm } = await harness.openSwap(sdkSwap(swapSats));
    expect(confirm).toHaveBeenCalledTimes(swapSats > 1_000_000 ? 0 : 1);
    return harness;
  }

  it('signs none before the user confirmed the send, none twice, and none to another key', async () => {
    const harness = await startSession();
    // The swap is on the screen, and the user has not answered.
    await harness.openSwap(sdkSwap(1000), () => new Promise(() => undefined));
    const swap = (change: Record<string, unknown> = {}) => harness.transfer(JOB, [transferLeaf('leaf-w')], change);
    expect(await swap()).toBe(REFUSED);
    await harness.session.disconnect();

    const confirmed = await confirmedSdkSwap(1000);
    const stranger = Array.from(secp256k1.getPublicKey(randomBytes(32), true));
    expect(await confirmed.transfer(JOB, [transferLeaf('leaf-w')], { receiverPublicKey: stranger })).toBe(REFUSED);
    expect(await confirmed.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    expect(await confirmed.transfer(JOB, [transferLeaf('leaf-x')])).toBe(REFUSED);
    expect(confirmed.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await confirmed.session.disconnect();
  });

  it('gives away no leaf the confirmed payment does not need, and no more than the cap of a swap', async () => {
    const swap = async (values: number[]) => {
      // The user confirmed a swap of exactly the value of these leaves (above the cap the user is not even asked).
      const harness = await confirmedSdkSwap(values.reduce((total, value) => total + value, 0));
      const ids = values.map((_, index) => `leaf-${index}`);
      const context = { purpose: 'swap', leaves: ids.map((id, index) => leafData(id, values[index])) };
      const outcome = await harness.transfer(
        JOB,
        ids.map((id) => transferLeaf(id)),
        {},
        context,
      );
      await harness.session.disconnect();
      return outcome;
    };
    // The send is one of 100 000 sats. One leaf of 131 072 sats covers it; a second one is not needed.
    expect(await swap([131_072])).toBe('signed');
    expect(await swap([131_072, 65_536])).toBe(REFUSED);
    expect(await swap([65_536, 65_536, 65_536])).toBe(REFUSED);
    // The whole balance in one leaf: more than a swap may give away.
    expect(await swap([1_000_001])).toBe(REFUSED);
    expect(await swap([10_000_000])).toBe(REFUSED);
  });

  it('signs the refunds of the swapped leaf to the service provider only, and an adaptor only on the cpfp one', async () => {
    // The user confirmed a swap of 54 321 sats: the SDK's second leaf.
    const harness = await confirmedSdkSwap(54_321);
    const context = { purpose: 'swap', leaves: [sdkLeaf('leaf-w', SECOND)] };
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], {}, context)).toBe('signed');
    // The SDK's refunds of that leaf pay its own receiver, not the service provider: none of them is signed.
    for (const variant of VARIANTS) {
      expect(await harness.frost(JOB, sdkJob('leaf-w', variant, SECOND))).toBe(REFUSED);
      expect(await harness.frost(JOB, sdkJob('leaf-w', variant, SECOND, { adaptorPublicKey: [2, 1] }))).toBe(REFUSED);
    }
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });
});

describe('a claim', () => {
  it('signs only refunds that pay the wallet itself: the SDK refunds of the leaf to another key are refused', async () => {
    const harness = await startSession();
    const context = { purpose: 'claim', leaves: [sdkLeaf('leaf-in')] };
    expect(await harness.claim(CLAIM, ['leaf-in'], FORGED_TRANSFER, {}, context)).toBe('signed');
    for (const refunds of [PLAIN.refunds, PLAIN.renewedRefunds, HTLC.refunds]) {
      for (const variant of VARIANTS) {
        const job = frostJob('leaf-in', {
          sighash: bytes((refunds[variant] as { sighash: string }).sighash),
          verifyingKey: bytes(PLAIN.verifyingKey),
        });
        expect(await harness.frost(CLAIM, job)).toBe(REFUSED);
      }
    }
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });
});

/**
 * The same with the signer of the real SDK 0.28.3 behind the policy: what the device hands out is a real FROST share,
 * and it hands one out only for the transactions the SDK built for the confirmed receiver.
 */
describe('with the signer of the real SDK 0.28.3', () => {
  type NodeSdk = {
    defaultExternalSigners(mnemonic: string, passphrase: null, network: string, account: number): never;
  };
  let sdk: NodeSdk;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined); // the SDK announces its storage on load
    sdk = (await import('@breeztech/breez-sdk-spark/nodejs')) as unknown as NodeSdk;
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  const real = () => startSession({ session: { loader: new SparkSdkLoader(async () => sdk as never) } });

  /** ECIES as the SDK's signer reads it: ephemeral key (65 bytes), nonce (16), tag (16), AES-256-GCM ciphertext. */
  function eciesEncrypt(publicKey: Uint8Array, plaintext: Uint8Array): number[] {
    const secret = randomBytes(32);
    const ephemeral = secp256k1.getPublicKey(secret, false);
    const shared = secp256k1.getSharedSecret(secret, publicKey, false);
    const key = Buffer.from(
      hkdfSync('sha256', Buffer.concat([ephemeral, shared]), Buffer.alloc(0), Buffer.alloc(0), 32),
    );
    const nonce = randomBytes(16);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return [...Buffer.concat([ephemeral, nonce, cipher.getAuthTag(), ciphertext])];
  }

  /** The shares the device posted for the sign request it answered last. */
  function lastAnswer(harness: Harness): unknown {
    const calls = harness.api.sparkAnswerSignRequest.mock.calls;
    return (calls[calls.length - 1][1] as { answer: unknown }).answer;
  }

  it('gives real shares for the three refunds the SDK built for the confirmed receiver, and for no other hash', async () => {
    const harness = await real();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const leaf = '019a0000-0000-7000-8000-00000000aaaa';
    const row = sdkSend({ signContext: { purpose: 'send', leaves: [sdkLeaf(leaf)] } });
    const pkg = row.package as { prepareTransfer: object };
    const transfer = { ...pkg.prepareTransfer, leaves: [transferLeaf(leaf)] };
    await harness.openSend([{ ...row, package: { ...pkg, prepareTransfer: transfer } }], () => true);
    // The device signed the package with the real signer.
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);

    const forged = frostJob(leaf, { sighash: SERVER_HASH, verifyingKey: bytes(PLAIN.verifyingKey) });
    expect(await harness.frost(JOB, forged)).toBe(REFUSED);
    expect(await harness.frost(JOB, sdkJob(leaf, 'cpfp', HTLC))).toBe(REFUSED);
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();

    expect(await harness.frost(JOB, ...VARIANTS.map((variant) => sdkJob(leaf, variant)))).toBe('signed');
    const shares = lastAnswer(harness) as Record<string, unknown>[];
    expect(shares).toHaveLength(3);
    for (const share of shares) expect(Object.keys(share).sort()).toEqual(['commitment', 'signatureShare']);
    await harness.session.disconnect();
  });

  it('gives no share over a hash of the server for a leaf a forged claim names', async () => {
    const harness = await real();
    const leaf = '019a0000-0000-7000-8000-00000000bbbb';
    const forged = claimRequest(FORGED_TRANSFER, {
      leaves: [
        {
          nodeId: { id: leaf },
          senderSignature: [...randomBytes(64)],
          leafKeyCiphertext: eciesEncrypt(Buffer.from(KAT.spark.identityPublicKey, 'hex'), randomBytes(32)),
        },
      ],
    });
    await harness.ask(CLAIM, 'prepareClaim', [forged], contextOf('claim', forged.leaves as unknown[]));
    const before = harness.api.sparkAnswerSignRequest.mock.calls.length;

    const job = frostJob(leaf, { sighash: SERVER_HASH, verifyingKey: bytes(KAT.spark.identityPublicKey) });
    expect(await harness.frost(CLAIM, job)).toBe(REFUSED);
    expect(await harness.frost(CLAIM, { ...job, adaptorPublicKey: bytes(KAT.spark.identityPublicKey) })).toBe(REFUSED);
    expect(await harness.ask(CLAIM, 'signLeafRefundSpend', [{ id: leaf }, { $bytes: 'ab'.repeat(32) }])).toBe(REFUSED);
    expect(harness.api.sparkAnswerSignRequest).toHaveBeenCalledTimes(before);
    await harness.session.disconnect();
  });

  it('signs no second send with the leaves of the first: each confirmation has its own package and hashes', async () => {
    const harness = await real();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const leaf = '019a0000-0000-7000-8000-00000000cccc';
    const row = sdkSend({ signContext: { purpose: 'send', leaves: [sdkLeaf(leaf)] } });
    const pkg = row.package as { prepareTransfer: object };
    const transfer = { ...pkg.prepareTransfer, leaves: [transferLeaf(leaf)] };
    await harness.openSend([{ ...row, package: { ...pkg, prepareTransfer: transfer } }], () => true);
    // A second send the user has not confirmed: the hashes of the first are no hashes of its job.
    await harness.openSend([sdkSend({}, SEND_2)]);
    expect(await harness.frost(sendJob('s-2'), sdkJob(leaf, 'cpfp'))).toBe(REFUSED);
    expect(await harness.frost(JOB, sdkJob(leaf, 'cpfp'))).toBe('signed');
    await harness.session.disconnect();
  });
});
