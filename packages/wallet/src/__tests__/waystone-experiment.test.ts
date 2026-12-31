import type {
  WalletWaystonePrepare,
  WalletWaystonePrepareRequest,
  WalletWaystoneVerify,
  WalletWaystoneVerifyRequest,
} from '@dfx.swiss/core';
import * as waystone from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
import { WAYSTONE_UNSUPPORTED, WaystoneRegtestExperiment, type WaystoneRegtestApi, type WalletEnv } from '../index';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
// The known-answer vector of @dfx.swiss/waystone (computed by its Python generator from the Waystone drafts).
import kat from '../../../waystone/src/__tests__/fixtures/waystone-regtest-kat.json';

// The answer wallet-api gives for the key of the known-answer vector, written from that vector, not from the
// package's own code.
function katAnswer(): WalletWaystonePrepare {
  return {
    network: 'regtest',
    blockchain: 'BitcoinRegtest',
    broadcast: false,
    rulesVersion: 3,
    sources: { wayscript: { commit: '411ae09456b249a0410ce0a06d2600cd4137f228' } },
    output: { merkleRoot: kat.merkleRoot, scriptPubKey: kat.scriptPubKey, address: kat.address },
    leaves: kat.leaves.map((leaf) => ({ ...leaf })),
    spend: {
      unsignedTx: kat.unsignedTx,
      inputIndex: 0,
      prevouts: [{ amountSats: 100000, scriptPubKey: kat.scriptPubKey }],
      leafIndex: 0,
      hashType: 1,
      sigHash: kat.sigHash,
    },
    unsupported: [{ part: 'generalScripts', reason: 'server text, not compared' }],
  };
}

/** BIP 340 on the x-only key inside the public key, by noble alone; the last byte of the signature is SIGHASH_ALL. */
function verifies(signature: Uint8Array): boolean {
  const [body, publicKey] = [signature.subarray(0, 64), hexToBytes(kat.publicKey)];
  return signature[64] === 1 && schnorr.verify(body, hexToBytes(kat.sigHash), publicKey.subarray(1));
}

function mockApi(
  prepare: (request: WalletWaystonePrepareRequest) => Promise<WalletWaystonePrepare>,
  verify?: (request: WalletWaystoneVerifyRequest) => Promise<WalletWaystoneVerify>,
) {
  const api = {
    waystoneRegtestPrepare: jest.fn(prepare),
    waystoneRegtestVerify: jest.fn(
      verify ??
        (async (request: WalletWaystoneVerifyRequest) => {
          const signature = hexToBytes(request.witness[0]);
          return verifies(signature)
            ? { valid: true, leafVersion: 194, merkleRoot: kat.merkleRoot }
            : { valid: false, error: 'invalid-signature', leafVersion: 194, merkleRoot: kat.merkleRoot };
        }),
    ),
  };
  return api satisfies WaystoneRegtestApi;
}

async function runError(experiment: WaystoneRegtestExperiment): Promise<WalletError> {
  try {
    await experiment.run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return error as WalletError;
  }
  throw new Error('expected the run to fail');
}

describe('WaystoneRegtestExperiment', () => {
  it('signs only what it computed itself, checks both witnesses on the device and at wallet-api, and wipes the key', async () => {
    const privateKey = hexToBytes(kat.secretKey);
    const api = mockApi(async () => katAnswer());
    const report = await new WaystoneRegtestExperiment({
      api,
      env: 'dev',
      regtestEnvs: ['dev'],
      randomPrivateKey: () => privateKey,
    }).run();

    expect(api.waystoneRegtestPrepare).toHaveBeenCalledWith({ publicKey: kat.publicKey });
    expect(report).toMatchObject({
      network: 'regtest',
      address: kat.address,
      merkleRoot: kat.merkleRoot,
      scriptPubKey: kat.scriptPubKey,
      leafCount: 2,
      spentLeafIndex: 0,
      controlBlock: kat.leaves[0].controlBlock,
      sigHash: kat.sigHash,
      device: { valid: true },
      walletApi: { valid: true },
      tamperedSignature: {
        device: { valid: false, error: 'invalid-signature' },
        walletApi: { valid: false, error: 'invalid-signature' },
      },
      broadcast: false,
    });
    expect(report.unsupported).toBe(WAYSTONE_UNSUPPORTED);
    expect(report.witness.slice(1)).toEqual([kat.leaves[0].script, kat.leaves[0].controlBlock]);
    expect(report.witness[0]).toHaveLength(65 * 2);
    expect(verifies(hexToBytes(report.witness[0]))).toBe(true);

    const [good, tampered] = api.waystoneRegtestVerify.mock.calls.map(([request]) => request);
    expect(good).toEqual({
      unsignedTx: kat.unsignedTx,
      prevouts: [{ amountSats: 100000, scriptPubKey: kat.scriptPubKey }],
      inputIndex: 0,
      witness: report.witness,
    });
    expect(tampered.witness[0]).not.toBe(good.witness[0]);
    expect(tampered.witness.slice(1)).toEqual(good.witness.slice(1));
    // The disposable key is zeroed when the run ends; it never left the device.
    expect(privateKey.every((byte) => byte === 0)).toBe(true);
    expect(JSON.stringify(api.waystoneRegtestPrepare.mock.calls)).not.toContain(kat.secretKey);
    expect(JSON.stringify(api.waystoneRegtestVerify.mock.calls)).not.toContain(kat.secretKey);
  });

  it('makes a fresh key from the CSPRNG for every run', async () => {
    const keys: string[] = [];
    const api = mockApi(
      async ({ publicKey }) => {
        keys.push(publicKey);
        const spend = waystone.waystoneRegtestSpend(hexToBytes(publicKey));
        return {
          ...katAnswer(),
          output: {
            merkleRoot: bytesToHex(spend.tree.merkleRoot),
            scriptPubKey: bytesToHex(spend.scriptPubKey),
            address: spend.address,
          },
          leaves: spend.tree.leaves.map((leaf) => ({
            leafVersion: leaf.leafVersion,
            script: bytesToHex(leaf.script),
            leafHash: bytesToHex(leaf.leafHash),
            controlBlock: bytesToHex(leaf.controlBlock),
          })),
          spend: { ...katAnswer().spend, unsignedTx: '' },
        };
      },
      async () => ({ valid: true }),
    );
    const experiment = new WaystoneRegtestExperiment({ api, env: 'loc' });
    // The answer above differs from the device's own computation in the unsigned transaction: nothing is signed.
    expect((await runError(experiment)).code).toBe('waystone-prepare-mismatch');
    expect((await runError(experiment)).code).toBe('waystone-prepare-mismatch');
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    for (const key of keys) expect(key).toMatch(/^01[0-9a-f]{64}$/);
    expect(api.waystoneRegtestVerify).not.toHaveBeenCalled();
  });

  it.each([
    ['prd', undefined],
    ['prd', ['prd', 'dev']],
    ['stg', ['dev']],
  ] as [WalletEnv, WalletEnv[] | undefined][])(
    'refuses regtest in %s (list %j) before any request',
    async (env, regtestEnvs) => {
      const api = mockApi(async () => katAnswer());
      const experiment = new WaystoneRegtestExperiment({
        api,
        env,
        regtestEnvs,
        randomPrivateKey: () => hexToBytes(kat.secretKey),
      });
      expect((await runError(experiment)).code).toBe('waystone-regtest-unavailable');
      expect(api.waystoneRegtestPrepare).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ statusCode: 403, code: 'WalletFeatureDisabled' }, 'waystone-feature-disabled'],
    [{ statusCode: 403, code: 'WaystoneRegtestUnavailable' }, 'waystone-regtest-unavailable'],
    // A wallet-api of an earlier generation refuses the form of the key.
    [{ statusCode: 400, code: 'WaystonePublicKeyInvalid' }, 'waystone-node-unavailable'],
    [{ statusCode: 429, code: 'WaystoneRateLimited' }, 'waystone-request-failed'],
    [new Error('network'), 'waystone-request-failed'],
    [undefined, 'waystone-request-failed'],
  ])('maps a failed prepare (%j) to %s and wipes the key', async (failure, expected) => {
    const privateKey = hexToBytes(kat.secretKey);
    const api = mockApi(() => Promise.reject(failure));
    const error = await runError(
      new WaystoneRegtestExperiment({ api, env: 'dev', regtestEnvs: ['dev'], randomPrivateKey: () => privateKey }),
    );
    expect(error.code).toBe(expected);
    expect(error.cause).toBe(failure);
    expect(privateKey.every((byte) => byte === 0)).toBe(true);
  });

  it('makes no key and asks nothing when the SHRINCS module does not load', async () => {
    const refusal = new Error('wasm blocked');
    const spy = jest.spyOn(waystone, 'loadShrincs').mockRejectedValueOnce(refusal);
    const randomPrivateKey = jest.fn(() => hexToBytes(kat.secretKey));
    try {
      const api = mockApi(async () => katAnswer());
      const error = await runError(
        new WaystoneRegtestExperiment({ api, env: 'dev', regtestEnvs: ['dev'], randomPrivateKey }),
      );
      expect(error.code).toBe('waystone-request-failed');
      expect(error.cause).toBe(refusal);
      expect(randomPrivateKey).not.toHaveBeenCalled();
      expect(api.waystoneRegtestPrepare).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('maps a failed verify', async () => {
    const api = mockApi(
      async () => katAnswer(),
      () => Promise.reject({ statusCode: 403, code: 'WalletFeatureDisabled' }),
    );
    const experiment = new WaystoneRegtestExperiment({
      api,
      env: 'dev',
      regtestEnvs: ['dev'],
      randomPrivateKey: () => hexToBytes(kat.secretKey),
    });
    expect((await runError(experiment)).code).toBe('waystone-feature-disabled');
  });

  it.each([
    [
      'another address',
      (answer: WalletWaystonePrepare) => ({ ...answer, output: { ...answer.output, address: 'bcrt1zother' } }),
    ],
    [
      'another sighash',
      (answer: WalletWaystonePrepare) => ({ ...answer, spend: { ...answer.spend, sigHash: '00'.repeat(32) } }),
    ],
    ['another hash type', (answer: WalletWaystonePrepare) => ({ ...answer, spend: { ...answer.spend, hashType: 0 } })],
    [
      'another amount',
      (answer: WalletWaystonePrepare) => ({
        ...answer,
        spend: { ...answer.spend, prevouts: [{ ...answer.spend.prevouts[0], amountSats: 1 }] },
      }),
    ],
    [
      'a broadcast',
      (answer: WalletWaystonePrepare) => ({ ...answer, broadcast: true }) as unknown as WalletWaystonePrepare,
    ],
    [
      'mainnet',
      (answer: WalletWaystonePrepare) => ({ ...answer, network: 'mainnet' }) as unknown as WalletWaystonePrepare,
    ],
    ['a third leaf', (answer: WalletWaystonePrepare) => ({ ...answer, leaves: [...answer.leaves, answer.leaves[0]] })],
    [
      'no spend',
      (answer: WalletWaystonePrepare) => ({ ...answer, spend: undefined }) as unknown as WalletWaystonePrepare,
    ],
  ])('signs nothing when wallet-api answers %s', async (_name, change) => {
    const privateKey = hexToBytes(kat.secretKey);
    const api = mockApi(async () => change(katAnswer()));
    const error = await runError(
      new WaystoneRegtestExperiment({ api, env: 'dev', regtestEnvs: ['dev'], randomPrivateKey: () => privateKey }),
    );
    expect(error.code).toBe('waystone-prepare-mismatch');
    expect(api.waystoneRegtestVerify).not.toHaveBeenCalled();
    expect(privateKey.every((byte) => byte === 0)).toBe(true);
  });

  it.each([
    ['no rules generation', { ...katAnswer(), rulesVersion: undefined }],
    ['generation 2', { ...katAnswer(), rulesVersion: 2 }],
    ['nothing', undefined as unknown as WalletWaystonePrepare],
  ])('has no Waystone at a wallet-api that answers %s: nothing is signed', async (_name, answer) => {
    const privateKey = hexToBytes(kat.secretKey);
    const api = mockApi(async () => answer);
    const error = await runError(
      new WaystoneRegtestExperiment({ api, env: 'dev', regtestEnvs: ['dev'], randomPrivateKey: () => privateKey }),
    );
    expect(error.code).toBe('waystone-node-unavailable');
    expect(error.cause).toBeUndefined();
    expect(api.waystoneRegtestVerify).not.toHaveBeenCalled();
    expect(privateKey.every((byte) => byte === 0)).toBe(true);
  });

  it('reports what wallet-api answered, also when it disagrees with the device', async () => {
    const api = mockApi(
      async () => katAnswer(),
      async () => ({ valid: false, error: 'unsupported-script' }),
    );
    const report = await new WaystoneRegtestExperiment({
      api,
      env: 'stg',
      regtestEnvs: ['stg'],
      randomPrivateKey: () => hexToBytes(kat.secretKey),
    }).run();
    expect(report.device).toEqual({ valid: true });
    expect(report.walletApi).toEqual({ valid: false, error: 'unsupported-script' });
  });
});
