import type {
  WalletWaystonePrepare,
  WalletWaystonePrepareRequest,
  WalletWaystoneVerify,
  WalletWaystoneVerifyRequest,
} from '@dfx.swiss/core';
import { schnorr } from '@noble/curves/secp256k1';
import {
  WAYSTONE_UNSUPPORTED,
  WaystoneRegtestExperiment,
  waystoneRegtestSpend,
  type WaystoneRegtestApi,
  type WalletEnv,
} from '../index';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import kat from './fixtures/waystone-regtest-kat.json';

// The answer wallet-api gives for the key of the known-answer vector, written from the vector of the reference
// implementations, not from the package's own code.
function katAnswer(): WalletWaystonePrepare {
  return {
    network: 'regtest',
    blockchain: 'BitcoinRegtest',
    broadcast: false,
    sources: { bip360: { version: '0.13.0', commit: '01b72c1d9261c9c8fef2708387824180c217ee4f' } },
    output: { merkleRoot: kat.merkleRoot, scriptPubKey: kat.scriptPubKey, address: kat.address },
    leaves: kat.leaves.map((leaf) => ({ ...leaf })),
    spend: {
      unsignedTx: kat.unsignedTx,
      inputIndex: 0,
      prevouts: [{ amountSats: 100000, scriptPubKey: kat.scriptPubKey }],
      leafIndex: 0,
      hashType: 0,
      sigHash: kat.sigHash,
    },
    unsupported: [{ part: 'waystoneLeafType', reason: 'server text, not compared' }],
  };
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
          return schnorr.verify(signature, hexToBytes(kat.sigHash), hexToBytes(kat.publicKey))
            ? { valid: true, leafVersion: 192, merkleRoot: kat.merkleRoot }
            : { valid: false, error: 'invalid-signature', leafVersion: 192, merkleRoot: kat.merkleRoot };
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

describe('Waystone regtest spend', () => {
  it('is the known-answer vector of the reference implementations', () => {
    const spend = waystoneRegtestSpend(hexToBytes(kat.publicKey));
    expect(bytesToHex(spend.tree.merkleRoot)).toBe(kat.merkleRoot);
    expect(spend.address).toBe(kat.address);
    expect(bytesToHex(spend.scriptPubKey)).toBe(kat.scriptPubKey);
    expect(bytesToHex(spend.sigHash)).toBe(kat.sigHash);
    expect(spend.tree.leaves.map((leaf) => bytesToHex(leaf.script))).toEqual(kat.leaves.map((leaf) => leaf.script));
  });
});

describe('WaystoneRegtestExperiment', () => {
  it('signs only what it computed itself, checks both witnesses on the device and at wallet-api, and wipes the key', async () => {
    const privateKey = hexToBytes(kat.privateKey);
    const api = mockApi(async () => katAnswer());
    const report = await new WaystoneRegtestExperiment({ api, env: 'dev', randomPrivateKey: () => privateKey }).run();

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
    expect(schnorr.verify(hexToBytes(report.witness[0]), hexToBytes(kat.sigHash), hexToBytes(kat.publicKey))).toBe(
      true,
    );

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
    expect(JSON.stringify(api.waystoneRegtestPrepare.mock.calls)).not.toContain(kat.privateKey);
    expect(JSON.stringify(api.waystoneRegtestVerify.mock.calls)).not.toContain(kat.privateKey);
  });

  it('makes a fresh key from the CSPRNG for every run', async () => {
    const keys: string[] = [];
    const api = mockApi(
      async ({ publicKey }) => {
        keys.push(publicKey);
        const spend = waystoneRegtestSpend(hexToBytes(publicKey));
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
        randomPrivateKey: () => hexToBytes(kat.privateKey),
      });
      expect((await runError(experiment)).code).toBe('waystone-regtest-unavailable');
      expect(api.waystoneRegtestPrepare).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ statusCode: 403, code: 'WalletFeatureDisabled' }, 'waystone-feature-disabled'],
    [{ statusCode: 403, code: 'WaystoneRegtestUnavailable' }, 'waystone-regtest-unavailable'],
    [{ statusCode: 429, code: 'WaystoneRateLimited' }, 'waystone-request-failed'],
    [new Error('network'), 'waystone-request-failed'],
    [undefined, 'waystone-request-failed'],
  ])('maps a failed prepare (%j) to %s and wipes the key', async (failure, expected) => {
    const privateKey = hexToBytes(kat.privateKey);
    const api = mockApi(() => Promise.reject(failure));
    const error = await runError(
      new WaystoneRegtestExperiment({ api, env: 'dev', randomPrivateKey: () => privateKey }),
    );
    expect(error.code).toBe(expected);
    expect(error.cause).toBe(failure);
    expect(privateKey.every((byte) => byte === 0)).toBe(true);
  });

  it('maps a failed verify', async () => {
    const api = mockApi(
      async () => katAnswer(),
      () => Promise.reject({ statusCode: 403, code: 'WalletFeatureDisabled' }),
    );
    const experiment = new WaystoneRegtestExperiment({
      api,
      env: 'dev',
      randomPrivateKey: () => hexToBytes(kat.privateKey),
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
    ['another hash type', (answer: WalletWaystonePrepare) => ({ ...answer, spend: { ...answer.spend, hashType: 1 } })],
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
    ['no answer', () => undefined as unknown as WalletWaystonePrepare],
  ])('signs nothing when wallet-api answers %s', async (_name, change) => {
    const privateKey = hexToBytes(kat.privateKey);
    const api = mockApi(async () => change(katAnswer()));
    const error = await runError(
      new WaystoneRegtestExperiment({ api, env: 'dev', randomPrivateKey: () => privateKey }),
    );
    expect(error.code).toBe('waystone-prepare-mismatch');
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
      randomPrivateKey: () => hexToBytes(kat.privateKey),
    }).run();
    expect(report.device).toEqual({ valid: true });
    expect(report.walletApi).toEqual({ valid: false, error: 'unsupported-script' });
  });
});
