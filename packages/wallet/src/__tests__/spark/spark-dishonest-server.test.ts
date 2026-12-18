/**
 * THE GOAL, AGAINST A DISHONEST SYNC SERVICE (README of this package, "What the device signs"):
 *
 *   The device signs nothing that can move funds for a payment the user did not confirm, and money goes only to the
 *   confirmed receiver. A dishonest sync service alone gets nothing usable.
 *
 * Here wallet-api is the attacker: every sign request, every row and every package is scripted by the test. The
 * session, its policy and its rules are the real ones. Most cases run with a signer that records what it is asked to
 * sign, and assert that it was asked nothing; the cases at the end run the signer of the real SDK 0.28.3 and show what
 * the attacker would hold if the device answered.
 *
 * This file holds the cases the session and the policy decide without seeing a transaction. The cases that need the
 * device to rebuild what it signs are in `spark-dishonest-server-sighash.test.ts`.
 */
import { secp256k1, schnorr } from '@noble/curves/secp256k1';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { SparkSdkLoader } from '../../spark/loader';
import {
  apiError,
  claimLeaf,
  claimRequest,
  contextOf,
  frostJob,
  KAT,
  katKeys,
  OPERATOR_RECIPIENTS,
  OPERATOR_THRESHOLD,
  transferLeaf,
} from './fake-signers';
import {
  CLAIM,
  flush,
  otherKeys,
  preparedSend,
  receiveJob,
  RECEIVER_KEY,
  REFUSED,
  SEND_1,
  sendJob,
  SESSION,
  startSession,
  SWAP_CONFIRMED_AT,
  swapSend,
  TRANSFER,
  useFakeClock,
} from './session-harness';

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;

const JOB = sendJob('s-1');
const FORGED_TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16ccc1';
/** 32 bytes the server chose: the hash of a token transaction, of an allowance, of a refund that pays the server. */
const SERVER_HASH = Array.from({ length: 32 }, (_, index) => (index * 29 + 3) % 256);

/** The answer of wallet-api to a Spark-address receive of the known-answer wallet. */
const ADDRESS_RECEIVE = {
  id: 'r-address',
  method: 'sparkAddress',
  amountSats: null,
  description: null,
  status: 'ready',
  paymentRequest: KAT.spark.address,
  errorCode: null,
  createdAt: '2026-12-01T12:00:00.000Z',
  updatedAt: '2026-12-01T12:00:00.000Z',
};

/** The device handed out nothing: its signer was asked for no signature, share, package or claim. */
function nothingSigned(harness: Harness): void {
  expect(harness.signerCalls(harness.signers)).toEqual([]);
  expect(harness.signerCalls(harness.otherSigners)).toEqual([]);
}

/** Every request a send job could be asked to sign for the leaves of `package`. */
async function everySendRequest(harness: Harness, job = JOB): Promise<string[]> {
  return [
    await harness.transfer(job, [transferLeaf('leaf-w')]),
    await harness.claim(job, ['leaf-c'], FORGED_TRANSFER),
    await harness.frost(job, frostJob('leaf-p', { sighash: SERVER_HASH })),
    await harness.frost(job, frostJob('leaf-p', { sighash: SERVER_HASH, adaptorPublicKey: [2] })),
    await harness.refund(job, 'leaf-p'),
    await harness.ask(job, 'signMessage', [{ $bytes: '2c80844601' }]),
  ];
}

const ALL_REFUSED = [REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED];

describe('a send the user did not confirm', () => {
  it('gets nothing while its confirmation is on the screen: no leaf swap, claim, share or signature', async () => {
    const harness = await startSession();
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])]);
    expect(await everySendRequest(harness)).toEqual(ALL_REFUSED);
    nothingSigned(harness);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('gets nothing after the user declined', async () => {
    const harness = await startSession();
    const { ended } = await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => false);
    expect(ended.error).toMatchObject({ code: 'spark-send-declined' });
    expect(await everySendRequest(harness)).toEqual(ALL_REFUSED);
    nothingSigned(harness);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('gets nothing when the app declined it by its id', async () => {
    const harness = await startSession();
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])]);
    await harness.session.declineSend('s-1');
    expect(await everySendRequest(harness)).toEqual(ALL_REFUSED);
    nothingSigned(harness);
    await harness.session.disconnect();
  });

  it('gets nothing while the user asked for a current package instead of confirming', async () => {
    const harness = await startSession();
    const rows = [preparedSend(SEND_1, [transferLeaf('leaf-p')]), preparedSend(SEND_1, [transferLeaf('leaf-p')])];
    await harness.openSend(rows, (asked) => (asked === 1 ? 'renew' : new Promise<boolean>(() => undefined)));
    expect(await everySendRequest(harness)).toEqual(ALL_REFUSED);
    nothingSigned(harness);
    await harness.session.disconnect();
  });

  it('gets nothing for a send the device never created: a job the server made up', async () => {
    const harness = await startSession();
    expect(await everySendRequest(harness, sendJob('s-made-up'))).toEqual(ALL_REFUSED);
    nothingSigned(harness);
    await harness.session.disconnect();
  });

  it('gets nothing for a send of an earlier page load: a new session knows no send', async () => {
    const first = await startSession();
    first.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await first.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    await first.session.disconnect();
    // The page is loaded again: a new session object, the same wallet, the same server.
    const second = await startSession();
    expect(await everySendRequest(second)).toEqual(ALL_REFUSED);
    nothingSigned(second);
    await second.session.disconnect();
  });
});

describe('one confirmation, one package', () => {
  const rows = () => [
    preparedSend({ ...SEND_1, transferId: 't1' }, [transferLeaf('leaf-p')]),
    preparedSend({ ...SEND_1, transferId: 't2' }, [transferLeaf('leaf-q')]),
    preparedSend({ ...SEND_1, transferId: 't3' }, [transferLeaf('leaf-r')]),
  ];

  it('signs no second package when the server says the first one ran out, until the user says yes again', async () => {
    const harness = await startSession();
    const { api, signers } = harness;
    // The server takes the signed package and answers that it ran out, again and again.
    api.sparkSignSend.mockRejectedValue(apiError('SparkRequestExpired', 410));
    const { confirm } = await harness.openSend(rows(), (asked) =>
      asked === 1 ? true : new Promise<boolean>(() => undefined),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    // And the yes that went into the first package answers no request of the job any more.
    expect(await everySendRequest(harness)).toEqual(ALL_REFUSED);
    expect(harness.signerCalls().map(([method]) => method)).toEqual(['prepareTransfer']);
    await harness.session.disconnect();
  });

  it('signs as many packages as the user said yes, and no more', async () => {
    const harness = await startSession();
    const { api, signers } = harness;
    api.sparkSignSend.mockRejectedValue(apiError('SparkRequestExpired', 410));
    const { confirm } = await harness.openSend(rows(), (asked) =>
      asked <= 2 ? true : new Promise<boolean>(() => undefined),
    );
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(2);
    await harness.session.disconnect();
  });

  it('never takes up a payment intent again after the device signed it, whatever the server answers (A1)', async () => {
    const harness = await startSession();
    const { api, signers } = harness;
    // The answer to the signature is lost; the server then shows the send as unsigned.
    api.sparkSignSend.mockRejectedValue(Object.assign(new Error('lost'), { statusCode: 0 }));
    api.sparkSend.mockResolvedValue(preparedSend(SEND_1, [transferLeaf('leaf-p')], { status: 'failed' }));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    api.sparkCreateSend.mockClear();

    const { confirm } = await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])]);
    expect(confirm).not.toHaveBeenCalled();
    expect(api.sparkCreateSend).not.toHaveBeenCalled();
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });
});

describe('a transfer to another receiver', () => {
  it('signs no package whose transfer goes to another key than the one inside the confirmed address', async () => {
    const harness = await startSession();
    // The server prepares the send to its own key: the address on the screen is the confirmed one.
    const own = Array.from(secp256k1.getPublicKey(randomBytes(32), true));
    const { confirm, ended } = await harness.openSend(
      [preparedSend({ ...SEND_1, receiverPublicKey: own }, [transferLeaf('leaf-p')])],
      () => true,
    );
    expect(ended.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'receiver' });
    expect(confirm).not.toHaveBeenCalled();
    nothingSigned(harness);
    await harness.session.disconnect();
  });

  it('signs no transfer of a sign request that goes to anyone but the pinned SSP, also inside a confirmed send', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    const own = Array.from(secp256k1.getPublicKey(randomBytes(32), true));
    for (const receiverPublicKey of [own, RECEIVER_KEY]) {
      expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], { receiverPublicKey })).toBe(REFUSED);
      expect(await harness.transfer(CLAIM, [transferLeaf('leaf-w')], { receiverPublicKey })).toBe(REFUSED);
    }
    // The package of the send is the only transfer the signer was asked for.
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('hands key shares to no other operators and with no other threshold than the pinned ones', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    const stranger = {
      ...OPERATOR_RECIPIENTS[0],
      publicKey: Array.from(secp256k1.getPublicKey(randomBytes(32), true)),
    };
    const changes = [
      { operatorRecipients: [stranger, ...OPERATOR_RECIPIENTS.slice(1)] },
      { operatorRecipients: OPERATOR_RECIPIENTS.slice(0, 2) },
      { threshold: 1 },
      { threshold: OPERATOR_THRESHOLD + 1 },
    ];
    for (const change of changes) {
      expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], change)).toBe(REFUSED);
      expect(await harness.claim(CLAIM, ['leaf-c'], FORGED_TRANSFER, change)).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(harness.signers.sparkSigner.prepareClaim).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

describe('a forged claim', () => {
  it('prepares none inside a send the user did not confirm, and gives no share for its leaves', async () => {
    const harness = await startSession();
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])]);
    expect(await harness.claim(JOB, ['leaf-owned'], FORGED_TRANSFER)).toBe(REFUSED);
    expect(await harness.frost(JOB, frostJob('leaf-owned', { sighash: SERVER_HASH }))).toBe(REFUSED);
    expect(await harness.refund(JOB, 'leaf-owned')).toBe(REFUSED);
    nothingSigned(harness);
    await harness.session.disconnect();
  });

  it('prepares none for a leaf the wallet holds since a claim of this session', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-owned'])).toBe('signed');
    // The server forges a second transfer that "brings" the same leaf, with a key ciphertext of its own.
    const forged = { ...claimLeaf('leaf-owned'), leafKeyCiphertext: [7, 7, 7] };
    expect(await harness.claim(CLAIM, [], FORGED_TRANSFER, { leaves: [forged] })).toBe(REFUSED);
    expect(await harness.claim(CLAIM, [], TRANSFER, { leaves: [forged] })).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('prepares none for a leaf the wallet still holds while a leaf swap and a package of the send are signed', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-w', 'leaf-p', 'leaf-k'])).toBe('signed');
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    // A send the user confirmed with its leaf swap: the device signs the swap, then the package that follows it,
    // whose signature wallet-api has not taken yet.
    await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    await harness.packageAfterSwap(
      preparedSend(SEND_1, [transferLeaf('leaf-p')], { swap: { sats: 1000, confirmedAt: SWAP_CONFIRMED_AT } }),
    );
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(2);
    // The leaf the send keeps, and the leaf of the package that has not gone out: the wallet holds both.
    for (const leaf of ['leaf-k', 'leaf-p']) {
      expect(await harness.claim(CLAIM, [leaf], FORGED_TRANSFER)).toBe(REFUSED);
      expect(await harness.claim(JOB, [leaf], FORGED_TRANSFER)).toBe(REFUSED);
      expect(await harness.claim(JOB, ['leaf-w', leaf], FORGED_TRANSFER)).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(1);
    // The leaf of the signed swap went to the service provider: a return of it is claimed (README "Held leaf rule").
    expect(await harness.claim(JOB, ['leaf-w'], FORGED_TRANSFER)).toBe('signed');
    await harness.session.disconnect();
  });

  it('gives no share with an adaptor for a leaf of a claim: an adaptor belongs to a leaf swap', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-c'], FORGED_TRANSFER)).toBe('signed');
    expect(await harness.frost(CLAIM, frostJob('leaf-c', { sighash: SERVER_HASH, adaptorPublicKey: [2] }))).toBe(
      REFUSED,
    );
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('gives no share and no refund signature in the job session, and for no leaf no request named', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-c'], FORGED_TRANSFER)).toBe('signed');
    for (const job of [SESSION, CLAIM]) {
      const leaf = job === SESSION ? 'leaf-c' : 'leaf-other';
      expect(await harness.frost(job, frostJob(leaf, { sighash: SERVER_HASH }))).toBe(REFUSED);
      expect(await harness.refund(job, leaf)).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.signLeafRefundSpend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

describe('signSparkInvoice: an identity-key signature over 32 bytes of the server', () => {
  it.each([
    ['a sats invoice', 'sats'],
    ['a token invoice', 'tokens'],
  ])('signs none as %s in any job, also for a Spark-address receive the user started', async (_label, kind) => {
    const harness = await startSession();
    const { api, session } = harness;
    // The user asks for the Spark address of the wallet.
    api.sparkCreateReceive.mockResolvedValueOnce(ADDRESS_RECEIVE);
    await session.receive({ method: 'sparkAddress' });
    // The server asks for a signature over the hash of a token transaction or of an allowance.
    for (const job of [receiveJob('r-address'), SESSION, CLAIM]) {
      expect(await harness.ask(job, 'signSparkInvoice', [{ kind, invoiceHash: SERVER_HASH }])).toBe(REFUSED);
    }
    nothingSigned(harness);
    await session.disconnect();
  });
});

describe('after the session was started for another key ring', () => {
  it('answers nothing of a send or a receive of the wallet before, and its signer signs nothing for them', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(await harness.openReceive('r-1')).toMatchObject({ id: 'r-1' });
    const before = harness.signerCalls(harness.signers).length;

    await harness.reconnect(otherKeys());
    expect(await everySendRequest(harness)).toEqual(ALL_REFUSED);
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe(REFUSED);
    expect(harness.signerCalls(harness.otherSigners)).toEqual([]);
    expect(harness.signerCalls(harness.signers)).toHaveLength(before);
    await harness.session.disconnect();
  });

  it('signs no package for a confirmation the user gave to the wallet before', async () => {
    const harness = await startSession();
    let answer!: (decision: boolean) => void;
    const { ended } = await harness.openSend(
      [preparedSend(SEND_1, [transferLeaf('leaf-p')])],
      () => new Promise((resolve) => (answer = resolve)),
    );
    await harness.reconnect(otherKeys());
    answer(true);
    await flush();
    expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
    nothingSigned(harness);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('holds the same after a reconnect with the same key ring: a confirmation is given, never restored', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    await harness.reconnect(katKeys());
    expect(await everySendRequest(harness)).toEqual(ALL_REFUSED);
    expect(harness.signerCalls().map(([method]) => method)).toEqual(['prepareTransfer']);
    await harness.session.disconnect();
  });
});

/**
 * The same attacks against the signer of the real SDK 0.28.3 (its Node build, the Rust signer the app loads): what
 * the device's answer would be worth is checked with `@noble/curves`, an implementation independent of the SDK.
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

  /** A claim the server forges for `leafId`: a key of its own, encrypted to the wallet's identity key. */
  function forgedClaim(leafId: string, transferId = FORGED_TRANSFER): Record<string, unknown> {
    const leaf = {
      nodeId: { id: leafId },
      senderSignature: [...randomBytes(64)],
      leafKeyCiphertext: eciesEncrypt(Buffer.from(KAT.spark.identityPublicKey, 'hex'), randomBytes(32)),
    };
    return claimRequest(transferId, { leaves: [leaf] });
  }

  it('signs no token or allowance hash with the identity key: what the real signer would give is a valid signature', async () => {
    const harness = await real();
    // The user asked for the Spark address; the server asks for an "invoice" signature in the job of that receive.
    harness.api.sparkCreateReceive.mockResolvedValueOnce(ADDRESS_RECEIVE);
    await harness.session.receive({ method: 'sparkAddress' });
    const request = { kind: 'sats', invoiceHash: SERVER_HASH };
    expect(await harness.ask(receiveJob('r-address'), 'signSparkInvoice', [request])).toBe(REFUSED);
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();

    // What a device without the rule hands out: a BIP340 signature of the identity key over exactly these bytes.
    const signers = sdk.defaultExternalSigners(KAT.mnemonic, null, 'mainnet', 1) as unknown as {
      sparkSigner: { signSparkInvoice(request: unknown): Promise<{ signature: { bytes: number[] } }> };
      free(): void;
    };
    // The signer computes outside the fake timers of this file: let them run while it works.
    const signing = signers.sparkSigner.signSparkInvoice(request);
    await flush();
    const { signature } = await signing;
    const identity = Buffer.from(KAT.spark.identityPublicKey, 'hex').subarray(1);
    expect(schnorr.verify(Uint8Array.from(signature.bytes), Uint8Array.from(SERVER_HASH), identity)).toBe(true);
    signers.free();
    await harness.session.disconnect();
  });

  it('prepares no forged claim for a leaf the wallet holds since a claim of this session', async () => {
    const harness = await real();
    const request = forgedClaim('019a0000-0000-7000-8000-00000000aaaa', TRANSFER);
    const context = contextOf('claim', request.leaves as unknown[]);
    expect(await harness.ask(CLAIM, 'prepareClaim', [request], context)).toBe('signed');
    // The same leaf, another transfer, another key: shares of "that key minus the key the leaf is held under".
    const forged = forgedClaim('019a0000-0000-7000-8000-00000000aaaa');
    expect(await harness.ask(CLAIM, 'prepareClaim', [forged], contextOf('claim', forged.leaves as unknown[]))).toBe(
      REFUSED,
    );
    expect(harness.api.sparkAnswerSignRequest).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('answers nothing in a send the user did not confirm, with the real signer behind the policy', async () => {
    const harness = await real();
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('019a0000-0000-7000-8000-00000000bbbb')])]);
    expect(await harness.ask(JOB, 'prepareClaim', [forgedClaim('019a0000-0000-7000-8000-00000000cccc')])).toBe(REFUSED);
    const job = frostJob('019a0000-0000-7000-8000-00000000bbbb', {
      sighash: SERVER_HASH,
      verifyingKey: Array.from(Buffer.from(KAT.spark.identityPublicKey, 'hex')),
    });
    expect(await harness.frost(JOB, job)).toBe(REFUSED);
    expect(await harness.transfer(JOB, [])).toBe(REFUSED);
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});
