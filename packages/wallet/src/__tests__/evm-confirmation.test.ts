import { ApiException, type WalletEmailTransactionConfirmation, type WalletSubmitConfirmation } from '@dfx.swiss/core';
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha2';
import { createHash } from 'node:crypto';
import { RP_IDS } from '../config/environment';
import {
  Argon2idFunction,
  ConfirmableEvmPayment,
  EmailPasswordWallet,
  emailConfirmationMessage,
  emailEvmConfirmer,
  EVM_CONFIRMATION_DOMAIN,
  evmConfirmationDigest,
  EvmSend,
  EvmSendParams,
  EvmTransactionConfirmer,
  KeyRing,
  WalletApiAuth,
} from '../index';
import type { PasskeyCeremonies } from '../passkey/ceremonies';
import { base64UrlDecode, base64UrlEncode, concatBytes } from '../util/bytes';
import derivation from './fixtures/derivation-v1.json';
import { FakeEvm } from './helpers/fake-evm';
import { FakeWalletServer } from './helpers/fake-wallet-server';

// The confirmation of an EVM payment for each kind of session: the passkey of a PRF and of a password session, and the
// wallet password of an e-mail account. Each runs through `EvmSend`, which signs only after it.

const KEYS = KeyRing.fromMnemonic(derivation.vectors[0].mnemonic, { bitcoinNetwork: 'mainnet' });
const PREPARE_ID = '00000000-0000-4000-8000-000000000001';
const CREDENTIAL = new Uint8Array([9, 9, 9]);
const EMAIL = 'user@example.com';
const PASSWORD = 'first password 1';
const PARAMS: EvmSendParams = {
  network: 'Ethereum',
  asset: 'native',
  recipient: '0x3535353535353535353535353535353535353535',
  amount: 1n,
  fee: 'normal',
};

function setup<C extends WalletSubmitConfirmation>(
  server: FakeWalletServer,
  confirmTransaction: EvmTransactionConfirmer<C>,
) {
  const evm = new FakeEvm(server, KEYS.evm(0).address);
  const send = new EvmSend<C>({
    api: server.api,
    keys: KEYS,
    env: 'loc',
    token: 'session',
    confirmTransaction,
    submitBackoffMs: () => 0,
  });
  return { evm, send };
}

const throwing = () => {
  throw new TypeError('secret');
};
/** `value` with a getter that throws in place of the field `name`. */
const broken = <T extends object>(value: T, name: string): T =>
  Object.defineProperty({ ...value }, name, { get: throwing, enumerable: true });
const UNREADABLE = { code: 'evm-unreadable-input', message: 'The given object cannot be read' };
const GIVEN: ConfirmableEvmPayment = { network: 'Ethereum', prepareId: PREPARE_ID, signingHash: '0x' };
const NO_TEXT = { code: 'evm-invalid-intent', message: 'A field that has to be a text is none' };
/** `GIVEN` with each of its fields, one at a time, as something that is no text. */
const NOT_TEXTS = ['network', 'prepareId', 'signingHash'].flatMap((name) =>
  [undefined, null, 7, ['0x'], { toLowerCase: () => '0x' }].map(
    (value) => ({ ...GIVEN, [name]: value }) as ConfirmableEvmPayment,
  ),
);

function expectNothingSent(evm: FakeEvm) {
  expect(evm.submitted).toEqual([]);
  expect(evm.released).toEqual([PREPARE_ID]);
}

describe('the confirmation digest of an EVM payment', () => {
  it('is stated exactly as wallet-api builds it', () => {
    expect(EVM_CONFIRMATION_DOMAIN).toBe('dfx-wallet-evm-confirmation:v1');
    const signingHash = `0x${'ab'.repeat(32)}`;
    const text = `dfx-wallet-evm-confirmation:v1\nArbitrum\n${PREPARE_ID}\n${signingHash}`;
    const expected = createHash('sha256').update(text).digest();
    const digest = evmConfirmationDigest({ network: 'Arbitrum', prepareId: PREPARE_ID, signingHash });
    expect(Buffer.from(digest)).toEqual(expected);
    const upper = {
      network: 'Arbitrum' as const,
      prepareId: PREPARE_ID.toUpperCase(),
      signingHash: `0x${'AB'.repeat(32)}`,
    };
    expect(Buffer.from(evmConfirmationDigest(upper))).toEqual(expected);
  });
});

describe('a passkey session', () => {
  const assertion = { id: 'CQkJ', rawId: 'CQkJ', type: 'public-key', response: {}, clientExtensionResults: {} };

  function passkey(answer: object = { prfOutput: new Uint8Array(32).fill(1) }) {
    const server = new FakeWalletServer();
    const ceremonies = {
      rpId: RP_IDS.stg,
      assert: jest.fn(async (_options: object) => ({ credentialId: CREDENTIAL, assertion, ...answer })),
    };
    const auth = new WalletApiAuth({
      api: server.api,
      ceremonies: ceremonies as unknown as PasskeyCeremonies,
      env: 'loc',
    });
    const gate = (payment: ConfirmableEvmPayment) => auth.evmTransactionConfirmation('session', payment, CREDENTIAL);
    return { server, auth, ceremonies, ...setup(server, gate) };
  }

  it.each([
    ['PRF', { prfOutput: new Uint8Array(32).fill(1), prfSecond: new Uint8Array(32).fill(2) }],
    // The passkey of a password wallet has no PRF output, and confirms all the same.
    ['password', { backupEligible: true, backedUp: true }],
  ])('of a %s wallet confirms the payment this device checked, then signs', async (_kind, answer) => {
    const { evm, send, ceremonies } = passkey(answer);
    // wallet-api names no end of the confirmation; one that is there all the same is not handed on.
    evm.beginExtra = { expiresAt: '2099-01-01T00:00:00.000Z' };
    const { signed } = await send.send(PARAMS, () => true);
    expect(evm.log).toEqual(['account', 'prepare', `begin:${PREPARE_ID}`, 'submit']);
    expect(ceremonies.assert).toHaveBeenCalledWith({
      challenge: base64UrlDecode(evm.challenge),
      credentialId: CREDENTIAL,
      continueCeremony: true,
      withoutPrf: true,
    });
    expect(evm.submitted[0].confirmation).toEqual({ challengeId: 'evm-challenge', response: assertion });
    expect(signed.confirmation).toEqual({ challengeId: 'evm-challenge', response: assertion });
  });

  it('confirms a speed-up and a cancel each with a ceremony of its own', async () => {
    const { send, ceremonies } = passkey();
    await send.send(PARAMS, () => true);
    await send.speedUp({ network: 'Ethereum', prepareId: PREPARE_ID, fee: 'fast' }, () => true);
    await send.cancelPayment({ network: 'Ethereum', prepareId: PREPARE_ID }, () => true);
    expect(ceremonies.assert).toHaveBeenCalledTimes(3);
  });

  it.each<[title: string, change: object]>([
    ['another payment', { prepareId: '00000000-0000-4000-8000-000000000002' }],
    ['no payment', { prepareId: undefined }],
    ['the kind of an e-mail account', { kind: 'password' }],
    ['a kind the device does not know', { kind: 'other' }],
    ['no kind', { kind: undefined }],
    ['a challenge for another transaction', { challenge: base64UrlEncode(new Uint8Array(64).fill(5)) }],
    ['a challenge that is too short', { challenge: base64UrlEncode(new Uint8Array(32).fill(5)) }],
    ['a challenge that cannot be read', { challenge: '***' }],
  ])('asks for no passkey and signs nothing when the begin names %s', async (_title, change) => {
    const { evm, send, ceremonies } = passkey();
    evm.change.begin = (answer) => ({ ...answer, ...change });
    await expect(send.send(PARAMS, () => true)).rejects.toMatchObject({ code: 'confirmation-mismatch' });
    expect(ceremonies.assert).not.toHaveBeenCalled();
    expectNothingSent(evm);
  });

  it('asks for no passkey and signs nothing when the begin has no answer or one that cannot be read', async () => {
    for (const [begin, code] of [
      [() => null, 'confirmation-mismatch'],
      [(answer: object) => Object.defineProperty(answer, 'kind', { get: throwing }), 'evm-unreadable-input'],
    ] as const) {
      const { evm, send, ceremonies } = passkey();
      evm.change.begin = begin;
      await expect(send.send(PARAMS, () => true)).rejects.toMatchObject({ code });
      expect(ceremonies.assert).not.toHaveBeenCalled();
      expectNothingSent(evm);
    }
  });

  it('confirms over a field of the begin it does not use, also one whose getter throws', async () => {
    const { evm, send } = passkey();
    evm.change.begin = (answer) => broken(answer, 'expiresAt');
    const { signed } = await send.send(PARAMS, () => true);
    expect(signed.confirmation).toEqual({ challengeId: 'evm-challenge', response: assertion });
  });

  it('begins nothing for a payment that cannot be read', async () => {
    const { server, auth, ceremonies } = passkey();
    for (const name of ['network', 'prepareId', 'signingHash']) {
      const run = auth.evmTransactionConfirmation('session', broken(GIVEN, name), CREDENTIAL);
      await expect(run).rejects.toMatchObject(UNREADABLE);
    }
    expect(server.requests).toEqual([]);
    expect(ceremonies.assert).not.toHaveBeenCalled();
  });

  it.each([
    ['PRF', undefined],
    ['password', { backupEligible: true, backedUp: true }],
  ])('of a %s wallet begins nothing for a payment with a field that is no text', async (_kind, answer) => {
    const { server, auth, ceremonies } = passkey(answer);
    for (const payment of NOT_TEXTS) {
      const run = auth.evmTransactionConfirmation('session', payment, CREDENTIAL);
      await expect(run).rejects.toMatchObject(NO_TEXT);
    }
    expect(server.requests).toEqual([]);
    expect(ceremonies.assert).not.toHaveBeenCalled();
  });

  it('signs nothing while wallet-api has the confirmation off, and passes any other refusal on', async () => {
    for (const [code, expected] of [
      ['WalletFeatureDisabled', { code: 'confirmation-unavailable', cause: expect.any(ApiException) }],
      ['WalletFamilyDisabled', { code: 'WalletFamilyDisabled', statusCode: 403 }],
    ] as const) {
      const { evm, send, ceremonies } = passkey();
      evm.failures.begin = [{ status: 403, code }];
      await expect(send.send(PARAMS, () => true)).rejects.toMatchObject(expected);
      expect(ceremonies.assert).not.toHaveBeenCalled();
      expectNothingSent(evm);
    }
  });

  it('refuses the assertion of another passkey, and confirms nothing without the passkey of the session', async () => {
    const { evm, send, auth } = passkey({ credentialId: new Uint8Array([7]) });
    await expect(send.send(PARAMS, () => true)).rejects.toMatchObject({ code: 'credential-mismatch' });
    expectNothingSent(evm);
    const payment = { network: 'Ethereum' as const, prepareId: PREPARE_ID, signingHash: '0x' };
    await expect(auth.evmTransactionConfirmation('session', payment, new Uint8Array(0))).rejects.toMatchObject({
      code: 'credential-required',
    });
  });
});

describe('an e-mail account', () => {
  const fast: Argon2idFunction = async (password, salt) => sha256(concatBytes(password, new Uint8Array([0]), salt));

  async function email(askPassword: (payment: ConfirmableEvmPayment) => Promise<string | undefined>) {
    const server = new FakeWalletServer();
    const account = new EmailPasswordWallet({ api: server.api, bitcoinNetwork: 'testnet4', argon2id: fast });
    const { wallet, token } = await account.register({ email: EMAIL, password: PASSWORD });
    const stored = server.emailAccounts.get(EMAIL) as { kdf: object; confirmPublicKey: string };
    const flow = setup(server, account.evmTransactionConfirmer({ wallet, token, askPassword }));
    flow.evm.beginExtra = {
      kind: 'password',
      keyParameters: { kdf: stored.kdf, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' },
    };
    return { server, account, wallet, token, stored, ...flow };
  }

  it('asks for the password through a method of a class, on its own object', async () => {
    const { server, evm, account, wallet, token } = await email(async () => undefined);
    class Prompt {
      readonly wallet = wallet;
      readonly token = token;
      readonly api = server.api;
      readonly argon2id = fast;
      readonly password = PASSWORD;
      async askPassword(_payment: ConfirmableEvmPayment): Promise<string> {
        return this.password;
      }
    }
    const gates = [account.evmTransactionConfirmer(new Prompt()), emailEvmConfirmer(new Prompt())];
    for (const [i, confirmTransaction] of gates.entries()) {
      const send = new EvmSend({ api: server.api, keys: KEYS, env: 'loc', confirmTransaction });
      await send.send(PARAMS, () => true);
      expect(evm.submitted[i].confirmation).toMatchObject({ challengeId: 'evm-challenge' });
    }
  });

  it('confirms over a field of the begin it does not use, also one whose getter throws', async () => {
    const { evm, send } = await email(async () => PASSWORD);
    evm.change.begin = (answer) => broken(answer, 'expiresAt');
    await send.send(PARAMS, () => true);
    expect(evm.submitted[0].confirmation).toMatchObject({ challengeId: 'evm-challenge' });
  });

  it('asks nothing for an input or a payment that cannot be read', async () => {
    const askPassword = jest.fn(async () => PASSWORD);
    const { server, account, wallet, token } = await email(askPassword);
    const requests = server.requests.length;
    const input = { wallet, token, askPassword };
    for (const name of ['wallet', 'token', 'askPassword']) {
      expect(() => account.evmTransactionConfirmer(broken(input, name))).toThrow(expect.objectContaining(UNREADABLE));
    }
    const own = { ...input, api: server.api, argon2id: fast };
    for (const name of ['api', 'wallet', 'token', 'askPassword', 'argon2id']) {
      await expect(emailEvmConfirmer(broken(own, name))(GIVEN)).rejects.toMatchObject(UNREADABLE);
    }
    for (const name of ['network', 'prepareId', 'signingHash']) {
      await expect(emailEvmConfirmer(own)(broken(GIVEN, name))).rejects.toMatchObject(UNREADABLE);
    }
    expect(askPassword).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(requests);
  });

  it('asks nothing for a payment with a field that is no text', async () => {
    const askPassword = jest.fn(async () => PASSWORD);
    const { server, account, wallet, token } = await email(askPassword);
    const requests = server.requests.length;
    const input = { wallet, token, askPassword };
    const gates = [
      account.evmTransactionConfirmer(input),
      emailEvmConfirmer({ ...input, api: server.api, argon2id: fast }),
    ];
    for (const gate of gates) {
      for (const payment of NOT_TEXTS) await expect(gate(payment)).rejects.toMatchObject(NO_TEXT);
    }
    expect(askPassword).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(requests);
  });

  it('confirms with the wallet password: the signature of the challenge goes with the submit', async () => {
    const askPassword = jest.fn(async (_payment: ConfirmableEvmPayment) => PASSWORD);
    const { server, evm, send, stored } = await email(askPassword);
    const { review } = await send.send(PARAMS, () => true);
    const { signingHash } = review.summary;
    expect(askPassword).toHaveBeenCalledWith({ network: 'Ethereum', prepareId: PREPARE_ID, signingHash });
    const confirmation = evm.submitted[0].confirmation as WalletEmailTransactionConfirmation;
    expect(Object.keys(confirmation).sort()).toEqual(['challengeId', 'signature']);
    const message = emailConfirmationMessage(base64UrlDecode(evm.challenge));
    const key = base64UrlDecode(stored.confirmPublicKey);
    expect(ed25519.verify(base64UrlDecode(confirmation.signature), message, key)).toBe(true);
    expect(server.requests.some(({ body }) => (body ?? '').includes(PASSWORD))).toBe(false);
  });

  it('signs nothing for a wrong password or none', async () => {
    for (const [password, expected] of [
      ['wrong password 9', { reason: 'slot-auth-failed' }],
      ['', { code: 'confirmation-cancelled' }],
      [undefined, { code: 'confirmation-cancelled' }],
    ] as const) {
      const { evm, send } = await email(async () => password);
      await expect(send.send(PARAMS, () => true)).rejects.toMatchObject(expected);
      expectNothingSent(evm);
    }
  });

  it.each<[title: string, change: object]>([
    ['a passkey', { kind: 'passkey' }],
    ['no kind', { kind: undefined }],
    ['no key of the account', { keyParameters: undefined }],
    ['another transaction', { challenge: base64UrlEncode(new Uint8Array(64).fill(5)) }],
  ])('asks for no password when the begin is for %s', async (_title, change) => {
    const askPassword = jest.fn(async () => PASSWORD);
    const { evm, send } = await email(askPassword);
    evm.change.begin = (answer) => ({ ...answer, ...change });
    await expect(send.send(PARAMS, () => true)).rejects.toMatchObject({ code: 'confirmation-mismatch' });
    expect(askPassword).not.toHaveBeenCalled();
    expectNothingSent(evm);
  });

  it('works with emailEvmConfirmer alone', async () => {
    const { server, evm, wallet, token } = await email(async () => undefined);
    const askPassword = async () => PASSWORD;
    const gate = emailEvmConfirmer({ api: server.api, wallet, token, askPassword, argon2id: fast });
    const send = new EvmSend({ api: server.api, keys: KEYS, env: 'loc', confirmTransaction: gate });
    await send.send(PARAMS, () => true);
    expect(evm.submitted[0].confirmation).toMatchObject({ challengeId: 'evm-challenge' });
  });
});
