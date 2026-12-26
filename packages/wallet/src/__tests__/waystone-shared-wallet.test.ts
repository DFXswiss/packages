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
  type WalletApi,
  type WalletEmailTransactionConfirmation,
  type WalletTransactionConfirmation,
  type WalletWaystoneWelcomeGrant,
} from '@dfx.swiss/core';
import { createHash, randomBytes } from 'crypto';
import {
  checkWaystoneDemoInput,
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  p521DemoPublicKey,
  parseRawTx,
  serializeRawTx,
  waystoneDemoLeaves,
  type RawTx,
} from '@dfx.swiss/waystone';
// Through the package root, as the app imports them: a missing export fails these tests.
import {
  KeyRing,
  PasswordWallet,
  RP_IDS,
  WalletApiAuth,
  WAYSTONE_DEMO_KEY_TYPES,
  WAYSTONE_SHARED_CONFIRMATION_BLOCKCHAIN,
  WAYSTONE_SHARED_ENVS,
  WAYSTONE_SHARED_KEY_TYPE,
  WAYSTONE_SHARED_VERSION,
  WaystoneSharedWallet,
  mnemonicFromPrfV1,
  type PasskeyCeremonies,
  type TransactionConfirmer,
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
import { withWaystoneSharedKey } from '../derivation/keyring';
import { base64UrlEncode, bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import fixture from './fixtures/waystone-shared-v1.json';
import { FakeWalletServer } from './helpers/fake-wallet-server';

const families = { bitcoin: true, spark: false, evm: false };
// The tests set the switches themselves; no shipped value is pinned.
const ON: WalletConfig = { families, features: { waystoneRegtest: true, transactionPasskeyConfirmation: true } };
const CONFIRMATION_OFF: WalletConfig = {
  families,
  features: { waystoneRegtest: true, transactionPasskeyConfirmation: false },
};
const PASSKEY: WalletTransactionConfirmation = {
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

/** The txid of a serialization without witnesses, computed with Node's own SHA-256, independent of the package. */
function independentTxid(legacyHex: string): string {
  const once = new Uint8Array(createHash('sha256').update(hexToBytes(legacyHex)).digest());
  return bytesToHex(new Uint8Array(createHash('sha256').update(once).digest()).reverse());
}

/** The Bitcoin genesis coinbase transaction and its well-known txid. */
const GENESIS_TX =
  '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65' +
  '732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f72' +
  '2062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6' +
  'bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000';
const GENESIS_TXID = '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b';

/** The public identity of a ring, computed here from its key (package-internal access, as a deep import). */
function identityOf(keys: KeyRing): { publicKey: string; scriptPubKey: string; address: string } {
  const publicKey = withWaystoneSharedKey(keys, (secretKey) => p521DemoPublicKey(secretKey));
  const tree = p2mrTree(waystoneDemoLeaves('secp521r1', publicKey));
  return {
    publicKey: bytesToHex(publicKey),
    scriptPubKey: bytesToHex(p2mrScriptPubKey(tree.merkleRoot)),
    address: p2mrAddress(tree.merkleRoot, 'regtest'),
  };
}

/**
 * wallet-api stand-in over the identity of `vector` (or of `extra.keys`, a ring opened elsewhere), with real prepares;
 * the submit answers the txid of what it got.
 */
function setup(extra: Partial<WaystoneSharedWalletOptions> = {}, fixtureVector = VECTOR) {
  const keys = extra.keys ?? ring(fixtureVector.mnemonic);
  const vector = extra.keys ? identityOf(extra.keys) : fixtureVector;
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
      feeSats,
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
        // wallet-api's txid of the prepared transaction, computed independently of `rawTxid`.
        txid: submitTxid ? submitTxid(request.signedTx) : independentTxid(prepared.unsignedTx),
        status: 'queued',
      }),
    ),
  } satisfies WaystoneSharedApi;
  const confirmPayment = jest.fn<ReturnType<WaystoneSharedConfirmer>, [WaystoneSharedPayment]>(async () => PASSKEY);
  const wallet = new WaystoneSharedWallet({
    api,
    keys,
    env: 'dev',
    regtestEnvs: ['dev'],
    config: ON,
    confirmPayment,
    ...extra,
  });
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
    // Everything of the object except the ring it was given (and the caller's api and gate).
    const { keys: _keys, api: _api, confirmPayment: _gate, ...own } = wallet as unknown as Record<string, unknown>;
    expect(Object.keys(wallet)).not.toContain('options');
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
    const regtestRing = ring().forBitcoinNetwork('regtest', { env: 'dev', regtestEnvs: ['dev'] });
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
    const regtestRing = ring().forBitcoinNetwork('regtest', { env: 'dev', regtestEnvs: ['dev'] });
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
    [
      'the Waystone network off',
      { config: { ...ON, networks: { Waystone: false, BitcoinRegtest: true } } },
      'waystone-feature-disabled',
    ],
    ['a networks table without Waystone', { config: { ...ON, networks: {} } }, 'waystone-feature-disabled'],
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
    expect(Object.values(wallet)).toContain(keys);
    wallet.dispose();
    expect(wallet.locked).toBe(true);
    expect(keys.wiped).toBe(false);
    // Nothing on the disposed object refers to the ring any more.
    expect(Object.values(wallet)).not.toContain(keys);
    expect((await failure(() => wallet.address())).code).toBe('waystone-shared-locked');
  });

  it('signs nothing when the wallet is locked while the user confirms', async () => {
    const parts = await registeredSetup();
    parts.confirmPayment.mockImplementation(async () => {
      parts.keys.wipe();
      return PASSKEY;
    });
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
    // The txid the user confirmed is that of the prepared transaction, computed independently here.
    const prepared = (await api.waystoneLivePrepare.mock.results[0].value) as WalletWaystoneLivePrepare;
    const txid = independentTxid(prepared.unsignedTx);
    // Signing adds witnesses only: the signed transaction without them is the prepared one.
    expect(bytesToHex(serializeRawTx(signed, false))).toBe(prepared.unsignedTx);

    expect(confirmPayment).toHaveBeenCalledTimes(1);
    expect(confirmPayment).toHaveBeenCalledWith({
      blockchain: 'BitcoinRegtest',
      prepareId: 'prep-1',
      txid,
      version: 'waystone-shared/v1',
      from: VECTOR.address,
      destination: DESTINATION,
      amountSats: 25_000,
      feeSats: 1_000,
      changeSats: 4_000,
    });
    expect(WAYSTONE_SHARED_CONFIRMATION_BLOCKCHAIN).toBe('BitcoinRegtest');
    expect(confirmPayment.mock.invocationCallOrder[0]).toBeLessThan(api.waystoneLiveSubmit.mock.invocationCallOrder[0]);
    // The standard confirmation goes with the submit.
    expect(api.waystoneLiveSubmit.mock.calls[0][0]).toEqual({
      prepareId: 'prep-1',
      signedTx: expect.any(String),
      confirmation: PASSKEY,
    });
    expect(result).toEqual({ paymentId: 'pay-1', txid, status: 'queued', confirmedTxid: txid });
  });

  it('sends the e-mail account confirmation the same way', async () => {
    const { wallet, api, confirmPayment } = await registeredSetup();
    confirmPayment.mockResolvedValueOnce(EMAIL);
    await wallet.send(sendRequest());
    expect(api.waystoneLiveSubmit.mock.calls[0][0].confirmation).toEqual(EMAIL);
  });

  it('submits without a confirmation only while transactionPasskeyConfirmation is off', async () => {
    for (const config of [CONFIRMATION_OFF, { families, features: { waystoneRegtest: true } }]) {
      const { wallet, api, confirmPayment } = await registeredSetup({ config });
      confirmPayment.mockResolvedValueOnce(undefined);
      await wallet.send(sendRequest());
      expect(api.waystoneLiveSubmit.mock.calls[0][0]).not.toHaveProperty('confirmation');
    }
  });

  it('signs nothing for no confirmation while the switch is on', async () => {
    const { wallet, api, confirmPayment } = await registeredSetup();
    confirmPayment.mockResolvedValueOnce(undefined);
    const error = await failure(() => wallet.send(sendRequest()));
    expect(error.code).toBe('waystone-shared-confirmation-refused');
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['a string', 'confirmed'],
    ['no challengeId', { response: {} }],
    ['an empty challengeId', { challengeId: '', response: {} }],
    ['neither response nor signature', { challengeId: 'c' }],
    ['a null response', { challengeId: 'c', response: null }],
    ['an empty signature', { challengeId: 'c', signature: '' }],
  ])('signs nothing for an answer with %s', async (_name, answer) => {
    const { wallet, api, confirmPayment } = await registeredSetup();
    confirmPayment.mockResolvedValueOnce(answer as WalletTransactionConfirmation);
    expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-shared-confirmation-refused');
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it('signs nothing when the user cancels the ceremony', async () => {
    const { wallet, api, confirmPayment } = await registeredSetup();
    const refusal = new Error('cancelled');
    confirmPayment.mockRejectedValueOnce(refusal);
    const error = await failure(() => wallet.send(sendRequest()));
    expect(error.code).toBe('waystone-shared-confirmation-refused');
    expect(error.cause).toBe(refusal);
    expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
  });

  it.each(['TransactionConfirmationRequired', 'TransactionConfirmationInvalid'])(
    'reports a submit refused with %s as a rejected confirmation',
    async (code) => {
      const { wallet, api } = await registeredSetup();
      const refusal = new ApiException(code === 'TransactionConfirmationRequired' ? 403 : 400, 'no', code);
      api.waystoneLiveSubmit.mockRejectedValueOnce(refusal);
      const error = await failure(() => wallet.send(sendRequest()));
      expect(error.code).toBe('waystone-shared-confirmation-rejected');
      expect(error.cause).toBe(refusal);
    },
  );

  it('keeps a submit failure without a cause as a failed request', async () => {
    const { wallet, api } = await registeredSetup();
    api.waystoneLiveSubmit.mockRejectedValueOnce(undefined);
    expect((await failure(() => wallet.send(sendRequest()))).code).toBe('waystone-request-failed');
  });

  it('takes the established passkey gate unchanged: confirm/begin of BitcoinRegtest bound to the device txid', async () => {
    const parts = await registeredSetup();
    const CREDENTIAL = new Uint8Array([9, 9, 9]);
    let payment: { blockchain: string; prepareId: string; txid: string } | undefined;
    const bitcoinConfirmBegin = jest.fn(async () => {
      // wallet-api's challenge, built independently: 32 random bytes, then SHA-256 of the lines of the payment.
      const text = ['dfx-wallet-transaction-confirmation:v1', 'BitcoinRegtest', 'prep-1', payment?.txid].join('\n');
      const challenge = new Uint8Array(64);
      challenge.set(new Uint8Array(randomBytes(32)), 0);
      challenge.set(new Uint8Array(createHash('sha256').update(text, 'utf8').digest()), 32);
      return {
        challenge: base64UrlEncode(challenge),
        challengeId: 'challenge-id',
        rpId: RP_IDS.dev,
        allowCredentials: [{ id: 'CQkJ', type: 'public-key' }],
        prepareId: 'prep-1',
        txid: payment?.txid,
      };
    });
    const assertion = { id: 'CQkJ', rawId: 'CQkJ', type: 'public-key', response: {}, clientExtensionResults: {} };
    const ceremonies = {
      rpId: RP_IDS.dev,
      assert: jest.fn(async () => ({
        credentialId: CREDENTIAL,
        assertion,
        prfOutput: new Uint8Array(32),
        prfSecond: new Uint8Array(32),
      })),
    };
    const auth = new WalletApiAuth({
      api: { bitcoinConfirmBegin } as unknown as WalletApi,
      ceremonies: ceremonies as unknown as PasskeyCeremonies,
      env: 'dev',
      regtestEnvs: ['dev'],
    });
    // The gate of BitcoinSend takes the Waystone payment as it is (a ConfirmableBitcoinPayment).
    const gate: TransactionConfirmer = (p) => auth.transactionConfirmation('session', p, CREDENTIAL);
    const confirmPayment: WaystoneSharedConfirmer = gate;
    parts.confirmPayment.mockImplementationOnce(async (p) => {
      payment = p;
      return confirmPayment(p);
    });

    await parts.wallet.send(sendRequest());
    expect(bitcoinConfirmBegin).toHaveBeenCalledWith('BitcoinRegtest', 'prep-1', 'session');
    const submitted = parts.api.waystoneLiveSubmit.mock.calls[0][0];
    expect(submitted.confirmation).toEqual({ challengeId: 'challenge-id', response: assertion });
    const preparedHex = ((await parts.api.waystoneLivePrepare.mock.results[0].value) as WalletWaystoneLivePrepare)
      .unsignedTx;
    expect(payment?.txid).toBe(independentTxid(preparedHex));
    expect(bytesToHex(serializeRawTx(parseRawTx(hexToBytes(submitted.signedTx)), false))).toBe(preparedHex);
  });

  it('computes the txid of a known transaction (rawTxid against the genesis coinbase)', () => {
    expect(rawTxid(parseRawTx(hexToBytes(GENESIS_TX)))).toBe(GENESIS_TXID);
    expect(independentTxid(GENESIS_TX)).toBe(GENESIS_TXID);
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

  it('runs the same for a password session: created, locked, unlocked on another device, and it pays', async () => {
    const server = new FakeWalletServer();
    // A fast stand-in for Argon2id, as in the password wallet's own tests.
    const argon2id = async (password: Uint8Array, salt: Uint8Array) =>
      new Uint8Array(createHash('sha256').update(password).update(salt).digest());
    const passwordWallet = () =>
      new PasswordWallet(
        { api: server.api, bitcoinNetwork: 'testnet4', argon2id },
        { token: 'wallet-token', walletAccountId: '00000000-0000-4000-8000-0000000000a1' },
      );
    const created = await passwordWallet().create('first password 1');
    const createdAddress = new WaystoneSharedWallet({ ...baseOptions(), keys: created }).ownAddress;
    created.wipe(); // the lock
    const unlocked = await passwordWallet().unlock('first password 1'); // another device, or after a reload
    const passwordShared = new WaystoneSharedWallet({ ...baseOptions(), keys: unlocked });
    expect(passwordShared.ownAddress).toBe(createdAddress);
    expect(passwordShared.ownAddress).not.toBe(VECTOR.address);

    // The ring the password unlocked pays, with the same passkey confirmation as a PRF session.
    const parts = setup({ keys: unlocked });
    expect(parts.wallet.ownAddress).toBe(createdAddress);
    await expectPays(parts);
  });

  it('runs the same for a PRF session: the ring of the passkey output pays', async () => {
    const prfRing = ring(mnemonicFromPrfV1(new Uint8Array(32).fill(7)));
    const parts = setup({ keys: prfRing });
    expect(parts.wallet.ownAddress).not.toBe(VECTOR.address);
    await expectPays(parts);
  });
});

/** Registers, sends and checks that every witness of the submitted payment is valid under the wallet's own key. */
async function expectPays(parts: ReturnType<typeof setup>): Promise<void> {
  await parts.wallet.address();
  expect(parts.api.waystoneLiveAddress.mock.calls[0][0]).toMatchObject({
    address: parts.wallet.ownAddress,
    stableAddress: true,
  });
  const result = await parts.wallet.send(sendRequest());
  const submitted = parts.api.waystoneLiveSubmit.mock.calls[0][0];
  expect(submitted.confirmation).toEqual(PASSKEY);
  const signed = parseRawTx(hexToBytes(submitted.signedTx));
  const script = hexToBytes(parts.spk);
  const prevouts = [
    { amount: 10_000n, script },
    { amount: 20_000n, script },
  ];
  signed.inputs.forEach((_, index) => expect(checkWaystoneDemoInput(signed, index, prevouts).valid).toBe(true));
  expect(result.status).toBe('queued');
  expect(result.txid).toBe(result.confirmedTxid);
}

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
    regtestEnvs: ['dev'],
    config: ON,
    confirmPayment: async () => PASSKEY,
  };
}

function sendRequest() {
  return { destination: DESTINATION, amountSats: 25_000 };
}
