import {
  ApiException,
  type WalletConfig,
  type WalletWaystoneLiveAccount,
  type WalletWaystoneLiveAddress,
  type WalletWaystoneLiveAddressRequest,
  type WalletWaystoneLivePrepare,
  type WalletWaystoneLivePrepareRequest,
  type WalletWaystoneLiveSubmit,
  type WalletWaystoneLiveSubmitRequest,
  type WalletWaystoneWelcomeGrant,
} from '@dfx.swiss/core';
import {
  checkWaystoneDemoInput,
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  parseRawTx,
  serializeRawTx,
  waystoneDemoLeaves,
  type RawTx,
} from '@dfx.swiss/waystone';
// Through the package root, as the app imports them: a missing export fails these tests.
import {
  KeyRing,
  WAYSTONE_DEMO_KEY_TYPES,
  WAYSTONE_SHARED_ENVS,
  WAYSTONE_SHARED_KEY_TYPE,
  WAYSTONE_SHARED_VERSION,
  WaystoneSharedWallet,
  mnemonicFromPrfV1,
  type WalletEnv,
  type WaystoneSharedAddress,
  type WaystoneSharedApi,
  type WaystoneSharedConfirmer,
  type WaystoneSharedErrorCode,
  type WaystoneSharedKeyType,
  type WaystoneSharedPayment,
  type WaystoneSharedSendResult,
  type WaystoneSharedWalletOptions,
} from '../index';
import { rawTxid } from '../waystone/live-core';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import fixture from './fixtures/waystone-shared-v1.json';

const families = { bitcoin: true, spark: false, evm: false };
// The tests set the switch themselves; no shipped value is pinned.
const ON: WalletConfig = { families, features: { waystoneRegtest: true } };
const [VECTOR, OTHER] = fixture.vectors;
const DESTINATION = p2mrAddress(new Uint8Array(32).fill(9), 'regtest');
const DESTINATION_SPK = bytesToHex(p2mrScriptPubKey(new Uint8Array(32).fill(9)));

async function failure(run: () => unknown): Promise<WalletError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return error as WalletError;
  }
  throw new Error('expected a WalletError');
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return (error as WalletError).code;
  }
  throw new Error('expected a WalletError');
}

const ring = (mnemonic: string = VECTOR.mnemonic) => KeyRing.fromMnemonic(mnemonic, { bitcoinNetwork: 'testnet4' });

/** wallet-api stand-in over the identity of `vector`, with real prepares; the submit answers the txid of what it got. */
function setup(extra: Partial<WaystoneSharedWalletOptions> = {}, vector = VECTOR) {
  const keys = ring(vector.mnemonic);
  const spk = vector.scriptPubKey;
  const tree = p2mrTree(waystoneDemoLeaves('secp521r1', hexToBytes(vector.publicKey)));
  const utxos = [
    { txid: '11'.repeat(32), vout: 0, amountSats: 10_000, height: 101, confirmations: 5 },
    { txid: '22'.repeat(32), vout: 1, amountSats: 20_000, height: 102, confirmations: 4 },
  ];
  const account: WalletWaystoneLiveAccount = {
    address: vector.address,
    keyType: 'secp521r1',
    balanceSats: 30_000,
    utxos,
    faucet: { remaining: 0, nextAt: null, requests: [] },
    payments: [],
    node: { status: 'ok', height: 106 },
    explorerUrl: null,
    welcomeGrant: null,
  };
  const build = (outputs: { script: string; amount: number }[], changeSats = 4_000, feeSats = 1_000) => {
    const tx: RawTx = {
      version: 2,
      inputs: utxos.map((utxo) => ({
        txid: hexToBytes(utxo.txid).reverse(),
        vout: utxo.vout,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [],
      })),
      outputs: outputs.map((output) => ({ script: hexToBytes(output.script), amount: BigInt(output.amount) })),
      lockTime: 0,
    };
    const prepared: WalletWaystoneLivePrepare = {
      prepareId: 'prep-1',
      unsignedTx: bytesToHex(serializeRawTx(tx)),
      prevouts: utxos.map((utxo) => ({ amountSats: utxo.amountSats, scriptPubKey: spk })),
      inputs: utxos.map((_, index) => ({
        index,
        leafScript: bytesToHex(tree.leaves[0].script),
        controlBlock: bytesToHex(tree.leaves[0].controlBlock),
      })),
      hashType: 1,
      keyVersion: WAYSTONE_DEMO_KEY_TYPES.secp521r1.flag,
      feeSats: feeSats as 1000,
      changeSats,
      expiresAt: '2026-12-18T00:05:00.000Z',
    };
    return prepared;
  };
  const honest = () =>
    build([
      { script: DESTINATION_SPK, amount: 25_000 },
      { script: spk, amount: 4_000 },
    ]);
  let prepared = honest();
  let submitTxid: ((signedTx: string) => string) | undefined;
  const registered: WalletWaystoneLiveAddress = { address: vector.address, scriptPubKey: spk, keyType: 'secp521r1' };
  const api = {
    waystoneLiveAddress: jest.fn(async (_request: WalletWaystoneLiveAddressRequest) => registered),
    waystoneLiveAccount: jest.fn(async () => account),
    waystoneLivePrepare: jest.fn(async (_request: WalletWaystoneLivePrepareRequest) => prepared),
    waystoneLiveSubmit: jest.fn(
      async (request: WalletWaystoneLiveSubmitRequest): Promise<WalletWaystoneLiveSubmit> => ({
        paymentId: 'pay-1',
        txid: submitTxid ? submitTxid(request.signedTx) : rawTxid(parseRawTx(hexToBytes(request.signedTx))),
        status: 'queued',
      }),
    ),
  } satisfies WaystoneSharedApi;
  const confirmPayment = jest.fn<Promise<void>, [WaystoneSharedPayment]>(async () => undefined);
  const wallet = new WaystoneSharedWallet({ api, keys, env: 'dev', config: ON, confirmPayment, ...extra });
  return {
    wallet,
    api,
    keys,
    account,
    registered,
    confirmPayment,
    build,
    spk,
    setPrepared: (value: WalletWaystoneLivePrepare) => {
      prepared = value;
    },
    setSubmitTxid: (value: (signedTx: string) => string) => {
      submitTxid = value;
    },
  };
}

async function registeredSetup(extra: Partial<WaystoneSharedWalletOptions> = {}) {
  const parts = setup(extra);
  await parts.wallet.address();
  return parts;
}

describe('WaystoneSharedWallet: public surface', () => {
  it('exports the version, the environments and the one key type', () => {
    expect(WAYSTONE_SHARED_VERSION).toBe('waystone-shared/v1');
    expect(WAYSTONE_SHARED_ENVS).toEqual(['dev']);
    expect(Object.isFrozen(WAYSTONE_SHARED_ENVS)).toBe(true);
    const keyType: WaystoneSharedKeyType = WAYSTONE_SHARED_KEY_TYPE;
    expect(keyType).toBe('secp521r1');
    const codes: WaystoneSharedErrorCode[] = ['waystone-shared-locked', 'waystone-shared-unavailable'];
    expect(codes).toHaveLength(2);
    const { wallet } = setup();
    expect(wallet.version).toBe(WAYSTONE_SHARED_VERSION);
    expect(wallet.keyType).toBe('secp521r1');
  });

  it('keeps no key material on the object', () => {
    const { wallet } = setup();
    // Everything of the object except the caller's own options and ring, which it was given.
    const { options: _options, keys: _keys, ...own } = wallet as unknown as Record<string, unknown>;
    const text = JSON.stringify(own, (_key, value) => (value instanceof Uint8Array ? bytesToHex(value) : value));
    expect(text).toContain(VECTOR.publicKey);
    expect(text).not.toContain(VECTOR.secretKey);
    expect(text).not.toContain(VECTOR.seed);
    expect(text).not.toContain(VECTOR.mnemonic);
  });
});

describe('WaystoneSharedWallet: stable identity', () => {
  it('is the known-answer address of the wallet seed', () => {
    for (const vector of fixture.vectors) {
      const { wallet } = setup({}, vector);
      expect(wallet.ownAddress).toBe(vector.address);
    }
  });

  it('stays the same over lock and unlock, a reload and a ring of another Bitcoin network', () => {
    const first = setup().wallet.ownAddress;
    const keys = ring();
    const before = new WaystoneSharedWallet({ ...baseOptions(), keys }).ownAddress;
    keys.wipe(); // the lock
    const unlocked = new WaystoneSharedWallet({ ...baseOptions(), keys: ring() }).ownAddress; // unlock or reload
    const regtestRing = ring().forBitcoinNetwork('regtest', { env: 'dev' });
    const regtest = new WaystoneSharedWallet({ ...baseOptions(), keys: regtestRing }).ownAddress;
    expect(new Set([first, before, unlocked, regtest])).toEqual(new Set([VECTOR.address]));
  });

  it('is recovered by the same passkey on another device (same PRF output, same seed)', () => {
    const prf = new Uint8Array(32).fill(7);
    const onDevice = new WaystoneSharedWallet({ ...baseOptions(), keys: ring(mnemonicFromPrfV1(prf)) });
    const recovered = new WaystoneSharedWallet({ ...baseOptions(), keys: ring(mnemonicFromPrfV1(prf.slice())) });
    expect(recovered.ownAddress).toBe(onDevice.ownAddress);
    const otherPasskey = new WaystoneSharedWallet({
      ...baseOptions(),
      keys: ring(mnemonicFromPrfV1(new Uint8Array(32).fill(8))),
    });
    expect(otherPasskey.ownAddress).not.toBe(onDevice.ownAddress);
  });

  it('differs from wallet to wallet, and from every own Bitcoin address of the ring', () => {
    const one = setup({}, VECTOR).wallet;
    const two = setup({}, OTHER).wallet;
    expect(one.ownAddress).not.toBe(two.ownAddress);
    const regtestRing = ring().forBitcoinNetwork('regtest', { env: 'dev' });
    for (const chain of [0, 1] as const) {
      expect(regtestRing.bitcoinAddress(chain, 0).address).not.toBe(one.ownAddress);
    }
  });
});

describe('WaystoneSharedWallet: gates', () => {
  it.each<[string, Partial<WaystoneSharedWalletOptions>, WaystoneSharedErrorCode]>([
    ['PRD', { env: 'prd' }, 'waystone-shared-unavailable'],
    ['STG', { env: 'stg' }, 'waystone-shared-unavailable'],
    ['LOC', { env: 'loc' }, 'waystone-shared-unavailable'],
    ['an unknown environment', { env: 'test' as WalletEnv }, 'waystone-shared-unavailable'],
    ['no environment', { env: undefined as unknown as WalletEnv }, 'waystone-shared-unavailable'],
    ['DEV without regtest', { regtestEnvs: ['stg'] }, 'waystone-shared-unavailable'],
    ['the switch off', { config: { families, features: { waystoneRegtest: false } } }, 'waystone-feature-disabled'],
    ['no config', { config: undefined }, 'waystone-feature-disabled'],
    ['another key type', { keyType: 'secp256k1+secp521r1' as WaystoneSharedKeyType }, 'waystone-shared-key-type'],
    ['no api', { api: undefined as unknown as WaystoneSharedApi }, 'waystone-request-failed'],
    [
      'no confirmation gate',
      { confirmPayment: undefined as unknown as WaystoneSharedConfirmer },
      'waystone-request-failed',
    ],
    ['no key ring', { keys: undefined as unknown as KeyRing }, 'waystone-shared-locked'],
  ])('refuses %s', (_name, extra, code) => {
    expect(codeOf(() => new WaystoneSharedWallet({ ...baseOptions(), ...extra }))).toBe(code);
  });

  it('refuses missing options and a wiped ring', () => {
    expect(codeOf(() => new WaystoneSharedWallet(undefined as unknown as WaystoneSharedWalletOptions))).toBe(
      'waystone-shared-unavailable',
    );
    const keys = ring();
    keys.wipe();
    expect(codeOf(() => new WaystoneSharedWallet({ ...baseOptions(), keys }))).toBe('waystone-shared-locked');
  });

  it('accepts the key type when it is named', () => {
    expect(new WaystoneSharedWallet({ ...baseOptions(), keyType: 'secp521r1' }).ownAddress).toBe(VECTOR.address);
  });
});

describe('WaystoneSharedWallet: lock', () => {
  it('fails every call once the ring is wiped, and drops the ring', async () => {
    const { wallet, keys, api } = await registeredSetup();
    expect(wallet.locked).toBe(false);
    keys.wipe();
    expect(wallet.locked).toBe(true);
    for (const run of [() => wallet.address(), () => wallet.account(), () => wallet.send(sendRequest())]) {
      expect((await failure(run)).code).toBe('waystone-shared-locked');
    }
    expect(api.waystoneLivePrepare).not.toHaveBeenCalled();
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('fails every call after dispose, and leaves the ring of the wallet intact', async () => {
    const { wallet, keys } = await registeredSetup();
    wallet.dispose();
    expect(wallet.locked).toBe(true);
    expect(keys.wiped).toBe(false);
    expect((await failure(() => wallet.address())).code).toBe('waystone-shared-locked');
  });

  it('signs nothing when the wallet is locked while the user confirms', async () => {
    const parts = await registeredSetup();
    parts.confirmPayment.mockImplementation(async () => parts.keys.wipe());
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-shared-locked');
    expect(parts.api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('signs nothing when the wallet is locked while wallet-api prepares', async () => {
    const parts = await registeredSetup();
    parts.api.waystoneLiveAccount.mockImplementationOnce(async () => {
      parts.keys.wipe();
      return parts.account;
    });
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-shared-locked');
    expect(parts.confirmPayment).not.toHaveBeenCalled();
  });
});

describe('WaystoneSharedWallet: registration', () => {
  it('registers the stable address with stableAddress true and answers the welcome grant', async () => {
    const { wallet, api, registered } = setup();
    const grant: WalletWaystoneWelcomeGrant = {
      status: 'pending',
      amountSats: 10_000,
      address: VECTOR.address,
      txid: null,
      height: null,
      confirmations: null,
      reason: null,
    };
    api.waystoneLiveAddress.mockResolvedValueOnce({ ...registered, welcomeGrant: grant });
    const answer: WaystoneSharedAddress = await wallet.address();
    expect(api.waystoneLiveAddress).toHaveBeenCalledWith({
      keyType: 'secp521r1',
      publicKey: VECTOR.publicKey,
      address: VECTOR.address,
      stableAddress: true,
    });
    expect(answer).toEqual({
      address: VECTOR.address,
      scriptPubKey: VECTOR.scriptPubKey,
      keyType: 'secp521r1',
      welcomeGrant: grant,
    });
  });

  it('answers welcomeGrant null when wallet-api answers null or nothing', async () => {
    const { wallet, api, registered } = setup();
    expect((await wallet.address()).welcomeGrant).toBeNull();
    api.waystoneLiveAddress.mockResolvedValueOnce({ ...registered, welcomeGrant: null });
    expect((await wallet.address()).welcomeGrant).toBeNull();
  });

  it.each<[string, WalletWaystoneLiveAddress | undefined]>([
    ['another address', { address: OTHER.address, scriptPubKey: VECTOR.scriptPubKey, keyType: 'secp521r1' }],
    ['another script', { address: VECTOR.address, scriptPubKey: OTHER.scriptPubKey, keyType: 'secp521r1' }],
    [
      'another key type',
      { address: VECTOR.address, scriptPubKey: VECTOR.scriptPubKey, keyType: 'secp256k1+secp521r1' },
    ],
    ['no answer', undefined],
  ])('refuses an answer with %s', async (_name, answer) => {
    const { wallet, api } = setup();
    api.waystoneLiveAddress.mockResolvedValueOnce(answer as WalletWaystoneLiveAddress);
    expect((await failure(() => wallet.address())).code).toBe('waystone-live-address-mismatch');
    expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-no-address');
  });

  it('maps a refusal of wallet-api', async () => {
    const { wallet, api } = setup();
    const refusal = new ApiException(403, 'off', 'WalletFeatureDisabled');
    api.waystoneLiveAddress.mockRejectedValueOnce(refusal);
    const error = await failure(() => wallet.address());
    expect(error.code).toBe('waystone-feature-disabled');
    expect(error.cause).toBe(refusal);
  });
});

describe('WaystoneSharedWallet: account', () => {
  it('answers the account of the stable address or of none yet', async () => {
    const { wallet, api, account } = setup();
    expect(await wallet.account()).toBe(account);
    const empty = { ...account, address: null, keyType: null };
    api.waystoneLiveAccount.mockResolvedValueOnce(empty);
    expect(await wallet.account()).toBe(empty);
  });

  it('refuses an account that lists another address', async () => {
    const { wallet, api, account } = setup();
    api.waystoneLiveAccount.mockResolvedValueOnce({ ...account, address: OTHER.address });
    expect((await failure(() => wallet.account())).code).toBe('waystone-live-address-mismatch');
  });
});

describe('WaystoneSharedWallet: send', () => {
  it('checks, has the user confirm the txid it signs, signs valid witnesses and submits', async () => {
    const { wallet, api, confirmPayment } = await registeredSetup();
    const result: WaystoneSharedSendResult = await wallet.send(sendRequest());

    expect(api.waystoneLivePrepare).toHaveBeenCalledWith({ destination: DESTINATION, amountSats: 25_000 });
    const signed = parseRawTx(hexToBytes(api.waystoneLiveSubmit.mock.calls[0][0].signedTx));
    const prevouts = signed.inputs.map(() => ({ amount: 0n, script: hexToBytes(VECTOR.scriptPubKey) }));
    prevouts[0].amount = 10_000n;
    prevouts[1].amount = 20_000n;
    signed.inputs.forEach((_, index) => expect(checkWaystoneDemoInput(signed, index, prevouts).valid).toBe(true));
    const txid = rawTxid(signed);

    expect(confirmPayment).toHaveBeenCalledTimes(1);
    expect(confirmPayment).toHaveBeenCalledWith({
      version: 'waystone-shared/v1',
      prepareId: 'prep-1',
      txid,
      from: VECTOR.address,
      destination: DESTINATION,
      amountSats: 25_000,
      feeSats: 1_000,
      changeSats: 4_000,
    });
    expect(confirmPayment.mock.invocationCallOrder[0]).toBeLessThan(api.waystoneLiveSubmit.mock.invocationCallOrder[0]);
    expect(result).toEqual({ paymentId: 'pay-1', txid, status: 'queued', confirmedTxid: txid });
  });

  it('signs nothing when the user refuses', async () => {
    const { wallet, api, confirmPayment } = await registeredSetup();
    const refusal = new Error('cancelled');
    confirmPayment.mockRejectedValueOnce(refusal);
    const error = await failure(() => wallet.send(sendRequest()));
    expect(error.code).toBe('waystone-shared-confirmation-refused');
    expect(error.cause).toBe(refusal);
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('reports another txid of wallet-api as a mismatch, also a missing answer', async () => {
    const parts = await registeredSetup();
    parts.setSubmitTxid(() => 'ff'.repeat(32));
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-shared-txid-mismatch');
    parts.api.waystoneLiveSubmit.mockResolvedValueOnce(undefined as unknown as WalletWaystoneLiveSubmit);
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-shared-txid-mismatch');
  });

  it.each<[string, (parts: ReturnType<typeof setup>) => WalletWaystoneLivePrepare]>([
    [
      'more to the destination than asked',
      (p) =>
        p.build(
          [
            { script: DESTINATION_SPK, amount: 26_000 },
            { script: p.spk, amount: 3_000 },
          ],
          3_000,
        ),
    ],
    [
      'the change to another script',
      (p) =>
        p.build([
          { script: DESTINATION_SPK, amount: 25_000 },
          { script: OTHER.scriptPubKey, amount: 4_000 },
        ]),
    ],
    ['a fee above the limit', (p) => p.build([{ script: DESTINATION_SPK, amount: 25_000 }], 0, 5_000)],
    [
      'another key version',
      (p) => ({
        ...p.build([
          { script: DESTINATION_SPK, amount: 25_000 },
          { script: p.spk, amount: 4_000 },
        ]),
        keyVersion: WAYSTONE_DEMO_KEY_TYPES['secp256k1+secp521r1'].flag,
      }),
    ],
    [
      'an unreadable transaction',
      (p) => ({
        ...p.build([
          { script: DESTINATION_SPK, amount: 25_000 },
          { script: p.spk, amount: 4_000 },
        ]),
        unsignedTx: 'zz',
      }),
    ],
  ])('refuses a prepare with %s and asks no confirmation', async (_name, make) => {
    const parts = setup();
    await parts.wallet.address();
    parts.setPrepared(make(parts));
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-live-prepare-mismatch');
    expect(parts.confirmPayment).not.toHaveBeenCalled();
    expect(parts.api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('refuses a prepare when the account lists another address', async () => {
    const parts = await registeredSetup();
    parts.api.waystoneLiveAccount.mockResolvedValueOnce({ ...parts.account, address: OTHER.address });
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-live-prepare-mismatch');
    expect(parts.confirmPayment).not.toHaveBeenCalled();
  });

  it('refuses an invalid destination or amount before wallet-api is asked', async () => {
    const { wallet, api } = await registeredSetup();
    const mainnet = p2mrAddress(new Uint8Array(32).fill(9), 'testnet4');
    for (const destination of ['bcrt1qnotp2mr', mainnet]) {
      expect((await failure(() => wallet.send({ destination, amountSats: 25_000 }))).code).toBe(
        'waystone-live-destination-invalid',
      );
    }
    for (const amountSats of [999, 1.5, Number.NaN]) {
      expect((await failure(() => wallet.send({ destination: DESTINATION, amountSats }))).code).toBe(
        'waystone-live-amount-invalid',
      );
    }
    expect(api.waystoneLivePrepare).not.toHaveBeenCalled();
  });

  it('refuses a send before the address is registered', async () => {
    const { wallet, api } = setup();
    expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-no-address');
    expect(api.waystoneLivePrepare).not.toHaveBeenCalled();
  });

  it('maps a refusal of the submit', async () => {
    const { wallet, api } = await registeredSetup();
    api.waystoneLiveSubmit.mockRejectedValueOnce(new ApiException(400, 'bad', 'WaystoneWitnessInvalid'));
    expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-submit-refused');
  });

  it('runs the same for a password session: the ring of the stored seed is the same ring', async () => {
    // A password wallet opens the stored 12 words into a KeyRing exactly as a PRF wallet derives them.
    const password = new WaystoneSharedWallet({ ...baseOptions(), keys: ring(VECTOR.mnemonic) });
    expect(password.ownAddress).toBe(setup().wallet.ownAddress);
  });
});

function baseOptions(): WaystoneSharedWalletOptions {
  return {
    api: {
      waystoneLiveAddress: jest.fn(),
      waystoneLiveAccount: jest.fn(),
      waystoneLivePrepare: jest.fn(),
      waystoneLiveSubmit: jest.fn(),
    },
    keys: ring(),
    env: 'dev',
    config: ON,
    confirmPayment: async () => undefined,
  };
}

function sendRequest() {
  return { destination: DESTINATION, amountSats: 25_000 };
}
