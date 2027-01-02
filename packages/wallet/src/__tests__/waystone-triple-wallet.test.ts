import {
  ApiException,
  type WalletConfig,
  type WalletTransactionConfirmation,
  type WalletEmailTransactionConfirmation,
  type WalletWaystoneLiveAccount,
  type WalletWaystoneLiveAddress,
  type WalletWaystoneLiveAddressRequest,
  type WalletWaystoneLiveMode,
  type WalletWaystoneLivePrepare,
  type WalletWaystoneLivePrepareRequest,
  type WalletWaystoneLiveSubmit,
  type WalletWaystoneLiveSubmitRequest,
  type WalletWaystoneWelcomeGrant,
} from '@dfx.swiss/core';
import * as waystone from '@dfx.swiss/waystone';
import {
  checkWaystoneTripleInput,
  loadShrincs,
  p2mrAddress,
  p2mrScriptPubKey,
  parseRawTx,
  serializeRawTx,
  type RawTx,
} from '@dfx.swiss/waystone';
import { createHash } from 'crypto';
// Through the package root, as the app imports them: a missing export fails these tests.
import {
  ChainRegistry,
  KeyRing,
  PasswordWallet,
  WAYSTONE_RULES_VERSION,
  WAYSTONE_SPECS,
  WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN,
  WAYSTONE_TRIPLE_ENVS,
  WAYSTONE_TRIPLE_KEY_TYPE,
  WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB,
  WAYSTONE_TRIPLE_VERSION,
  WaystoneLiveWallet,
  WaystoneRegtestExperiment,
  WaystoneTripleWallet,
  checkSparkNetwork,
  isRegtestAllowed,
  mnemonicFromPrfV1,
  waystoneTripleSignedVsize,
  type WalletEnv,
  type WaystoneLiveApi,
  type WaystoneRegtestApi,
  type WaystoneTripleAddress,
  type WaystoneTripleApi,
  type WaystoneTripleConfirmer,
  type WaystoneTripleErrorCode,
  type WaystoneTripleKeyType,
  type WaystoneTriplePayment,
  type WaystoneTripleSendResult,
  type WaystoneTripleWalletOptions,
} from '../index';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import fixture from './fixtures/waystone-triple-v2.json';
import { FakeWalletServer } from './helpers/fake-wallet-server';
import { httpError } from './helpers/http-error';
import { remember } from './helpers/remember';

// A SHRINCS signature takes a third of a second and depends on nothing but its input: the keys, the payment and the two
// signatures before it. With a fixed auxiliary randomness for those two, the same payment of the same account, which
// almost every send here signs, computes it once. Every check of a signature still runs; the tests of
// WaystoneLiveWallet sign with fresh randomness through the same code.
const signInput = waystone.signWaystoneTripleInput;
beforeAll(async () => {
  remember(await loadShrincs(), 'signStateless');
  jest
    .spyOn(waystone, 'signWaystoneTripleInput')
    .mockImplementation((signing) => signInput({ ...signing, auxRand: new Uint8Array(32) }));
});
afterAll(() => jest.restoreAllMocks());

const families = { bitcoin: true, spark: false, evm: false };
// The tests set the switches themselves; no shipped value is pinned.
const ON: WalletConfig = { families, features: { waystoneRegtest: true, transactionPasskeyConfirmation: true } };
const CONFIRMATION_OFF: WalletConfig = {
  families,
  features: { waystoneRegtest: true, transactionPasskeyConfirmation: false },
};
const PASSKEY = {
  challengeId: 'challenge-1',
  response: { id: 'CQkJ', rawId: 'CQkJ', type: 'public-key', response: {}, clientExtensionResults: {} },
} as unknown as WalletTransactionConfirmation;
const EMAIL: WalletEmailTransactionConfirmation = { challengeId: 'challenge-2', signature: 'c2ln' };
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

const ring = (mnemonic: string = VECTOR.mnemonic) => KeyRing.fromMnemonic(mnemonic, { bitcoinNetwork: 'testnet4' });

function independentTxid(legacyHex: string): string {
  const once = new Uint8Array(createHash('sha256').update(hexToBytes(legacyHex)).digest());
  return bytesToHex(new Uint8Array(createHash('sha256').update(once).digest()).reverse());
}

function baseOptions(): WaystoneTripleWalletOptions {
  return {
    api: {
      waystoneLiveAddress: jest.fn(),
      waystoneLiveAccount: jest.fn(),
      waystoneLivePrepare: jest.fn(),
      waystoneLiveSubmit: jest.fn(),
    },
    keys: ring(),
    env: 'dev',
    regtestEnvs: ['dev'],
    config: ON,
    confirmPayment: async () => PASSKEY,
  };
}

const sendRequest = () => ({ destination: DESTINATION, amountSats: 25_000 });
/** The value of every coin of the stand-in account. */
const COIN = 20_000;

/** wallet-api stand-in over the identity of the opened wallet, with real prepares of `count` coins of `COIN` sats. */
async function setup(extra: Partial<WaystoneTripleWalletOptions> = {}, count = 2) {
  const confirmPayment = jest.fn<ReturnType<WaystoneTripleConfirmer>, [WaystoneTriplePayment]>(async () => PASSKEY);
  const api = {
    waystoneLiveAddress: jest.fn(async (_request: WalletWaystoneLiveAddressRequest) => registered),
    waystoneLiveAccount: jest.fn(async () => account),
    waystoneLivePrepare: jest.fn(async (_request: WalletWaystoneLivePrepareRequest) => prepared),
    waystoneLiveSubmit: jest.fn(
      async (request: WalletWaystoneLiveSubmitRequest): Promise<WalletWaystoneLiveSubmit> => ({
        rulesVersion: 3,
        paymentId: 'pay-1',
        txid: submitTxid ? submitTxid(request.signedTx) : independentTxid(prepared.unsignedTx),
        status: 'queued',
      }),
    ),
  } satisfies WaystoneTripleApi;
  const keys = extra.keys ?? ring();
  const wallet = await WaystoneTripleWallet.open({
    api,
    keys,
    env: 'dev',
    regtestEnvs: ['dev'],
    config: ON,
    confirmPayment,
    ...extra,
  });
  const spk = bytesToHex(p2mrScriptPubKey(waystone.decodeP2mrAddress(wallet.ownAddress).merkleRoot));
  const leafScript = (wallet as unknown as { leaf: { script: Uint8Array } }).leaf.script;
  const utxos = Array.from({ length: count }, (_, i) => ({
    txid: (i + 1).toString(16).padStart(2, '0').repeat(32),
    vout: i,
    amountSats: COIN,
    height: 101,
    confirmations: 5,
  }));
  const account: WalletWaystoneLiveAccount = {
    rulesVersion: 3,
    address: wallet.ownAddress,
    keyType: 'secp256k1+secp521r1+shrincs',
    balanceSats: COIN * count,
    utxos,
    mode: 'shared',
    faucet: { available: false, remaining: 0, nextAt: null, requests: [] },
    payments: [],
    incoming: [],
    node: { status: 'ok', height: 106 },
    explorerUrl: null,
    welcomeGrant: null,
  };
  const build = (outputs: { script: string; amount: number }[], changeSats: number, feeSats = 1_000) => {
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
    const value: WalletWaystoneLivePrepare = {
      rulesVersion: 3,
      prepareId: 'prep-1',
      unsignedTx: bytesToHex(serializeRawTx(tx)),
      prevouts: utxos.map((utxo) => ({ amountSats: utxo.amountSats, scriptPubKey: spk })),
      inputs: utxos.map((_, index) => ({ index, leafScript: bytesToHex(leafScript), controlBlock: 'c2' })),
      hashType: 1,
      keyVersion: 0x43,
      feeSats,
      changeSats,
      expiresAt: '2026-12-20T00:05:00.000Z',
    };
    return value;
  };
  const change = COIN * count - 25_000 - 1_000;
  let prepared = build(
    [
      { script: DESTINATION_SPK, amount: 25_000 },
      { script: spk, amount: change },
    ],
    change,
  );
  let submitTxid: ((signedTx: string) => string) | undefined;
  const registered: WalletWaystoneLiveAddress = {
    rulesVersion: 3,
    address: wallet.ownAddress,
    scriptPubKey: spk,
    keyType: 'secp256k1+secp521r1+shrincs',
  };
  return {
    wallet,
    api,
    keys,
    account,
    registered,
    confirmPayment,
    build,
    spk,
    change,
    setPrepared: (value: WalletWaystoneLivePrepare) => {
      prepared = value;
    },
    setSubmitTxid: (value: (signedTx: string) => string) => {
      submitTxid = value;
    },
  };
}

async function registeredSetup(extra: Partial<WaystoneTripleWalletOptions> = {}, count = 2) {
  const parts = await setup(extra, count);
  await parts.wallet.address();
  return parts;
}

describe('WaystoneTripleWallet: public surface', () => {
  it('exports the version, the environments and the one key type', async () => {
    expect(WAYSTONE_TRIPLE_VERSION).toBe('waystone-triple/v2');
    expect(WAYSTONE_RULES_VERSION).toBe(3);
    expect(WAYSTONE_SPECS).toBe(waystone.WAYSTONE_SPECS);
    expect(WAYSTONE_TRIPLE_ENVS).toEqual(['dev', 'stg', 'prd']);
    expect(Object.isFrozen(WAYSTONE_TRIPLE_ENVS)).toBe(true);
    const keyType: WaystoneTripleKeyType = WAYSTONE_TRIPLE_KEY_TYPE;
    expect(keyType).toBe('secp256k1+secp521r1+shrincs');
    expect(WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN).toBe('BitcoinRegtest');
    expect(WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB).toBe(2);
    const codes: WaystoneTripleErrorCode[] = ['waystone-triple-locked', 'waystone-triple-aborted'];
    expect(codes).toHaveLength(2);
    const { wallet } = await setup();
    expect(wallet.version).toBe(WAYSTONE_TRIPLE_VERSION);
    expect(wallet.keyType).toBe(WAYSTONE_TRIPLE_KEY_TYPE);
  });

  it('has no public constructor path other than open()', () => {
    expect(() => new (WaystoneTripleWallet as unknown as new () => unknown)()).toThrow();
  });

  it('keeps no key material on the object', async () => {
    const { wallet } = await setup();
    const {
      keys: _keys,
      api: _api,
      confirmPayment: _gate,
      shrincs: _module,
      ...own
    } = wallet as unknown as Record<string, unknown>;
    const text = JSON.stringify(own, (_key, value) => (value instanceof Uint8Array ? bytesToHex(value) : value));
    expect(text).toContain(VECTOR.publicKey.slice(0, 64));
    for (const secret of [
      VECTOR.secp256k1SecretKey,
      VECTOR.secp521r1SecretKey,
      VECTOR.shrincsSeed,
      VECTOR.shrincsSecretKey,
      VECTOR.seed,
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('WaystoneTripleWallet: stable identity', () => {
  it.each(fixture.vectors)('is the known-answer address of "$mnemonic"', async (vector) => {
    const wallet = await WaystoneTripleWallet.open({ ...baseOptions(), keys: ring(vector.mnemonic) });
    expect(wallet.ownAddress).toBe(vector.address);
  });

  it('stays the same over lock and unlock, a reload and a ring of another Bitcoin network', async () => {
    const keys = ring();
    const before = (await WaystoneTripleWallet.open({ ...baseOptions(), keys })).ownAddress;
    keys.wipe();
    const unlocked = (await WaystoneTripleWallet.open({ ...baseOptions(), keys: ring() })).ownAddress;
    const regtest = ring().forBitcoinNetwork('regtest', { env: 'dev', regtestEnvs: ['dev'] });
    const other = (await WaystoneTripleWallet.open({ ...baseOptions(), keys: regtest })).ownAddress;
    expect(new Set([before, unlocked, other])).toEqual(new Set([VECTOR.address]));
  });

  it('is recovered by the same passkey output, and differs from wallet to wallet', async () => {
    const prf = new Uint8Array(32).fill(7);
    const onDevice = await WaystoneTripleWallet.open({ ...baseOptions(), keys: ring(mnemonicFromPrfV1(prf)) });
    const recovered = await WaystoneTripleWallet.open({ ...baseOptions(), keys: ring(mnemonicFromPrfV1(prf.slice())) });
    expect(recovered.ownAddress).toBe(onDevice.ownAddress);
    expect(onDevice.ownAddress).not.toBe(OTHER.address);
  });
});

describe('WaystoneTripleWallet: gates', () => {
  it.each<[string, Partial<WaystoneTripleWalletOptions> & { keyType?: string }, WaystoneTripleErrorCode]>([
    ['PRD the app does not name', { env: 'prd' }, 'waystone-triple-unavailable'],
    ['STG the app does not name', { env: 'stg' }, 'waystone-triple-unavailable'],
    ['DEV the app does not name', { regtestEnvs: ['stg', 'prd'] }, 'waystone-triple-unavailable'],
    ['PRD without a list', { env: 'prd', regtestEnvs: undefined }, 'waystone-triple-unavailable'],
    [
      'PRD with a list that is no list',
      { env: 'prd', regtestEnvs: 'prd' as unknown as WalletEnv[] },
      'waystone-triple-unavailable',
    ],
    ['LOC, named or not', { env: 'loc', regtestEnvs: ['loc'] }, 'waystone-triple-unavailable'],
    [
      'an unknown environment',
      { env: 'test' as WalletEnv, regtestEnvs: ['test' as WalletEnv] },
      'waystone-triple-unavailable',
    ],
    ['the switch off', { config: { families, features: { waystoneRegtest: false } } }, 'waystone-feature-disabled'],
    ['no config', { config: undefined }, 'waystone-feature-disabled'],
    [
      'the Waystone network off',
      { config: { ...ON, networks: { Waystone: false, BitcoinRegtest: true } } },
      'waystone-feature-disabled',
    ],
    ['a networks table without Waystone', { config: { ...ON, networks: {} } }, 'waystone-feature-disabled'],
    ['secp521r1 alone', { keyType: 'secp521r1' }, 'waystone-triple-key-type'],
    ['the hybrid of two keys', { keyType: 'secp256k1+secp521r1' }, 'waystone-triple-key-type'],
    ['no api', { api: undefined as unknown as WaystoneTripleApi }, 'waystone-request-failed'],
    ['no gate', { confirmPayment: undefined as unknown as WaystoneTripleConfirmer }, 'waystone-request-failed'],
    ['no key ring', { keys: undefined as unknown as KeyRing }, 'waystone-triple-locked'],
  ])('refuses %s before anything is derived', async (_name, extra, code) => {
    // Every derivation needs the module, so a refusal that never asked for it came first.
    const load = jest.spyOn(waystone, 'loadShrincs');
    try {
      expect((await failure(() => WaystoneTripleWallet.open({ ...baseOptions(), ...extra }))).code).toBe(code);
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it.each<WalletEnv>(['dev', 'stg', 'prd'])(
    'opens on %s where the app names it: the same address, registered and paying',
    async (env) => {
      const { wallet, api } = await registeredSetup({ env, regtestEnvs: [env] });
      expect(wallet.ownAddress).toBe(VECTOR.address);
      expect(api.waystoneLiveAddress).toHaveBeenCalledTimes(1);
      expect((await wallet.send(sendRequest())).status).toBe('queued');
    },
  );

  it('opens on PRD with a mainnet ring: the same known-answer address', async () => {
    const keys = KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'mainnet' });
    expect(keys.bitcoinNetwork).toBe('mainnet');
    const wallet = await WaystoneTripleWallet.open({ ...baseOptions(), env: 'prd', regtestEnvs: ['prd'], keys });
    expect(wallet.ownAddress).toBe(VECTOR.address);
  });

  // The other side of the rule: the list that opens this identity on PRD opens no other regtest path there.
  it('opens nothing else of regtest on PRD with the same list', async () => {
    const regtestEnvs: WalletEnv[] = ['dev', 'stg', 'prd'];
    const gate = { env: 'prd' as const, regtestEnvs };
    expect((await WaystoneTripleWallet.open({ ...baseOptions(), ...gate })).ownAddress).toBe(VECTOR.address);
    expect(isRegtestAllowed('prd', regtestEnvs)).toBe(false);
    const registry = ChainRegistry.fromApi([
      { blockchain: 'BitcoinRegtest', family: 'Bitcoin', isTestnet: true, walletSupported: true } as never,
    ]);
    const refusals: [string, () => unknown, string][] = [
      [
        'a regtest ring',
        () => KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'regtest', ...gate }),
        'network-not-allowed',
      ],
      ['the regtest ring of a ring', () => ring().forBitcoinNetwork('regtest', gate), 'network-not-allowed'],
      ['the regtest chain', () => registry.bitcoin('prd', 'regtest', regtestEnvs), 'network-not-allowed'],
      ['Spark regtest', () => checkSparkNetwork('regtest', gate), 'network-not-allowed'],
      [
        'the disposable keys',
        () => WaystoneLiveWallet.open({ api: {} as WaystoneLiveApi, config: ON, ...gate }),
        'waystone-regtest-unavailable',
      ],
      [
        'the experiment',
        () => new WaystoneRegtestExperiment({ api: {} as WaystoneRegtestApi, ...gate }).run(),
        'waystone-regtest-unavailable',
      ],
    ];
    for (const [name, run, code] of refusals) expect([name, (await failure(run)).code]).toEqual([name, code]);
  });

  it('refuses missing options and a wiped ring, and accepts its own key type named', async () => {
    expect(
      (await failure(() => WaystoneTripleWallet.open(undefined as unknown as WaystoneTripleWalletOptions))).code,
    ).toBe('waystone-triple-unavailable');
    const keys = ring();
    keys.wipe();
    expect((await failure(() => WaystoneTripleWallet.open({ ...baseOptions(), keys }))).code).toBe(
      'waystone-triple-locked',
    );
    const named = { ...baseOptions(), keyType: WAYSTONE_TRIPLE_KEY_TYPE } as WaystoneTripleWalletOptions;
    expect((await WaystoneTripleWallet.open(named)).ownAddress).toBe(VECTOR.address);
  });

  it('is aborted by its signal, before or during the load, and derives nothing then', async () => {
    const before = new AbortController();
    before.abort();
    expect((await failure(() => WaystoneTripleWallet.open(baseOptions(), { signal: before.signal }))).code).toBe(
      'waystone-triple-aborted',
    );
    const during = new AbortController();
    const opening = WaystoneTripleWallet.open(baseOptions(), { signal: during.signal });
    during.abort();
    expect((await failure(() => opening)).code).toBe('waystone-triple-aborted');
  });

  it('is locked when the ring is wiped while the module loads', async () => {
    const options = baseOptions();
    const opening = WaystoneTripleWallet.open(options);
    options.keys.wipe();
    expect((await failure(() => opening)).code).toBe('waystone-triple-locked');
  });

  it('reports a SHRINCS module that does not load', async () => {
    const refusal = new Error('wasm blocked');
    const spy = jest.spyOn(waystone, 'loadShrincs').mockRejectedValueOnce(refusal);
    try {
      const error = await failure(() => WaystoneTripleWallet.open(baseOptions()));
      expect(error.code).toBe('waystone-triple-shrincs-unavailable');
      expect(error.cause).toBe(refusal);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('WaystoneTripleWallet: lock', () => {
  it('fails every call once the ring is wiped, and after dispose', async () => {
    const { wallet, keys, api } = await registeredSetup();
    expect(wallet.locked).toBe(false);
    keys.wipe();
    expect(wallet.locked).toBe(true);
    for (const run of [() => wallet.address(), () => wallet.account(), () => wallet.send(sendRequest())]) {
      expect((await failure(run)).code).toBe('waystone-triple-locked');
    }
    expect(api.waystoneLivePrepare).not.toHaveBeenCalled();
    const other = await setup();
    other.wallet.dispose();
    expect(other.wallet.locked).toBe(true);
    expect(other.keys.wiped).toBe(false);
    expect(Object.values(other.wallet)).not.toContain(other.keys);
    expect((await failure(() => other.wallet.address())).code).toBe('waystone-triple-locked');
  });

  it('signs nothing when the wallet is locked while the user confirms or while wallet-api prepares', async () => {
    const parts = await registeredSetup();
    parts.confirmPayment.mockImplementationOnce(async () => {
      parts.keys.wipe();
      return PASSKEY;
    });
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-triple-locked');
    expect(parts.api.waystoneLiveSubmit).not.toHaveBeenCalled();
    const second = await registeredSetup();
    second.api.waystoneLiveAccount.mockImplementationOnce(async () => {
      second.keys.wipe();
      return second.account;
    });
    expect((await failure(() => second.wallet.send(sendRequest()))).code).toBe('waystone-triple-locked');
    expect(second.confirmPayment).not.toHaveBeenCalled();
  });
});

describe('WaystoneTripleWallet: registration and account', () => {
  it('registers the 147-byte key with stableAddress true and answers the welcome grant', async () => {
    const { wallet, api, registered } = await setup();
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
    const answer: WaystoneTripleAddress = await wallet.address();
    expect(api.waystoneLiveAddress).toHaveBeenCalledWith({
      rulesVersion: 3,
      keyType: 'secp256k1+secp521r1+shrincs',
      publicKey: VECTOR.publicKey,
      address: VECTOR.address,
      stableAddress: true,
    });
    expect(VECTOR.publicKey).toHaveLength(147 * 2);
    expect(answer).toEqual({
      address: VECTOR.address,
      scriptPubKey: VECTOR.scriptPubKey,
      keyType: 'secp256k1+secp521r1+shrincs',
      welcomeGrant: grant,
    });
    expect((await wallet.address()).welcomeGrant).toBeNull();
  });

  it.each<[string, Partial<WalletWaystoneLiveAddress>]>([
    ['another address', { address: OTHER.address }],
    ['another script', { scriptPubKey: OTHER.scriptPubKey }],
    ['a key type of an earlier generation', { keyType: 'secp521r1' }],
  ])('refuses a registration answer with %s', async (_name, change) => {
    const { wallet, api, registered } = await setup();
    api.waystoneLiveAddress.mockResolvedValueOnce({ ...registered, ...change });
    expect((await failure(() => wallet.address())).code).toBe('waystone-live-address-mismatch');
    expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-no-address');
  });

  it('keeps wallet-api refusals as the cause (409 WaystoneStableAddressLocked with retryAfter)', async () => {
    const { wallet, api } = await setup();
    const refusal = Object.assign(new ApiException(409, 'locked', 'WaystoneStableAddressLocked'), { retryAfter: 30 });
    api.waystoneLiveAddress.mockRejectedValueOnce(refusal);
    const error = await failure(() => wallet.address());
    expect(error.code).toBe('waystone-request-failed');
    expect(error.cause).toBe(refusal);
    expect((error.cause as { retryAfter: number }).retryAfter).toBe(30);
  });

  it('answers the account of the stable address, and refuses one of another address or of the old key type', async () => {
    const { wallet, api, account } = await setup();
    expect(await wallet.account()).toBe(account);
    const empty = { ...account, address: null, keyType: null };
    api.waystoneLiveAccount.mockResolvedValueOnce(empty);
    expect(await wallet.account()).toBe(empty);
    api.waystoneLiveAccount.mockResolvedValueOnce({ ...account, address: OTHER.address });
    expect((await failure(() => wallet.account())).code).toBe('waystone-live-address-mismatch');
    api.waystoneLiveAccount.mockResolvedValueOnce({ ...account, keyType: 'secp521r1' });
    expect((await failure(() => wallet.account())).code).toBe('waystone-live-address-mismatch');
  });

  // wallet-api alone decides the mode of its path: the identity refuses none, in no environment.
  it.each<[WalletEnv, WalletWaystoneLiveMode]>([
    ['dev', 'shared'],
    ['dev', 'isolated'],
    ['stg', 'shared'],
    ['stg', 'isolated'],
    ['prd', 'shared'],
    ['prd', 'isolated'],
  ])('registers, answers the account and pays alike on %s in the mode %s', async (env, mode) => {
    const { wallet, api, account, confirmPayment } = await setup({ env, regtestEnvs: [env] });
    account.mode = mode;
    expect((await wallet.address()).address).toBe(VECTOR.address);
    expect(api.waystoneLiveAddress).toHaveBeenCalledTimes(1);
    const answer = await wallet.account();
    expect(answer).toBe(account);
    expect(answer.mode).toBe(mode);
    expect((await wallet.send(sendRequest())).status).toBe('queued');
    expect(confirmPayment).toHaveBeenCalledTimes(1);
  });
});

describe('WaystoneTripleWallet: a wallet-api of another rules generation', () => {
  // What a wallet-api without the drafts answers: no rules generation, another one, or nothing at all.
  const earlier = <T extends object>(answer: T): [string, T][] => [
    ['none', { ...answer, rulesVersion: undefined }],
    ['2', { ...answer, rulesVersion: 2 }],
    ['"3"', { ...answer, rulesVersion: '3' }],
    ['no answer', undefined as unknown as T],
  ];

  it('has no Waystone: nothing is registered, prepared, signed or submitted there', async () => {
    const { wallet, api, account } = await setup();
    for (const [, answer] of earlier(account)) {
      api.waystoneLiveAccount.mockResolvedValue(answer);
      const error = await failure(() => wallet.address());
      expect(error.code).toBe('waystone-node-unavailable');
      expect(error.cause).toBeUndefined();
      expect((await failure(() => wallet.account())).code).toBe('waystone-node-unavailable');
      expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-no-address');
    }
    expect(api.waystoneLiveAddress).not.toHaveBeenCalled();
    expect(api.waystoneLivePrepare).not.toHaveBeenCalled();
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('stays unregistered when the registration answers another generation', async () => {
    const { wallet, api, registered } = await setup();
    for (const [, answer] of earlier(registered)) {
      api.waystoneLiveAddress.mockResolvedValueOnce(answer);
      expect((await failure(() => wallet.address())).code).toBe('waystone-node-unavailable');
      expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-no-address');
    }
  });

  it('asks no confirmation and signs nothing when wallet-api changed after the registration', async () => {
    const { wallet, api, account, build, spk, confirmPayment } = await registeredSetup();
    const prepared = build([{ script: spk, amount: 1_000 }], 0);
    for (const [, answer] of earlier(prepared)) {
      api.waystoneLivePrepare.mockResolvedValueOnce(answer);
      expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-node-unavailable');
    }
    for (const [, answer] of earlier(account)) {
      api.waystoneLiveAccount.mockResolvedValueOnce(answer);
      expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-node-unavailable');
    }
    expect(confirmPayment).not.toHaveBeenCalled();
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('is the same code as a node that does not answer', async () => {
    const { wallet, api } = await registeredSetup();
    const refusal = new ApiException(503, 'no node', 'WaystoneNodeUnavailable');
    api.waystoneLivePrepare.mockRejectedValueOnce(refusal);
    const error = await failure(() => wallet.send(sendRequest()));
    expect(error.code).toBe('waystone-node-unavailable');
    expect(error.cause).toBe(refusal);
  });

  it('leaves the outcome of a submit open when its answer names another generation', async () => {
    for (const rulesVersion of [undefined, 2]) {
      const { wallet, api } = await registeredSetup();
      const submit = api.waystoneLiveSubmit.getMockImplementation() as typeof api.waystoneLiveSubmit;
      api.waystoneLiveSubmit.mockImplementationOnce(async (request) => ({ ...(await submit(request)), rulesVersion }));
      expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-submit-unknown');
    }
  });

  it('registers nothing when the wallet is locked while the account is read', async () => {
    const { wallet, api, keys, account } = await setup();
    api.waystoneLiveAccount.mockImplementationOnce(async () => {
      keys.wipe();
      return account;
    });
    expect((await failure(() => wallet.address())).code).toBe('waystone-triple-locked');
    expect(api.waystoneLiveAddress).not.toHaveBeenCalled();
  });

  it('keeps the history of an earlier generation in the account', async () => {
    const { wallet, api, account } = await setup();
    const payment = {
      id: 'p0',
      txid: 'dd'.repeat(32),
      status: 'confirmed' as const,
      amountSats: 5_000,
      feeSats: 1_670,
      confirmations: 0,
      blockHash: 'ee'.repeat(32),
      height: 103,
      reason: null,
      createdAt: '2026-12-18T00:01:00.000Z',
      rulesVersion: 2,
    };
    const answer = { ...account, address: null, keyType: null, utxos: [], payments: [payment] };
    api.waystoneLiveAccount.mockResolvedValueOnce(answer);
    expect(await wallet.account()).toBe(answer);
  });
});

describe('WaystoneTripleWallet: send', () => {
  it('checks, has the user confirm the txid it signs, signs all three of every input and submits', async () => {
    const { wallet, api, confirmPayment, spk, change } = await registeredSetup();
    const result: WaystoneTripleSendResult = await wallet.send(sendRequest());
    const prepared = (await api.waystoneLivePrepare.mock.results[0].value) as WalletWaystoneLivePrepare;
    const txid = independentTxid(prepared.unsignedTx);
    expect(confirmPayment).toHaveBeenCalledWith({
      blockchain: 'BitcoinRegtest',
      prepareId: 'prep-1',
      txid,
      version: 'waystone-triple/v2',
      from: VECTOR.address,
      destination: DESTINATION,
      amountSats: 25_000,
      feeSats: 1_000,
      changeSats: change,
    });
    expect(confirmPayment.mock.invocationCallOrder[0]).toBeLessThan(api.waystoneLiveSubmit.mock.invocationCallOrder[0]);
    const submitted = api.waystoneLiveSubmit.mock.calls[0][0];
    expect(submitted).toEqual({ prepareId: 'prep-1', signedTx: expect.any(String), confirmation: PASSKEY });
    const signed = parseRawTx(hexToBytes(submitted.signedTx));
    expect(bytesToHex(serializeRawTx(signed, false))).toBe(prepared.unsignedTx);
    const prevouts = signed.inputs.map(() => ({ amount: BigInt(COIN), script: hexToBytes(spk) }));
    const shrincs = await loadShrincs();
    for (const [index, input] of signed.inputs.entries()) {
      expect(input.witness.map((element) => element.length)).toEqual([5973, 150, 1]);
      expect(bytesToHex(input.witness[1])).toBe(VECTOR.leafScript);
      expect(checkWaystoneTripleInput(signed, index, prevouts, shrincs).valid).toBe(true);
    }
    expect(result).toEqual({ rulesVersion: 3, paymentId: 'pay-1', txid, status: 'queued', confirmedTxid: txid });
  });

  it('pays from eight coins and computes the exact signed size', async () => {
    const parts = await registeredSetup({}, 8);
    await parts.wallet.send(sendRequest());
    const signedHex = parts.api.waystoneLiveSubmit.mock.calls[0][0].signedTx;
    const signed = parseRawTx(hexToBytes(signedHex));
    expect(signed.inputs).toHaveLength(8);
    const base = serializeRawTx(signed, false).length;
    const weight = base * 4 + signedHex.length / 2 - base;
    expect(waystoneTripleSignedVsize(signed)).toBe(Math.ceil(weight / 4));
  });

  it.each<[number, number]>([
    [1, 1670],
    [8, 12685],
  ])("pays wallet-api's fee of %i coin(s), the signed vsize at 1 sat/vB (%i sats)", async (count, fee) => {
    const parts = await registeredSetup({}, count);
    const amount = 3_000;
    const change = COIN * count - amount - fee;
    const prepare: WalletWaystoneLivePrepare = parts.build(
      [
        { script: DESTINATION_SPK, amount },
        { script: parts.spk, amount: change },
      ],
      change,
      fee,
    );
    expect(waystoneTripleSignedVsize(parseRawTx(hexToBytes(prepare.unsignedTx)))).toBe(fee);
    parts.setPrepared(prepare);
    await expect(parts.wallet.send({ destination: DESTINATION, amountSats: amount })).resolves.toHaveProperty(
      'status',
      'queued',
    );
    expect(parts.confirmPayment).toHaveBeenCalledWith(expect.objectContaining({ feeSats: fee, changeSats: change }));
    const signed = parseRawTx(hexToBytes(parts.api.waystoneLiveSubmit.mock.calls[0][0].signedTx));
    expect(waystoneTripleSignedVsize(signed)).toBe(fee);
  });

  it('refuses a prepare of nine coins and asks no confirmation', async () => {
    const parts = await registeredSetup({}, 9);
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-live-prepare-mismatch');
    expect(parts.confirmPayment).not.toHaveBeenCalled();
  });

  it('accepts a fee up to 2 sat/vB of the signed size and refuses one above it', async () => {
    const parts = await registeredSetup();
    const tx = parseRawTx(hexToBytes((await parts.api.waystoneLivePrepare({} as never)).unsignedTx));
    const limit = 2 * waystoneTripleSignedVsize(tx);
    expect(limit).toBeGreaterThan(1000);
    const build = (feeSats: number) =>
      parts.build(
        [
          { script: DESTINATION_SPK, amount: 5_000 },
          { script: parts.spk, amount: 2 * COIN - 5_000 - feeSats },
        ],
        2 * COIN - 5_000 - feeSats,
        feeSats,
      );
    parts.setPrepared(build(limit));
    await expect(parts.wallet.send({ destination: DESTINATION, amountSats: 5_000 })).resolves.toHaveProperty(
      'status',
      'queued',
    );
    parts.setPrepared(build(limit + 1));
    expect((await failure(() => parts.wallet.send({ destination: DESTINATION, amountSats: 5_000 }))).code).toBe(
      'waystone-live-prepare-mismatch',
    );
  });

  it.each<[string, (parts: Awaited<ReturnType<typeof setup>>) => WalletWaystoneLivePrepare]>([
    [
      'more to the destination than asked',
      (p) =>
        p.build(
          [
            { script: DESTINATION_SPK, amount: 26_000 },
            { script: p.spk, amount: p.change - 1_000 },
          ],
          p.change - 1_000,
        ),
    ],
    [
      'the change to another address',
      (p) =>
        p.build(
          [
            { script: DESTINATION_SPK, amount: 25_000 },
            { script: OTHER.scriptPubKey, amount: p.change },
          ],
          p.change,
        ),
    ],
    [
      'the key version of another key type',
      (p) => ({
        ...p.build(
          [
            { script: DESTINATION_SPK, amount: 25_000 },
            { script: p.spk, amount: p.change },
          ],
          p.change,
        ),
        keyVersion: 0x03,
      }),
    ],
    [
      'a control block with a Merkle path',
      (p) => {
        const value = p.build(
          [
            { script: DESTINATION_SPK, amount: 25_000 },
            { script: p.spk, amount: p.change },
          ],
          p.change,
        );
        return { ...value, inputs: value.inputs.map((input) => ({ ...input, controlBlock: `c2${'00'.repeat(32)}` })) };
      },
    ],
  ])('refuses a prepare with %s and asks no confirmation', async (_name, make) => {
    const parts = await registeredSetup();
    parts.setPrepared(make(parts));
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-live-prepare-mismatch');
    expect(parts.confirmPayment).not.toHaveBeenCalled();
    expect(parts.api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('refuses a send before registration, and an invalid destination or amount before wallet-api is asked', async () => {
    const fresh = await setup();
    expect((await failure(() => fresh.wallet.send(sendRequest()))).code).toBe('waystone-live-no-address');
    const { wallet, api } = await registeredSetup();
    expect((await failure(() => wallet.send({ destination: 'bcrt1qnotp2mr', amountSats: 25_000 }))).code).toBe(
      'waystone-live-destination-invalid',
    );
    expect((await failure(() => wallet.send({ destination: DESTINATION, amountSats: 999 }))).code).toBe(
      'waystone-live-amount-invalid',
    );
    expect(api.waystoneLivePrepare).not.toHaveBeenCalled();
  });

  it('refuses to submit when its own check of a signed witness fails', async () => {
    const parts = await registeredSetup();
    const spy = jest.spyOn(waystone, 'checkWaystoneTripleInput').mockReturnValueOnce({
      valid: false,
      error: 'invalid-signature',
    });
    try {
      expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-live-prepare-mismatch');
      expect(parts.api.waystoneLiveSubmit).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('sends an e-mail confirmation, and none only while the switch is off', async () => {
    const email = await registeredSetup();
    email.confirmPayment.mockResolvedValueOnce(EMAIL);
    await email.wallet.send(sendRequest());
    expect(email.api.waystoneLiveSubmit.mock.calls[0][0].confirmation).toEqual(EMAIL);
    const off = await registeredSetup({ config: CONFIRMATION_OFF });
    off.confirmPayment.mockResolvedValueOnce(undefined);
    await off.wallet.send(sendRequest());
    expect(off.api.waystoneLiveSubmit.mock.calls[0][0]).not.toHaveProperty('confirmation');
    const on = await registeredSetup();
    on.confirmPayment.mockResolvedValueOnce(undefined);
    expect((await failure(() => on.wallet.send(sendRequest()))).code).toBe('waystone-triple-confirmation-refused');
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['a string', 'ok'],
    ['an empty challengeId', { challengeId: '', response: {} }],
    ['neither response nor signature', { challengeId: 'c' }],
    ['an empty signature', { challengeId: 'c', signature: '' }],
  ])('signs nothing for a confirmation that is %s', async (_name, answer) => {
    const { wallet, api, confirmPayment } = await registeredSetup();
    confirmPayment.mockResolvedValueOnce(answer as WalletTransactionConfirmation);
    expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-triple-confirmation-refused');
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('signs nothing when the user cancels, and maps the submit refusals', async () => {
    const cancelled = await registeredSetup();
    const refusal = new Error('cancelled');
    cancelled.confirmPayment.mockRejectedValueOnce(refusal);
    const error = await failure(() => cancelled.wallet.send(sendRequest()));
    expect(error.code).toBe('waystone-triple-confirmation-refused');
    expect(error.cause).toBe(refusal);
    for (const code of ['TransactionConfirmationRequired', 'TransactionConfirmationInvalid']) {
      const parts = await registeredSetup();
      parts.api.waystoneLiveSubmit.mockRejectedValueOnce(new ApiException(403, 'no', code));
      expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe(
        'waystone-triple-confirmation-rejected',
      );
    }
    const witness = await registeredSetup();
    witness.api.waystoneLiveSubmit.mockRejectedValueOnce(new ApiException(400, 'bad', 'WaystoneWitnessInvalid'));
    expect((await failure(() => witness.wallet.send(sendRequest()))).code).toBe('waystone-live-submit-refused');
    const session = await registeredSetup();
    session.api.waystoneLiveSubmit.mockRejectedValueOnce(new ApiException(401, 'session', 'SessionInvalid'));
    expect((await failure(() => session.wallet.send(sendRequest()))).code).toBe('waystone-request-failed');
  });

  it.each([
    ['a lost connection', new ApiException(0, 'Network error: reset')],
    ['a 500', new ApiException(500, 'Internal server error')],
    ['a 502 of a proxy', new ApiException(502, 'Bad gateway')],
    ['a rejection without a reason', undefined],
    ['a 4xx without a code', new ApiException(403, 'Forbidden')],
    ['408', new ApiException(408, 'Timeout', 'RequestTimeout')],
    ['a 5xx with the code of a refused confirmation', new ApiException(502, 'x', 'TransactionConfirmationInvalid')],
    ['409 WaystonePrepareUsed: a payment of this prepare is queued', new ApiException(409, 'u', 'WaystonePrepareUsed')],
  ])('never reports a payment as not sent after %s', async (_name, cause) => {
    const { wallet, api } = await registeredSetup();
    api.waystoneLiveSubmit.mockRejectedValueOnce(cause);
    const error = await failure(() => wallet.send(sendRequest()));
    expect(error.code).toBe('waystone-live-submit-unknown');
    expect(error.cause).toBe(cause);
    expect(api.waystoneLiveSubmit).toHaveBeenCalledTimes(1);
  });

  it('never reports a payment as not sent when status and body of the answer contradict each other', async () => {
    for (const [status, statusCode] of [
      [502, 400],
      [400, 502],
      [400, '400'],
      [403, null],
    ]) {
      for (const code of ['WaystoneWitnessInvalid', 'TransactionConfirmationInvalid']) {
        const { wallet, api } = await registeredSetup();
        const cause = await httpError(status as number, { statusCode, code, message: code });
        api.waystoneLiveSubmit.mockRejectedValueOnce(cause);
        const error = await failure(() => wallet.send(sendRequest()));
        expect(error.code).toBe('waystone-live-submit-unknown');
        expect(error.cause).toBe(cause);
        expect(api.waystoneLiveSubmit).toHaveBeenCalledTimes(1);
      }
    }
  });

  it.each([
    ['unavailable', { status: 'unavailable', height: null }],
    ['without a status', { height: 106 }],
    ['missing', undefined],
  ])('asks no confirmation and signs nothing while the node of the account is %s', async (_name, node) => {
    const { wallet, api, account, confirmPayment } = await registeredSetup();
    account.node = node as unknown as WalletWaystoneLiveAccount['node'];
    expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-node-unavailable');
    expect(confirmPayment).not.toHaveBeenCalled();
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
    // The account itself stays readable, with what wallet-api says of its node.
    expect(await wallet.account()).toBe(account);
  });

  it('never reports a payment as sent or not sent when the answer does not say that it is queued', async () => {
    const queued = { rulesVersion: 3, paymentId: 'pay-1', status: 'queued' };
    for (const change of [{ status: 'rejected' }, { status: undefined }, { paymentId: '' }, { txid: undefined }]) {
      const { wallet, api } = await registeredSetup();
      api.waystoneLiveSubmit.mockImplementationOnce(async () => {
        const prepared = (await api.waystoneLivePrepare.mock.results[0].value) as WalletWaystoneLivePrepare;
        const answer = { ...queued, txid: independentTxid(prepared.unsignedTx), ...change };
        return answer as unknown as WalletWaystoneLiveSubmit;
      });
      expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-submit-unknown');
    }
    for (const answer of [undefined, null, {}, 'queued']) {
      const { wallet, api } = await registeredSetup();
      api.waystoneLiveSubmit.mockResolvedValueOnce(answer as unknown as WalletWaystoneLiveSubmit);
      expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-live-submit-unknown');
    }
  });

  it('leaves the outcome open when wallet-api answers another txid than the confirmed one', async () => {
    const parts = await registeredSetup();
    parts.setSubmitTxid(() => 'ff'.repeat(32));
    expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-live-submit-unknown');
  });

  it('asks no confirmation for a prepare whose amounts are no whole sats', async () => {
    for (const change of [{ feeSats: '1000' }, { feeSats: 1_000.5 }, { changeSats: -1 }, { changeSats: null }]) {
      const parts = await registeredSetup();
      const prepared = await parts.api.waystoneLivePrepare({} as never);
      parts.setPrepared({ ...prepared, ...change } as unknown as WalletWaystoneLivePrepare);
      expect((await failure(() => parts.wallet.send(sendRequest()))).code).toBe('waystone-live-prepare-mismatch');
      expect(parts.confirmPayment).not.toHaveBeenCalled();
    }
  });

  it('runs the same for a password session: created, locked, unlocked elsewhere, and it pays', async () => {
    const server = new FakeWalletServer();
    const argon2id = async (password: Uint8Array, salt: Uint8Array) =>
      new Uint8Array(createHash('sha256').update(password).update(salt).digest());
    const passwordWallet = () =>
      new PasswordWallet(
        { api: server.api, bitcoinNetwork: 'testnet4', argon2id },
        { token: 'wallet-token', walletAccountId: '00000000-0000-4000-8000-0000000000a1' },
      );
    const created = await passwordWallet().create('first password 1');
    const createdAddress = (await WaystoneTripleWallet.open({ ...baseOptions(), keys: created })).ownAddress;
    created.wipe();
    const unlocked = await passwordWallet().unlock('first password 1');
    // On PRD as on DEV: the environment changes neither the identity nor the way a password account gets it.
    const parts = await registeredSetup({ keys: unlocked, env: 'prd', regtestEnvs: ['prd'] });
    expect(parts.wallet.ownAddress).toBe(createdAddress);
    expect(parts.wallet.ownAddress).not.toBe(VECTOR.address);
    expect((await parts.wallet.send(sendRequest())).status).toBe('queued');
    expect(parts.api.waystoneLiveSubmit.mock.calls[0][0].confirmation).toEqual(PASSKEY);
  });

  it('runs the same for a PRF session: the ring of the passkey output pays', async () => {
    const parts = await registeredSetup({ keys: ring(mnemonicFromPrfV1(new Uint8Array(32).fill(7))) });
    expect(parts.wallet.ownAddress).not.toBe(VECTOR.address);
    expect((await parts.wallet.send(sendRequest())).status).toBe('queued');
  });
});
