import {
  ApiException,
  WalletApi,
  type DfxHttpClient,
  type WalletConfig,
  type WalletWaystoneLiveAddress,
  type WalletWaystoneLiveAddressRequest,
  type WalletWaystoneLivePrepare,
  type WalletWaystoneLivePrepareRequest,
  type WalletWaystoneLiveSubmitRequest,
} from '@dfx.swiss/core';
import {
  checkWaystoneDemoInput,
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  p521DemoRandomSecretKey,
  parseRawTx,
  serializeRawTx,
  waystoneDemoLeaves,
  waystoneDemoPublicKey,
  type RawTx,
} from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
// Through the package root, as the app imports them: a missing export fails these tests.
import {
  WAYSTONE_DEMO_KEY_TYPES,
  WAYSTONE_LIVE_MAX_FEE_SATS,
  WAYSTONE_LIVE_MIN_AMOUNT_SATS,
  WaystoneLiveWallet,
  type WaystoneLiveAccount,
  type WaystoneLiveAddress,
  type WaystoneLiveApi,
  type WaystoneLiveErrorCode,
  type WaystoneLiveFaucet,
  type WaystoneLiveFaucetEntry,
  type WaystoneLiveKeyType,
  type WaystoneLivePayment,
  type WaystoneLiveSendResult,
  type WaystoneLiveUtxo,
  type WaystoneLiveWalletOptions,
} from '../index';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

const families = { bitcoin: true, spark: false, evm: false };
// The tests set the switch themselves; no shipped value is pinned.
const ON: WalletConfig = { families, features: { waystoneRegtest: true } };
const KEY_TYPES = Object.keys(WAYSTONE_DEMO_KEY_TYPES) as WaystoneLiveKeyType[];

async function failure(run: () => unknown): Promise<WalletError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return error as WalletError;
  }
  throw new Error('expected a WalletError');
}

const DESTINATION = p2mrAddress(new Uint8Array(32).fill(9), 'regtest');
const DESTINATION_SPK = bytesToHex(p2mrScriptPubKey(new Uint8Array(32).fill(9)));
const UTXOS: WaystoneLiveUtxo[] = [
  { txid: '11'.repeat(32), vout: 0, amountSats: 30_000, height: 101, confirmations: 5 },
  { txid: '22'.repeat(32), vout: 1, amountSats: 20_000, height: 102, confirmations: 4 },
];

interface PrepareParts {
  utxos: WaystoneLiveUtxo[];
  outputs: { script: string; amount: number }[];
  changeSats: number;
  feeSats: number;
}

/** A disposable key pair of the test, the wallet over it and a wallet-api stand-in with real prepares. */
function setup(keyType: WaystoneLiveKeyType, extra: Partial<WaystoneLiveWalletOptions> = {}) {
  const k1 = schnorr.utils.randomPrivateKey();
  const p521 = p521DemoRandomSecretKey();
  const keys = {
    keyType,
    secp256k1SecretKey: keyType === 'secp521r1' ? new Uint8Array(0) : k1,
    secp521r1SecretKey: p521,
  };
  const publicKey = waystoneDemoPublicKey(keys);
  const tree = p2mrTree(waystoneDemoLeaves(keyType, publicKey));
  const spk = bytesToHex(p2mrScriptPubKey(tree.merkleRoot));
  const address = p2mrAddress(tree.merkleRoot, 'regtest');
  const flag = WAYSTONE_DEMO_KEY_TYPES[keyType].flag;
  const faucetEntry: WaystoneLiveFaucetEntry = {
    id: 'f1',
    status: 'paid',
    txid: '11'.repeat(32),
    blockHash: 'bb'.repeat(32),
    height: 101,
    reason: null,
    createdAt: '2026-12-18T00:00:00.000Z',
  };
  const payment: WaystoneLivePayment = {
    id: 'p0',
    txid: 'dd'.repeat(32),
    status: 'confirmed',
    blockHash: 'ee'.repeat(32),
    height: 103,
    reason: null,
    createdAt: '2026-12-18T00:01:00.000Z',
  };
  const account: WaystoneLiveAccount = {
    address,
    keyType,
    balanceSats: 50_000,
    utxos: UTXOS.map((utxo) => ({ ...utxo })),
    faucet: { remaining: 2, nextAt: null, requests: [faucetEntry] },
    payments: [payment],
    node: { status: 'ok', height: 106 },
    explorerUrl: null,
  };

  const parts = (): PrepareParts => ({
    utxos: UTXOS,
    outputs: [
      { script: DESTINATION_SPK, amount: 40_000 },
      { script: spk, amount: 9_000 },
    ],
    changeSats: 9_000,
    feeSats: 1_000,
  });
  const build = (p: PrepareParts): { prepared: WalletWaystoneLivePrepare; tx: RawTx } => {
    const tx: RawTx = {
      version: 2,
      inputs: p.utxos.map((utxo) => ({
        txid: hexToBytes(utxo.txid).reverse(),
        vout: utxo.vout,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [],
      })),
      outputs: p.outputs.map((output) => ({ script: hexToBytes(output.script), amount: BigInt(output.amount) })),
      lockTime: 0,
    };
    const prepared: WalletWaystoneLivePrepare = {
      prepareId: 'prep-1',
      unsignedTx: bytesToHex(serializeRawTx(tx)),
      prevouts: p.utxos.map((utxo) => ({ amountSats: utxo.amountSats, scriptPubKey: spk })),
      inputs: p.utxos.map((_, index) => ({
        index,
        leafScript: bytesToHex(tree.leaves[0].script),
        controlBlock: bytesToHex(tree.leaves[0].controlBlock),
      })),
      hashType: 1,
      keyVersion: flag,
      feeSats: p.feeSats,
      changeSats: p.changeSats,
      expiresAt: '2026-12-18T00:05:00.000Z',
    };
    return { prepared, tx };
  };

  let prepared = build(parts()).prepared;
  const registered: WalletWaystoneLiveAddress = { address, scriptPubKey: spk, keyType };
  const queued: WaystoneLiveFaucet = { requestId: 'f2', status: 'queued' };
  const submitted: WaystoneLiveSendResult = { paymentId: 'pay-1', txid: 'cc'.repeat(32), status: 'queued' };
  const api = {
    waystoneLiveAddress: jest.fn(async (_request: WalletWaystoneLiveAddressRequest) => registered),
    waystoneLiveFaucet: jest.fn(async () => queued),
    waystoneLiveAccount: jest.fn(async () => account),
    waystoneLivePrepare: jest.fn(async (_request: WalletWaystoneLivePrepareRequest) => prepared),
    waystoneLiveSubmit: jest.fn(async (_request: WalletWaystoneLiveSubmitRequest) => submitted),
  } satisfies WaystoneLiveApi;
  const wallet = new WaystoneLiveWallet({
    api,
    env: 'dev',
    regtestEnvs: ['dev'],
    config: ON,
    keyType,
    randomSecp256k1Key: () => k1,
    randomSecp521r1Key: () => p521,
    ...extra,
  });
  return {
    wallet,
    api,
    account,
    k1,
    p521,
    publicKey,
    tree,
    spk,
    address,
    registered,
    queued,
    parts,
    build,
    submitted,
    setPrepared: (value: WalletWaystoneLivePrepare) => {
      prepared = value;
    },
    signedTx: () => parseRawTx(hexToBytes(api.waystoneLiveSubmit.mock.calls[0][0].signedTx)),
  };
}

/** `setup` with the address registered, as every faucet and send needs it. */
async function ready(keyType: WaystoneLiveKeyType) {
  const s = setup(keyType);
  await s.wallet.address();
  return s;
}

describe('WaystoneLiveWallet', () => {
  it.each(KEY_TYPES)('registers its own address for %s and answers address, scriptPubKey, keyType', async (keyType) => {
    const s = setup(keyType);
    expect(s.wallet.ownAddress).toBe(s.address);
    expect(s.wallet.ownAddress.startsWith('bcrt1z')).toBe(true);
    expect(s.wallet.keyType).toBe(keyType);
    const answer: WaystoneLiveAddress = await s.wallet.address();
    expect(answer).toEqual({ address: s.address, scriptPubKey: s.spk, keyType });
    expect(s.api.waystoneLiveAddress).toHaveBeenCalledWith({
      keyType,
      publicKey: bytesToHex(s.publicKey),
      address: s.address,
    });
    // The ephemeral registration never asks for the stable address's welcome grant (wallet-api `stableAddress`).
    expect(Object.keys(s.api.waystoneLiveAddress.mock.calls[0][0]).sort()).toEqual(['address', 'keyType', 'publicKey']);
    // Leaf 0 is the demo leaf, leaf 1 the same script after `144 OP_CHECKSEQUENCEVERIFY OP_DROP`, both 0xc2.
    expect(s.tree.leaves.map((leaf) => leaf.leafVersion)).toEqual([0xc2, 0xc2]);
    expect(bytesToHex(s.tree.leaves[1].script)).toBe(`029000b275${bytesToHex(s.tree.leaves[0].script)}`);
  });

  it.each([
    ['another address', (a: WalletWaystoneLiveAddress) => ({ ...a, address: DESTINATION })],
    ['another scriptPubKey', (a: WalletWaystoneLiveAddress) => ({ ...a, scriptPubKey: DESTINATION_SPK })],
    ['another key type', (a: WalletWaystoneLiveAddress) => ({ ...a, keyType: 'secp256k1+secp521r1' as const })],
    ['no answer', () => undefined as unknown as WalletWaystoneLiveAddress],
  ])('refuses an address answer with %s and stays unregistered', async (_name, change) => {
    const s = setup('secp521r1');
    s.api.waystoneLiveAddress.mockResolvedValueOnce(change(s.registered));
    expect((await failure(() => s.wallet.address())).code).toBe('waystone-live-address-mismatch');
    expect((await failure(() => s.wallet.faucet())).code).toBe('waystone-live-no-address');
  });

  it('refuses faucet and send before address(), without a request', async () => {
    const s = setup('secp521r1');
    expect((await failure(() => s.wallet.faucet())).code).toBe('waystone-live-no-address');
    expect((await failure(() => s.wallet.send({ destination: DESTINATION, amountSats: 40_000 }))).code).toBe(
      'waystone-live-no-address',
    );
    expect(s.api.waystoneLiveFaucet).not.toHaveBeenCalled();
    expect(s.api.waystoneLivePrepare).not.toHaveBeenCalled();
  });

  it('asks the faucet and passes the account through unchanged', async () => {
    const s = await ready('secp521r1');
    await expect(s.wallet.faucet()).resolves.toEqual({ requestId: 'f2', status: 'queued' });
    await expect(s.wallet.account()).resolves.toBe(s.account);
    expect(s.api.waystoneLiveFaucet).toHaveBeenCalledWith();
    expect(s.api.waystoneLiveAccount).toHaveBeenCalledWith();
  });

  it.each(KEY_TYPES)('signs a checked payment with %s, every witness valid, and submits it', async (keyType) => {
    const s = await ready(keyType);
    await expect(s.wallet.send({ destination: DESTINATION, amountSats: 40_000 })).resolves.toEqual({
      paymentId: 'pay-1',
      txid: 'cc'.repeat(32),
      status: 'queued',
    });
    expect(s.api.waystoneLivePrepare).toHaveBeenCalledWith({ destination: DESTINATION, amountSats: 40_000 });
    const [request] = s.api.waystoneLiveSubmit.mock.calls[0];
    expect(request.prepareId).toBe('prep-1');
    // The ephemeral submit carries no payment confirmation (only the stable wallet sends one).
    expect(Object.keys(request).sort()).toEqual(['prepareId', 'signedTx']);
    const tx = s.signedTx();
    const prevouts = UTXOS.map((utxo) => ({ amount: BigInt(utxo.amountSats), script: hexToBytes(s.spk) }));
    expect(tx.inputs).toHaveLength(2);
    tx.inputs.forEach((input, index) => {
      expect(input.witness.slice(1).map(bytesToHex)).toEqual([
        bytesToHex(s.tree.leaves[0].script),
        bytesToHex(s.tree.leaves[0].controlBlock),
      ]);
      expect(input.witness[0]).toHaveLength(WAYSTONE_DEMO_KEY_TYPES[keyType].signatureBytes + 1);
      expect(input.witness[0][input.witness[0].length - 1]).toBe(0x01);
      expect(checkWaystoneDemoInput(tx, index, prevouts)).toMatchObject({ valid: true, leafVersion: 0xc2 });
    });
  });

  it('pays the smallest amount without change when the prepare has none', async () => {
    const s = await ready('secp521r1');
    const p = s.parts();
    p.utxos = [{ ...UTXOS[0], amountSats: 2_000 }];
    s.account.utxos = p.utxos;
    p.outputs = [{ script: DESTINATION_SPK, amount: WAYSTONE_LIVE_MIN_AMOUNT_SATS }];
    p.changeSats = 0;
    s.setPrepared(s.build(p).prepared);
    await expect(s.wallet.send({ destination: DESTINATION, amountSats: WAYSTONE_LIVE_MIN_AMOUNT_SATS })).resolves.toBe(
      s.submitted,
    );
    expect(s.signedTx().outputs).toHaveLength(1);
  });

  it('accepts the outputs in any order', async () => {
    const s = await ready('secp521r1');
    const p = s.parts();
    p.outputs.reverse();
    s.setPrepared(s.build(p).prepared);
    await expect(s.wallet.send({ destination: DESTINATION, amountSats: 40_000 })).resolves.toBe(s.submitted);
  });

  describe('signs nothing unless the prepare is exactly the payment (waystone-live-prepare-mismatch)', () => {
    type Setup = ReturnType<typeof setup>;
    type Change = (s: Setup) => void;
    const withParts = (edit: (p: PrepareParts, s: Setup) => void) => (s: Setup) => {
      const p = s.parts();
      edit(p, s);
      s.setPrepared(s.build(p).prepared);
    };
    const withPrepared = (edit: (x: WalletWaystoneLivePrepare, s: Setup) => void) => (s: Setup) => {
      const { prepared } = s.build(s.parts());
      edit(prepared, s);
      s.setPrepared(prepared);
    };
    const withTx = (edit: (tx: RawTx) => void) => (s: Setup) => {
      const { prepared, tx } = s.build(s.parts());
      edit(tx);
      prepared.unsignedTx = bytesToHex(serializeRawTx(tx));
      s.setPrepared(prepared);
    };
    const cases: [string, Change][] = [
      [
        'the account names another address',
        (s) => {
          s.account.address = DESTINATION;
        },
      ],
      ['another hash type', withPrepared((x) => ((x as { hashType: number }).hashType = 0))],
      ['another key version', withPrepared((x) => (x.keyVersion = 0xa5))],
      ['a transaction that does not parse', withPrepared((x) => (x.unsignedTx = 'zz'))],
      ['a prevout missing', withPrepared((x) => x.prevouts.pop())],
      ['an input control missing', withPrepared((x) => x.inputs.pop())],
      [
        'a coin the account does not list',
        (s) => {
          s.account.utxos = s.account.utxos.slice(1);
        },
      ],
      [
        'a coin of the account at another index',
        (s) => {
          s.account.utxos = s.account.utxos.map((utxo) => ({ ...utxo, vout: utxo.vout + 5 }));
        },
      ],
      [
        'the same coin twice',
        withParts((p) => {
          p.utxos = [UTXOS[0], UTXOS[0], UTXOS[1]];
          p.changeSats = 39_000;
          p.outputs = [
            { script: DESTINATION_SPK, amount: 40_000 },
            { script: p.outputs[1].script, amount: 39_000 },
          ];
        }),
      ],
      ['an input with a scriptSig', withTx((tx) => (tx.inputs[1].scriptSig = Uint8Array.of(0x51)))],
      ['a prevout of another amount', withPrepared((x) => (x.prevouts[0].amountSats += 1))],
      ['a prevout of another script', withPrepared((x) => (x.prevouts[1].scriptPubKey = DESTINATION_SPK))],
      ['an input control at another index', withPrepared((x) => (x.inputs[1].index = 0))],
      [
        'an input revealing leaf 1',
        withPrepared((x, s) => (x.inputs[0].leafScript = bytesToHex(s.tree.leaves[1].script))),
      ],
      [
        'an input with the control block of leaf 1',
        withPrepared((x, s) => (x.inputs[0].controlBlock = bytesToHex(s.tree.leaves[1].controlBlock))),
      ],
      ['another amount to the destination', withParts((p) => (p.outputs[0].amount = 39_999))],
      ['another destination', withParts((p, s) => (p.outputs[0].script = s.spk))],
      ['an extra output', withParts((p) => p.outputs.push({ script: DESTINATION_SPK, amount: 0 }))],
      ['the change to another script', withParts((p) => (p.outputs[1].script = DESTINATION_SPK))],
      ['change in the transaction but not in the prepare', withParts((p) => (p.changeSats = 0))],
      ['another change amount', withParts((p) => (p.changeSats = 8_999))],
      ['a fee other than the transaction pays', withParts((p) => (p.feeSats = 999))],
      [
        'a fee above the most allowed',
        withParts((p) => {
          p.outputs[1].amount = 8_000;
          p.changeSats = 8_000;
          p.feeSats = WAYSTONE_LIVE_MAX_FEE_SATS + 1_000;
        }),
      ],
      [
        'outputs above the inputs (negative fee)',
        withParts((p) => {
          p.outputs[1].amount = 11_000;
          p.changeSats = 11_000;
          p.feeSats = -1_000;
        }),
      ],
      ['a malformed answer', withPrepared((x) => ((x as { prevouts?: unknown }).prevouts = undefined))],
    ];

    it.each(cases)('%s', async (_name, change) => {
      const s = await ready('secp256k1+secp521r1');
      change(s);
      const error = await failure(() => s.wallet.send({ destination: DESTINATION, amountSats: 40_000 }));
      expect(error.code).toBe('waystone-live-prepare-mismatch');
      expect(s.api.waystoneLivePrepare).toHaveBeenCalledTimes(1);
      expect(s.api.waystoneLiveSubmit).not.toHaveBeenCalled();
    });
  });

  it('refuses a destination that is no regtest P2MR address and an amount below 1000 sats, before any request', async () => {
    const s = await ready('secp521r1');
    for (const destination of [
      'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
      p2mrAddress(new Uint8Array(32), 'mainnet'),
      p2mrAddress(new Uint8Array(32), 'testnet4'),
      'not an address',
    ]) {
      const error = await failure(() => s.wallet.send({ destination, amountSats: 1_000 }));
      expect(error.code).toBe('waystone-live-destination-invalid');
    }
    for (const amountSats of [999, 0, -1, 1_000.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await failure(() => s.wallet.send({ destination: DESTINATION, amountSats }))).code).toBe(
        'waystone-live-amount-invalid',
      );
    }
    expect(s.api.waystoneLivePrepare).not.toHaveBeenCalled();
  });

  it.each([
    ['WalletFeatureDisabled', 'waystone-feature-disabled'],
    ['WaystoneRegtestUnavailable', 'waystone-regtest-unavailable'],
    ['WaystoneNodeUnavailable', 'waystone-node-unavailable'],
    ['WaystoneFaucetLimited', 'waystone-faucet-limited'],
    ['WaystoneAddressMismatch', 'waystone-live-address-mismatch'],
    ['WaystoneAddressMissing', 'waystone-live-no-address'],
    ['WaystoneAmountInvalid', 'waystone-live-amount-invalid'],
    ['WaystonePrepareNotFound', 'waystone-live-prepare-expired'],
    ['WaystoneDestinationInvalid', 'waystone-live-destination-invalid'],
    ['WaystoneInsufficientFunds', 'waystone-live-insufficient-funds'],
    ['WaystoneUtxoLocked', 'waystone-live-utxo-locked'],
    ['WaystonePrepareExpired', 'waystone-live-prepare-expired'],
    ['WaystonePrepareUsed', 'waystone-live-prepare-used'],
    ['WaystoneTransactionMismatch', 'waystone-live-submit-refused'],
    ['WaystoneWitnessInvalid', 'waystone-live-submit-refused'],
    ['SessionInvalid', 'waystone-request-failed'],
    [42, 'waystone-request-failed'],
  ] as [unknown, WaystoneLiveErrorCode][])('maps the wallet-api error %s to %s', async (apiCode, walletCode) => {
    const s = await ready('secp521r1');
    const refusal = Object.assign(new Error('refused'), { code: apiCode });
    for (const method of [
      'waystoneLiveAddress',
      'waystoneLiveFaucet',
      'waystoneLiveAccount',
      'waystoneLivePrepare',
      'waystoneLiveSubmit',
    ] as const) {
      s.api[method].mockRejectedValueOnce(refusal);
    }
    for (const run of [
      () => s.wallet.address(),
      () => s.wallet.faucet(),
      () => s.wallet.account(),
      () => s.wallet.send({ destination: DESTINATION, amountSats: 40_000 }),
      () => s.wallet.send({ destination: DESTINATION, amountSats: 40_000 }),
    ]) {
      const error = await failure(run);
      expect(error.code).toBe(walletCode);
      expect(error.cause).toBe(refusal);
    }
  });

  it('keeps the ApiException with retryAfter as the cause of waystone-faucet-limited', async () => {
    const s = await ready('secp521r1');
    const none = undefined;
    const limited = new ApiException(
      429,
      'Too many',
      'WaystoneFaucetLimited',
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      600,
    );
    s.api.waystoneLiveFaucet.mockRejectedValueOnce(limited);
    const error = await failure(() => s.wallet.faucet());
    expect(error.code).toBe('waystone-faucet-limited');
    expect(error.cause).toBe(limited);
    expect((error.cause as ApiException).retryAfter).toBe(600);
  });

  it('maps a refusal without a body to waystone-request-failed', async () => {
    const s = setup('secp521r1');
    s.api.waystoneLiveAccount.mockRejectedValueOnce(undefined);
    expect((await failure(() => s.wallet.account())).code).toBe('waystone-request-failed');
  });

  it('calls the real WalletApi client and maps its errors', async () => {
    const request = jest.fn().mockRejectedValue(new ApiException(403, 'Off', 'WalletFeatureDisabled'));
    const api = new WalletApi({ request } as unknown as DfxHttpClient);
    const wallet = new WaystoneLiveWallet({ api, env: 'stg', regtestEnvs: ['stg'], config: ON, keyType: 'secp521r1' });
    expect((await failure(() => wallet.address())).code).toBe('waystone-feature-disabled');
    expect(request.mock.calls[0][0]).toMatchObject({ url: 'wallet/waystone/regtest/live/address', method: 'POST' });
    wallet.dispose();
  });

  describe('disposable keys', () => {
    it.each(KEY_TYPES)('dispose() zeroes the %s keys and every later call fails', async (keyType) => {
      const s = await ready(keyType);
      s.wallet.dispose();
      expect(s.p521.every((byte) => byte === 0)).toBe(true);
      if (keyType !== 'secp521r1') expect(s.k1.every((byte) => byte === 0)).toBe(true);
      for (const run of [
        () => s.wallet.address(),
        () => s.wallet.faucet(),
        () => s.wallet.account(),
        () => s.wallet.send({ destination: DESTINATION, amountSats: 40_000 }),
      ]) {
        expect((await failure(run)).code).toBe('waystone-live-disposed');
      }
      expect(s.api.waystoneLiveAddress).toHaveBeenCalledTimes(1);
    });

    it('signs nothing when it is disposed while the prepare is on its way', async () => {
      const s = await ready('secp521r1');
      s.api.waystoneLiveAccount.mockImplementationOnce(async () => {
        s.wallet.dispose();
        return s.account;
      });
      expect((await failure(() => s.wallet.send({ destination: DESTINATION, amountSats: 40_000 }))).code).toBe(
        'waystone-live-disposed',
      );
      expect(s.api.waystoneLiveSubmit).not.toHaveBeenCalled();
    });

    it('makes no secp256k1 key for secp521r1 and fresh CSPRNG keys by default', () => {
      const make = jest.fn(() => schnorr.utils.randomPrivateKey());
      const s = setup('secp521r1', { randomSecp256k1Key: make });
      expect(make).not.toHaveBeenCalled();
      const api = s.api;
      const a = new WaystoneLiveWallet({ api, env: 'loc', config: ON, keyType: 'secp256k1+secp521r1' });
      const b = new WaystoneLiveWallet({ api, env: 'loc', config: ON, keyType: 'secp256k1+secp521r1' });
      expect(a.ownAddress).not.toBe(b.ownAddress);
      a.dispose();
      b.dispose();
    });

    it('zeroes the keys and refuses when a key source gives no usable key', () => {
      const p521 = p521DemoRandomSecretKey();
      const error = (() => {
        try {
          new WaystoneLiveWallet({
            api: setup('secp521r1').api,
            env: 'dev',
            regtestEnvs: ['dev'],
            config: ON,
            keyType: 'secp256k1+secp521r1',
            randomSecp256k1Key: () => new Uint8Array(31).fill(1),
            randomSecp521r1Key: () => p521,
          });
        } catch (caught) {
          return caught as WalletError;
        }
        throw new Error('expected a refusal');
      })();
      expect(error).toBeInstanceOf(WalletError);
      expect(error.code).toBe('waystone-request-failed');
      expect(error.cause).toBeDefined();
      expect(p521.every((byte) => byte === 0)).toBe(true);
    });
  });

  describe('refuses before it makes a key', () => {
    const make = () => jest.fn(() => new Uint8Array(66).fill(1));
    const refusal = (options: WaystoneLiveWalletOptions): string | undefined => {
      try {
        new WaystoneLiveWallet(options);
      } catch (error) {
        expect(error).toBeInstanceOf(WalletError);
        return (error as WalletError).code;
      }
      return undefined;
    };

    it.each([
      ['off', { families, features: { waystoneRegtest: false } }],
      ['absent', { families, features: {} }],
      ['without features (older wallet-api)', { families }],
      ['not loaded', undefined],
      ['on, with the Waystone network off', { ...ON, networks: { Waystone: false, BitcoinRegtest: true } }],
      ['on, with a malformed networks table', { ...ON, networks: null as unknown as WalletConfig['networks'] }],
    ] as [string, WalletConfig | undefined][])('while the switch waystoneRegtest is %s', (_name, config) => {
      const random = make();
      expect(
        refusal({
          api: {} as WaystoneLiveApi,
          env: 'dev',
          regtestEnvs: ['dev'],
          config,
          keyType: 'secp521r1',
          randomSecp521r1Key: random,
        }),
      ).toBe('waystone-feature-disabled');
      expect(random).not.toHaveBeenCalled();
    });

    it('on PRD whatever the list says, and where regtest is not listed', () => {
      const random = make();
      const options = {
        api: {} as WaystoneLiveApi,
        config: ON,
        keyType: 'secp521r1' as const,
        randomSecp521r1Key: random,
      };
      expect(refusal({ ...options, env: 'prd', regtestEnvs: ['prd'] })).toBe('waystone-regtest-unavailable');
      expect(refusal({ ...options, env: 'stg', regtestEnvs: ['dev'] })).toBe('waystone-regtest-unavailable');
      expect(random).not.toHaveBeenCalled();
    });

    it('for a key type the demo does not have', () => {
      const random = make();
      expect(
        refusal({
          api: {} as WaystoneLiveApi,
          env: 'dev',
          regtestEnvs: ['dev'],
          config: ON,
          keyType: 'shrincs' as WaystoneLiveKeyType,
          randomSecp521r1Key: random,
        }),
      ).toBe('waystone-request-failed');
      expect(random).not.toHaveBeenCalled();
    });
  });
});
