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
import * as waystone from '@dfx.swiss/waystone';
import {
  checkWaystoneTripleInput,
  decodeP2mrAddress,
  loadShrincs,
  p2mrAddress,
  p2mrScriptPubKey,
  parseRawTx,
  serializeRawTx,
  waystoneTripleLeafScript,
  waystoneTripleOutput,
  type RawTx,
  type WaystoneTripleSecretKeys,
} from '@dfx.swiss/waystone';
import { sha256 } from '@noble/hashes/sha2';
// Through the package root, as the app imports them: a missing export fails these tests.
import {
  WAYSTONE_LIVE_MIN_AMOUNT_SATS,
  WAYSTONE_TRIPLE_KEY_TYPE,
  WaystoneLiveWallet,
  waystoneTripleSignedVsize,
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
const KEY_TYPE: WaystoneLiveKeyType = WAYSTONE_TRIPLE_KEY_TYPE;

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
const PAYMENT = { destination: DESTINATION, amountSats: 40_000 };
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

/** The txid of a raw transaction (hex): double SHA-256 without the witnesses, reversed. */
const txidOf = (hex: string) =>
  bytesToHex(sha256(sha256(serializeRawTx(parseRawTx(hexToBytes(hex)), false))).reverse());

/** The wallet over its own fresh keys and a wallet-api stand-in with real prepares. */
async function setup(extra: Partial<WaystoneLiveWalletOptions> = {}) {
  const api = {
    waystoneLiveAddress: jest.fn(async (_request: WalletWaystoneLiveAddressRequest) => registered),
    waystoneLiveFaucet: jest.fn(async () => queued),
    waystoneLiveAccount: jest.fn(async () => account),
    waystoneLivePrepare: jest.fn(async (_request: WalletWaystoneLivePrepareRequest) => prepared),
    waystoneLiveSubmit: jest.fn(async ({ signedTx }: WalletWaystoneLiveSubmitRequest) => {
      submitted.txid = txidOf(signedTx);
      return submitted;
    }),
  } satisfies WaystoneLiveApi;
  const wallet = await WaystoneLiveWallet.open({ api, env: 'dev', regtestEnvs: ['dev'], config: ON, ...extra });
  const { keys, publicKey } = wallet as unknown as { keys: WaystoneTripleSecretKeys; publicKey: Uint8Array };
  const address = wallet.ownAddress;
  const spk = bytesToHex(p2mrScriptPubKey(decodeP2mrAddress(address).merkleRoot));
  const leafScript = bytesToHex(waystoneTripleLeafScript(publicKey));
  const faucetEntry: WaystoneLiveFaucetEntry = {
    id: 'f1',
    status: 'paid',
    txid: '11'.repeat(32),
    blockHash: 'bb'.repeat(32),
    height: 101,
    reason: null,
    createdAt: '2026-12-18T00:00:00.000Z',
    rulesVersion: 3,
  };
  const payment: WaystoneLivePayment = {
    id: 'p0',
    txid: 'dd'.repeat(32),
    status: 'confirmed',
    blockHash: 'ee'.repeat(32),
    height: 103,
    reason: null,
    createdAt: '2026-12-18T00:01:00.000Z',
    rulesVersion: 2,
  };
  const account: WaystoneLiveAccount = {
    rulesVersion: 3,
    address,
    keyType: KEY_TYPE,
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
      rulesVersion: 3,
      prepareId: 'prep-1',
      unsignedTx: bytesToHex(serializeRawTx(tx)),
      prevouts: p.utxos.map((utxo) => ({ amountSats: utxo.amountSats, scriptPubKey: spk })),
      inputs: p.utxos.map((_, index) => ({ index, leafScript, controlBlock: 'c2' })),
      hashType: 1,
      keyVersion: 0x43,
      feeSats: p.feeSats,
      changeSats: p.changeSats,
      expiresAt: '2026-12-18T00:05:00.000Z',
    };
    return { prepared, tx };
  };

  let prepared = build(parts()).prepared;
  const registered: WalletWaystoneLiveAddress = { rulesVersion: 3, address, scriptPubKey: spk, keyType: KEY_TYPE };
  const queued: WaystoneLiveFaucet = { rulesVersion: 3, requestId: 'f2', status: 'queued' };
  const submitted: WaystoneLiveSendResult = {
    rulesVersion: 3,
    paymentId: 'pay-1',
    txid: 'cc'.repeat(32),
    status: 'queued',
  };
  return {
    wallet,
    api,
    account,
    keys,
    publicKey,
    leafScript,
    spk,
    address,
    registered,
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
async function ready() {
  const s = await setup();
  await s.wallet.address();
  return s;
}

describe('WaystoneLiveWallet', () => {
  it('registers its own address and answers address, scriptPubKey, keyType', async () => {
    const s = await setup();
    expect(s.wallet.ownAddress).toBe(waystoneTripleOutput(s.publicKey).address);
    expect(s.wallet.ownAddress.startsWith('bcrt1z')).toBe(true);
    expect(s.wallet.keyType).toBe('secp256k1+secp521r1+shrincs');
    const answer: WaystoneLiveAddress = await s.wallet.address();
    expect(answer).toEqual({ address: s.address, scriptPubKey: s.spk, keyType: KEY_TYPE });
    // Nothing else goes with it: the disposable registration never asks for the stable address's welcome grant.
    expect(s.api.waystoneLiveAddress).toHaveBeenCalledWith({
      rulesVersion: 3,
      keyType: KEY_TYPE,
      publicKey: bytesToHex(s.publicKey),
      address: s.address,
    });
    expect(bytesToHex(s.publicKey)).toMatch(/^43[0-9a-f]{292}$/);
  });

  it.each([
    ['another address', { address: DESTINATION }],
    ['another scriptPubKey', { scriptPubKey: DESTINATION_SPK }],
    ['another key type', { keyType: 'secp256k1+secp521r1' as const }],
  ])('refuses an address answer with %s and stays unregistered', async (_name, change) => {
    const s = await setup();
    s.api.waystoneLiveAddress.mockResolvedValueOnce({ ...s.registered, ...change });
    expect((await failure(() => s.wallet.address())).code).toBe('waystone-live-address-mismatch');
    expect((await failure(() => s.wallet.faucet())).code).toBe('waystone-live-no-address');
  });

  it('registers nothing at a wallet-api of an earlier rules generation, and takes none of its answers', async () => {
    const s = await setup();
    s.api.waystoneLiveAccount.mockResolvedValueOnce({ ...s.account, rulesVersion: undefined });
    expect((await failure(() => s.wallet.address())).code).toBe('waystone-node-unavailable');
    expect(s.api.waystoneLiveAddress).not.toHaveBeenCalled();
    await s.wallet.address();
    s.api.waystoneLiveFaucet.mockResolvedValueOnce({ requestId: 'f2', status: 'queued' });
    expect((await failure(() => s.wallet.faucet())).code).toBe('waystone-node-unavailable');
    s.setPrepared({ ...s.build(s.parts()).prepared, rulesVersion: 2 });
    expect((await failure(() => s.wallet.send(PAYMENT))).code).toBe('waystone-node-unavailable');
    expect(s.api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('refuses faucet and send before address(), without a request', async () => {
    const s = await setup();
    expect((await failure(() => s.wallet.faucet())).code).toBe('waystone-live-no-address');
    expect((await failure(() => s.wallet.send(PAYMENT))).code).toBe('waystone-live-no-address');
    expect(s.api.waystoneLiveFaucet).not.toHaveBeenCalled();
    expect(s.api.waystoneLivePrepare).not.toHaveBeenCalled();
  });

  it('asks the faucet and passes the account through unchanged', async () => {
    const s = await ready();
    await expect(s.wallet.faucet()).resolves.toEqual({ rulesVersion: 3, requestId: 'f2', status: 'queued' });
    await expect(s.wallet.account()).resolves.toBe(s.account);
    expect(s.api.waystoneLiveFaucet).toHaveBeenCalledWith();
    expect(s.api.waystoneLiveAccount).toHaveBeenCalledWith();
  });

  it('signs a checked payment, every witness valid, and submits it', async () => {
    const s = await ready();
    await expect(s.wallet.send(PAYMENT)).resolves.toBe(s.submitted);
    expect(s.api.waystoneLivePrepare).toHaveBeenCalledWith({ rulesVersion: 3, ...PAYMENT });
    const [request] = s.api.waystoneLiveSubmit.mock.calls[0];
    // The disposable submit carries no payment confirmation (only the stable wallet sends one).
    expect(request).toEqual({ prepareId: 'prep-1', signedTx: expect.any(String) });
    const tx = s.signedTx();
    const prevouts = UTXOS.map((utxo) => ({ amount: BigInt(utxo.amountSats), script: hexToBytes(s.spk) }));
    const shrincs = await loadShrincs();
    expect(tx.inputs).toHaveLength(2);
    tx.inputs.forEach((input, index) => {
      expect(input.witness.slice(1).map(bytesToHex)).toEqual([s.leafScript, 'c2']);
      expect(input.witness[0]).toHaveLength(5973);
      expect(input.witness[0][5972]).toBe(0x01);
      expect(checkWaystoneTripleInput(tx, index, prevouts, shrincs)).toMatchObject({ valid: true });
    });
  });

  it('reports a payment as sent only with its own txid, and an open outcome as open', async () => {
    const s = await ready();
    s.api.waystoneLiveSubmit.mockImplementationOnce(async ({ signedTx }) => ({
      paymentId: 'pay-1',
      txid: txidOf(signedTx),
      status: 'queued',
    }));
    await expect(s.wallet.send(PAYMENT)).resolves.toMatchObject({ paymentId: 'pay-1' });
    s.api.waystoneLiveSubmit.mockResolvedValueOnce({ ...s.submitted, txid: 'cc'.repeat(32) });
    expect((await failure(() => s.wallet.send(PAYMENT))).code).toBe('waystone-live-submit-unknown');
    s.api.waystoneLiveSubmit.mockRejectedValueOnce(new ApiException(0, 'Network error: reset'));
    expect((await failure(() => s.wallet.send(PAYMENT))).code).toBe('waystone-live-submit-unknown');
  });

  it('submits nothing when its own witness check refuses a signature', async () => {
    const s = await ready();
    const spy = jest.spyOn(waystone, 'checkWaystoneTripleInput').mockReturnValueOnce({
      valid: false,
      error: 'invalid-signature',
    });
    try {
      expect((await failure(() => s.wallet.send(PAYMENT))).code).toBe('waystone-live-prepare-mismatch');
      expect(spy).toHaveBeenCalled();
      expect(s.api.waystoneLiveSubmit).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('pays the smallest amount without change when the prepare has none', async () => {
    const s = await ready();
    const p = s.parts();
    p.utxos = [{ ...UTXOS[0], amountSats: 2_000 }];
    s.account.utxos = p.utxos;
    p.outputs = [{ script: DESTINATION_SPK, amount: WAYSTONE_LIVE_MIN_AMOUNT_SATS }];
    p.changeSats = 0;
    s.setPrepared(s.build(p).prepared);
    const request = { destination: DESTINATION, amountSats: WAYSTONE_LIVE_MIN_AMOUNT_SATS };
    await expect(s.wallet.send(request)).resolves.toBe(s.submitted);
    expect(s.signedTx().outputs).toHaveLength(1);
  });

  it('accepts the outputs in any order', async () => {
    const s = await ready();
    const p = s.parts();
    p.outputs.reverse();
    s.setPrepared(s.build(p).prepared);
    await expect(s.wallet.send(PAYMENT)).resolves.toBe(s.submitted);
  });

  describe('signs nothing unless the prepare is exactly the payment (waystone-live-prepare-mismatch)', () => {
    type Setup = Awaited<ReturnType<typeof setup>>;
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
      ['another key version', withPrepared((x) => (x.keyVersion = 0x03))],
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
      ['an input revealing another leaf', withPrepared((x) => (x.inputs[0].leafScript = `029000b275${'ac'}`))],
      ['an input with a control block of another leaf version', withPrepared((x) => (x.inputs[0].controlBlock = 'c0'))],
      ['another amount to the destination', withParts((p) => (p.outputs[0].amount = 39_999))],
      ['another destination', withParts((p, s) => (p.outputs[0].script = s.spk))],
      ['an extra output', withParts((p) => p.outputs.push({ script: DESTINATION_SPK, amount: 0 }))],
      ['the change to another script', withParts((p) => (p.outputs[1].script = DESTINATION_SPK))],
      ['change in the transaction but not in the prepare', withParts((p) => (p.changeSats = 0))],
      ['another change amount', withParts((p) => (p.changeSats = 8_999))],
      ['a fee other than the transaction pays', withParts((p) => (p.feeSats = 999))],
      [
        'a fee above twice the signed size',
        (s) => {
          const p = s.parts();
          const fee = 2 * waystoneTripleSignedVsize(s.build(p).tx) + 1;
          p.outputs[1].amount = 10_000 - fee;
          p.changeSats = 10_000 - fee;
          p.feeSats = fee;
          s.setPrepared(s.build(p).prepared);
        },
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
      const s = await ready();
      change(s);
      expect((await failure(() => s.wallet.send(PAYMENT))).code).toBe('waystone-live-prepare-mismatch');
      expect(s.api.waystoneLivePrepare).toHaveBeenCalledTimes(1);
      expect(s.api.waystoneLiveSubmit).not.toHaveBeenCalled();
    });
  });

  it('refuses a destination that is no regtest P2MR address and an amount below 1000 sats, before any request', async () => {
    const s = await ready();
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
    ['WaystonePrepareStale', 'waystone-live-prepare-expired'],
    ['WaystonePrepareUsed', 'waystone-live-prepare-used'],
    ['WaystoneTransactionMismatch', 'waystone-live-submit-refused'],
    ['WaystoneWitnessInvalid', 'waystone-live-submit-refused'],
    ['SessionInvalid', 'waystone-request-failed'],
    [42, 'waystone-request-failed'],
  ] as [unknown, WaystoneLiveErrorCode][])('maps the wallet-api error %s to %s', async (apiCode, walletCode) => {
    const s = await ready();
    const refusal = Object.assign(new Error('refused'), { code: apiCode, statusCode: 409 });
    const runs = {
      waystoneLiveAddress: () => s.wallet.address(),
      waystoneLiveFaucet: () => s.wallet.faucet(),
      waystoneLiveAccount: () => s.wallet.account(),
      waystoneLivePrepare: () => s.wallet.send(PAYMENT),
      waystoneLiveSubmit: () => s.wallet.send(PAYMENT),
    };
    for (const [method, run] of Object.entries(runs) as [keyof typeof runs, () => Promise<unknown>][]) {
      s.api[method].mockRejectedValueOnce(refusal);
      const error = await failure(run);
      expect(error.code).toBe(walletCode);
      expect(error.cause).toBe(refusal);
    }
  });

  it('keeps the ApiException with retryAfter as the cause of waystone-faucet-limited', async () => {
    const s = await ready();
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
    const s = await setup();
    s.api.waystoneLiveAccount.mockRejectedValueOnce(undefined);
    expect((await failure(() => s.wallet.account())).code).toBe('waystone-request-failed');
  });

  it('calls the real WalletApi client and maps its errors', async () => {
    const request = jest.fn().mockRejectedValue(new ApiException(403, 'Off', 'WalletFeatureDisabled'));
    const api = new WalletApi({ request } as unknown as DfxHttpClient);
    const wallet = await WaystoneLiveWallet.open({ api, env: 'stg', regtestEnvs: ['stg'], config: ON });
    expect((await failure(() => wallet.address())).code).toBe('waystone-feature-disabled');
    expect(request.mock.calls[0][0]).toMatchObject({ url: 'wallet/waystone/regtest/live/account', method: 'GET' });
    wallet.dispose();
  });

  describe('disposable keys', () => {
    it('dispose() zeroes all three keys and every later call fails', async () => {
      const s = await ready();
      const secrets = Object.values(s.keys) as Uint8Array[];
      expect(secrets.map((key) => key.length)).toEqual([32, 66, 82]);
      for (const key of secrets) expect(key.some((byte) => byte !== 0)).toBe(true);
      s.wallet.dispose();
      for (const key of secrets) expect(key.every((byte) => byte === 0)).toBe(true);
      for (const run of [
        () => s.wallet.address(),
        () => s.wallet.faucet(),
        () => s.wallet.account(),
        () => s.wallet.send(PAYMENT),
      ]) {
        expect((await failure(run)).code).toBe('waystone-live-disposed');
      }
      expect(s.api.waystoneLiveAddress).toHaveBeenCalledTimes(1);
    });

    it('registers and signs nothing when it is disposed while wallet-api answers', async () => {
      const disposing = async (s: Awaited<ReturnType<typeof setup>>) => {
        s.api.waystoneLiveAccount.mockImplementationOnce(async () => {
          s.wallet.dispose();
          return s.account;
        });
      };
      const fresh = await setup();
      await disposing(fresh);
      expect((await failure(() => fresh.wallet.address())).code).toBe('waystone-live-disposed');
      expect(fresh.api.waystoneLiveAddress).not.toHaveBeenCalled();
      const s = await ready();
      await disposing(s);
      expect((await failure(() => s.wallet.send(PAYMENT))).code).toBe('waystone-live-disposed');
      expect(s.api.waystoneLiveSubmit).not.toHaveBeenCalled();
    });

    it('are fresh for every wallet', async () => {
      const [a, b] = [await setup(), await setup()];
      expect(a.wallet.ownAddress).not.toBe(b.wallet.ownAddress);
      const hex = [a, b].flatMap(({ keys }) => (Object.values(keys) as Uint8Array[]).map(bytesToHex));
      expect(new Set(hex).size).toBe(6);
    });
  });

  describe('refuses before it makes a key', () => {
    const open = (options: Partial<WaystoneLiveWalletOptions>) =>
      failure(() =>
        WaystoneLiveWallet.open({
          api: {} as WaystoneLiveApi,
          env: 'dev',
          regtestEnvs: ['dev'],
          config: ON,
          ...options,
        }),
      );
    let load: jest.SpyInstance;
    beforeEach(() => {
      load = jest.spyOn(waystone, 'loadShrincs');
    });
    afterEach(() => load.mockRestore());

    it.each([
      ['off', { families, features: { waystoneRegtest: false } }],
      ['absent', { families, features: {} }],
      ['without features (older wallet-api)', { families }],
      ['not loaded', undefined],
      ['on, with the Waystone network off', { ...ON, networks: { Waystone: false, BitcoinRegtest: true } }],
      ['on, with a malformed networks table', { ...ON, networks: null as unknown as WalletConfig['networks'] }],
    ] as [string, WalletConfig | undefined][])('while the switch waystoneRegtest is %s', async (_name, config) => {
      expect((await open({ config })).code).toBe('waystone-feature-disabled');
      expect(load).not.toHaveBeenCalled();
    });

    it('on PRD whatever the list says, and where regtest is not listed', async () => {
      expect((await open({ env: 'prd', regtestEnvs: ['prd'] })).code).toBe('waystone-regtest-unavailable');
      expect((await open({ env: 'stg', regtestEnvs: ['dev'] })).code).toBe('waystone-regtest-unavailable');
      expect(load).not.toHaveBeenCalled();
    });

    it('when the SHRINCS module does not load', async () => {
      const refusal = new Error('wasm blocked');
      load.mockRejectedValueOnce(refusal);
      const error = await open({});
      expect(error.code).toBe('waystone-request-failed');
      expect(error.cause).toBe(refusal);
    });
  });
});
