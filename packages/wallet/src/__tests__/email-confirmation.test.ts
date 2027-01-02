import type { WalletApi, WalletEmailTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException, isConfirmationKeyMissing } from '@dfx.swiss/core';
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha2';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import {
  Argon2idFunction,
  BitcoinSend,
  EmailPasswordWallet,
  KeyRing,
  bitcoinPsbtTxid,
  confirmWithPassword,
  emailConfirmationMessage,
  emailPasswordConfirmer,
  transactionConfirmationDigest,
} from '../index';
import type { PreparedBitcoinCancel, PreparedBitcoinSend } from '../session/bitcoin-send';
import type { SignedBitcoinTransaction } from '../signing/bitcoin-psbt';
import { base64UrlDecode, base64UrlEncode, concatBytes } from '../util/bytes';
import { FakeWalletServer } from './helpers/fake-wallet-server';
import { once } from './helpers/once';

// The confirmation of an e-mail account (owner decision of 2026-12-15; wallet-api#176, README "Transaction
// confirmation", "E-mail accounts"): the e-mail session begins the confirmation like a passkey session, checks the
// challenge, asks for the wallet password and checks it on the device (PasswordWallet.slotKeyFromPassword), then
// signs the domain and the 64 challenge bytes with the Ed25519 key it derives with the begin's keyParameters. A wrong
// password signs nothing and releases the prepared payment.

const EMAIL = 'user@example.com';
const PASSWORD = 'first password 1';
const NEW_PASSWORD = 'second password 2';
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PREPARE_ID = '77777777-7777-4777-8777-777777777777';
const BEGIN = `POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/${PREPARE_ID}/confirm/begin`;

function psbt(): string {
  const tx = new Transaction();
  tx.addInput({
    txid: new Uint8Array(32).fill(3),
    index: 0,
    witnessUtxo: { script: new Uint8Array([0x00, 0x14, ...new Uint8Array(20).fill(1)]), amount: 10_000n },
  });
  tx.addOutput({ script: new Uint8Array([0x00, 0x14, ...new Uint8Array(20).fill(2)]), amount: 9_000n });
  return base64.encode(tx.toPSBT(0));
}
const PSBT = psbt();
const TXID = bitcoinPsbtTxid(PSBT);
const PAYMENT = { blockchain: 'BitcoinRegtest' as const, prepareId: PREPARE_ID, txid: TXID };
const PARAMS = { addresses: ['a'], changeAddress: 'c', destination: 'd', amount: 1000 };
const FLOOR_KDF = {
  name: 'argon2id' as const,
  version: 19 as const,
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1 as const,
  salt: 'AQIDBAUGBwgJCgsMDQ4PEA',
};

/** A fast Argon2id stand-in that keeps its outputs (they must be wiped once used). */
function fastArgon(): Argon2idFunction & { outputs: Uint8Array[] } {
  const fn = (async (password: Uint8Array, salt: Uint8Array) => {
    const output = sha256(concatBytes(password, new Uint8Array([0]), salt));
    fn.outputs.push(output);
    return output;
  }) as Argon2idFunction & { outputs: Uint8Array[] };
  fn.outputs = [];
  return fn;
}

/** A registered e-mail session and its server, which binds `confirm/begin` to TXID. */
async function emailSession() {
  const server = new FakeWalletServer();
  server.confirmTxid = TXID;
  const argon2id = fastArgon();
  const email = new EmailPasswordWallet({ api: server.api, bitcoinNetwork: 'testnet4', argon2id });
  const signIn = await email.register({ email: EMAIL, password: PASSWORD });
  server.requests.length = 0;
  argon2id.outputs.length = 0;
  return { server, email, signIn, argon2id };
}

/** Whether `confirmation` is a valid signature of the server's challenge with the account's stored public key. */
function verifies(server: FakeWalletServer, confirmation: WalletEmailTransactionConfirmation): boolean {
  const challenge = base64UrlDecode(server.confirmChallenges.get(confirmation.challengeId) as string);
  const key = base64UrlDecode(server.emailAccounts.get(EMAIL)?.confirmPublicKey as string);
  return ed25519.verify(base64UrlDecode(confirmation.signature), emailConfirmationMessage(challenge), key);
}

/** A BitcoinSend with the given gate whose prepare, prepareCancel and sign are stand-ins. */
function setup(confirmTransaction: ReturnType<typeof emailPasswordConfirmer>) {
  const api = {
    bitcoinSubmit: jest.fn(async () => ({ txid: TXID, prepareId: PREPARE_ID, alreadySubmitted: false })),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
  };
  const send = new BitcoinSend({
    api: api as unknown as WalletApi,
    keys: KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' }),
    token: 'email-token',
    now: () => Date.parse('2026-11-28T00:00:00.000Z'),
    submitBackoffMs: () => 0,
    confirmTransaction,
  });
  const prepared = () =>
    ({
      blockchain: 'BitcoinRegtest',
      prepare: { prepareId: PREPARE_ID, expiresAt: '2026-11-28T00:10:00.000Z', psbt: PSBT, txid: TXID },
    }) as unknown as PreparedBitcoinSend;
  jest.spyOn(send, 'prepare').mockImplementation(async () => prepared());
  jest.spyOn(send, 'prepareCancel').mockImplementation(async () => prepared() as unknown as PreparedBitcoinCancel);
  const sign = jest
    .spyOn(send, 'sign')
    .mockImplementation(() => ({ hex: '00', txid: TXID }) as SignedBitcoinTransaction);
  return { api, send, sign, review: jest.fn(async () => true) };
}

function paths(server: FakeWalletServer): string[] {
  return server.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`);
}

/** A gate over a stub begin answer, for the shapes the fake server does not answer. */
async function gateOver(answer: Record<string, unknown>) {
  const { signIn } = await emailSession();
  const challenge = base64UrlEncode(concatBytes(new Uint8Array(32).fill(5), transactionConfirmationDigest(PAYMENT)));
  const api = {
    bitcoinConfirmBegin: jest.fn(async () => ({
      challenge,
      challengeId: 'c',
      prepareId: PREPARE_ID,
      txid: TXID,
      ...answer,
    })),
  };
  const askPassword = jest.fn(async () => PASSWORD);
  const gate = emailPasswordConfirmer({
    api: api as unknown as WalletApi,
    wallet: signIn.wallet,
    token: signIn.token,
    askPassword,
    argon2id: fastArgon(),
  });
  return { gate, askPassword, api };
}

describe('the e-mail gate of a payment (EmailPasswordWallet.transactionConfirmer)', () => {
  it('begins, checks the challenge and the password, and sends the Ed25519 signature with the submit', async () => {
    for (const flow of ['send', 'cancel'] as const) {
      const { server, email, signIn, argon2id } = await emailSession();
      const askPassword = jest.fn(async () => PASSWORD);
      const gate = email.transactionConfirmer({ wallet: signIn.wallet, token: signIn.token, askPassword });
      const { api, send, sign, review } = setup(gate);
      if (flow === 'send') await send.send(PARAMS, review);
      else await send.cancelPayment('f'.repeat(64), review);

      expect(askPassword).toHaveBeenCalledWith(PAYMENT);
      expect(sign).toHaveBeenCalledTimes(1);
      // The begin, then the password check (the stored seed); no prelogin: the begin carries the key's parameters.
      expect(paths(server)).toEqual([BEGIN, 'GET /v1/wallet/seed']);
      expect(server.requests[0].headers.Authorization).toBe('Bearer email-token');
      const [, body] = api.bitcoinSubmit.mock.calls[0] as unknown as [
        string,
        { confirmation: WalletEmailTransactionConfirmation },
      ];
      expect(Object.keys(body.confirmation).sort()).toEqual(['challengeId', 'signature']);
      expect(body.confirmation.challengeId).toBe('challenge-1');
      expect(base64UrlDecode(body.confirmation.signature)).toHaveLength(64);
      expect(verifies(server, body.confirmation)).toBe(true);
      // The password check and the confirmation key each ran Argon2id once; both outputs are wiped.
      expect(argon2id.outputs).toHaveLength(2);
      expect(argon2id.outputs.every((output) => output.every((byte) => byte === 0))).toBe(true);
      expect(server.requests.some((request) => (request.body ?? '').includes(PASSWORD))).toBe(false);
    }
  });

  it('signs nothing and releases the payment for a wrong password (payment and cancellation)', async () => {
    for (const flow of ['send', 'cancel'] as const) {
      const { server, email, signIn, argon2id } = await emailSession();
      const gate = email.transactionConfirmer({
        wallet: signIn.wallet,
        token: signIn.token,
        askPassword: async () => 'wrong password 9',
      });
      const { api, send, sign, review } = setup(gate);
      const run = flow === 'send' ? send.send(PARAMS, review) : send.cancelPayment('f'.repeat(64), review);
      await expect(run).rejects.toMatchObject({ reason: 'slot-auth-failed' });
      expect(sign).not.toHaveBeenCalled();
      expect(api.bitcoinSubmit).not.toHaveBeenCalled();
      expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'email-token');
      expect(paths(server)).toEqual([BEGIN, 'GET /v1/wallet/seed']);
      // Only the password check ran Argon2id: no confirmation key was derived.
      expect(argon2id.outputs).toHaveLength(1);
    }
  });

  it('signs nothing when the user gives no password', async () => {
    for (const answer of [undefined, '']) {
      const { server, email, signIn } = await emailSession();
      const gate = email.transactionConfirmer({
        wallet: signIn.wallet,
        token: signIn.token,
        askPassword: async () => answer,
      });
      const { api, send, sign, review } = setup(gate);
      await expect(send.send(PARAMS, review)).rejects.toMatchObject({ code: 'confirmation-cancelled' });
      expect(sign).not.toHaveBeenCalled();
      expect(api.bitcoinCancelPrepare).toHaveBeenCalled();
      expect(paths(server)).toEqual([BEGIN]);
    }
  });

  it('refuses a challenge that is not bound to this payment before it asks for the password', async () => {
    const { server, email, signIn, argon2id } = await emailSession();
    server.confirmTxid = 'cd'.repeat(32);
    const askPassword = jest.fn(async () => PASSWORD);
    const { send, sign, review } = setup(
      email.transactionConfirmer({ wallet: signIn.wallet, token: signIn.token, askPassword }),
    );
    await expect(send.send(PARAMS, review)).rejects.toMatchObject({ code: 'confirmation-mismatch' });
    expect(askPassword).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(argon2id.outputs).toHaveLength(0);
  });

  it.each([
    ['no key parameters (a passkey account)', { allowCredentials: [] }],
    [
      'another algorithm',
      { keyParameters: { kdf: FLOOR_KDF, algorithm: 'secp256k1', keyInfo: 'dfx-wallet-email-confirm-v1' } },
    ],
    ['another key info', { keyParameters: { kdf: FLOOR_KDF, algorithm: 'Ed25519', keyInfo: 'other' } }],
  ])('refuses a begin answer with %s before it asks for the password', async (_name, answer) => {
    const { gate, askPassword } = await gateOver(answer);
    await expect(gate(PAYMENT)).rejects.toMatchObject({ code: 'confirmation-mismatch' });
    expect(askPassword).not.toHaveBeenCalled();
  });

  it('confirms only a begin of kind password (or none, an older wallet-api) and refuses a passkey one', async () => {
    const keyParameters = { kdf: FLOOR_KDF, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' };
    for (const kind of ['passkey', 'other', null]) {
      const { gate, askPassword } = await gateOver({ kind, keyParameters });
      await expect(gate(PAYMENT)).rejects.toMatchObject({
        code: 'confirmation-mismatch',
        message: 'The confirmation was begun for another kind than the password',
      });
      expect(askPassword).not.toHaveBeenCalled();
    }
    for (const kind of ['password', undefined]) {
      const { gate, askPassword } = await gateOver({ kind, keyParameters });
      await expect(gate(PAYMENT)).resolves.toMatchObject({ challengeId: 'c' });
      expect(askPassword).toHaveBeenCalledWith(PAYMENT);
    }
  });

  it('reads the begin once: the key parameters it checked are the ones it derives with', async () => {
    const keyParameters = { kdf: FLOOR_KDF, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' };
    const answer = { kind: 'password', keyParameters };
    const { gate, api } = await gateOver(answer);
    const expected = await gate(PAYMENT);
    api.bitcoinConfirmBegin.mockResolvedValueOnce(once(await api.bitcoinConfirmBegin()));
    await expect(gate(PAYMENT)).resolves.toEqual(expected);
  });

  it('does not read a field of the begin it does not use, also one whose getter throws', async () => {
    const keyParameters = { kdf: FLOOR_KDF, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' };
    const { gate, api } = await gateOver({ kind: 'password', keyParameters });
    const get = () => {
      throw new TypeError('secret');
    };
    const answer = Object.defineProperty(await api.bitcoinConfirmBegin(), 'expiresAt', { get, enumerable: true });
    api.bitcoinConfirmBegin.mockResolvedValueOnce(answer);
    await expect(gate(PAYMENT)).resolves.toMatchObject({ challengeId: 'c' });
  });

  it('reads the payment once, and shows its three fields alone', async () => {
    const keyParameters = { kdf: FLOOR_KDF, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' };
    const { gate, askPassword } = await gateOver({ keyParameters });
    await expect(gate(once({ ...PAYMENT, other: 'field' }))).resolves.toMatchObject({ challengeId: 'c' });
    expect(askPassword.mock.calls).toEqual([[PAYMENT]]);
  });

  it('checks and shows the payment it was asked for, whatever is changed while it waits', async () => {
    const keyParameters = { kdf: FLOOR_KDF, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' };
    const { gate, askPassword, api } = await gateOver({ keyParameters });
    const answer = await api.bitcoinConfirmBegin();
    const payment = { ...PAYMENT };
    api.bitcoinConfirmBegin.mockImplementationOnce(async () => {
      Object.assign(payment, { prepareId: 'another', txid: 'cd'.repeat(32) });
      return answer;
    });
    await expect(gate(payment)).resolves.toMatchObject({ challengeId: 'c' });
    expect(askPassword).toHaveBeenCalledWith(PAYMENT);
  });

  it('refuses Argon2id parameters below the floor in the key parameters and signs nothing', async () => {
    const { gate } = await gateOver({
      keyParameters: {
        kdf: { ...FLOOR_KDF, memoryKiB: 8 },
        algorithm: 'Ed25519',
        keyInfo: 'dfx-wallet-email-confirm-v1',
      },
    });
    await expect(gate(PAYMENT)).rejects.toMatchObject({ code: 'kdf-too-weak' });
  });

  it('signs with the new key after a password change, which wallet-api then holds', async () => {
    const { server, email, signIn } = await emailSession();
    const before = server.emailAccounts.get(EMAIL)?.confirmPublicKey;
    await email.changePassword({
      wallet: signIn.wallet,
      email: EMAIL,
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(server.emailAccounts.get(EMAIL)?.confirmPublicKey).not.toBe(before);
    const gate = email.transactionConfirmer({
      wallet: signIn.wallet,
      token: signIn.token,
      askPassword: async () => NEW_PASSWORD,
    });
    const confirmation = (await gate(PAYMENT)) as WalletEmailTransactionConfirmation;
    expect(verifies(server, confirmation)).toBe(true);
    // Ed25519 is deterministic: the same challenge again gives the same signature, under a challenge id of its own.
    const again = (await gate(PAYMENT)) as WalletEmailTransactionConfirmation;
    expect(again.signature).toBe(confirmation.signature);
    expect(again.challengeId).not.toBe(confirmation.challengeId);
  });
});

describe('an e-mail account without a confirmation key (409 ConfirmationKeyMissing)', () => {
  it('rejects at the begin, asks no password, signs nothing, releases the payment and tells the app to sign in again', async () => {
    const { server, email, signIn } = await emailSession();
    delete (server.emailAccounts.get(EMAIL) as { confirmPublicKey?: string }).confirmPublicKey;
    const askPassword = jest.fn(async () => PASSWORD);
    const { api, send, sign, review } = setup(
      email.transactionConfirmer({ wallet: signIn.wallet, token: signIn.token, askPassword }),
    );
    const error = await send.send(PARAMS, review).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiException);
    expect(error).toMatchObject({ statusCode: 409, code: 'ConfirmationKeyMissing' });
    expect(isConfirmationKeyMissing(error)).toBe(true);
    expect(askPassword).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'email-token');
  });

  it('is repaired by a new login, which sends the key; the next confirmation verifies', async () => {
    const { server, email } = await emailSession();
    const account = server.emailAccounts.get(EMAIL) as { confirmPublicKey?: string };
    const registeredKey = account.confirmPublicKey;
    delete account.confirmPublicKey;
    const again = await email.login({ email: EMAIL, password: PASSWORD });
    expect(account.confirmPublicKey).toBe(registeredKey);
    const gate = email.transactionConfirmer({
      wallet: again.wallet,
      token: again.token,
      askPassword: async () => PASSWORD,
    });
    expect(verifies(server, (await gate(PAYMENT)) as WalletEmailTransactionConfirmation)).toBe(true);
  });
});

describe('confirmWithPassword: every other confirmation of an e-mail session (sell, signing, opening)', () => {
  it('resolves for the right password and passes the subject to the prompt', async () => {
    const { signIn } = await emailSession();
    const askPassword = jest.fn(async () => PASSWORD);
    await expect(
      confirmWithPassword({ wallet: signIn.wallet, askPassword, subject: { kind: 'sell' } }),
    ).resolves.toBeUndefined();
    expect(askPassword).toHaveBeenCalledWith({ kind: 'sell' });
  });

  it('rejects a wrong or missing password', async () => {
    const { signIn } = await emailSession();
    await expect(
      confirmWithPassword({ wallet: signIn.wallet, askPassword: async () => 'wrong password 9', subject: 'opening' }),
    ).rejects.toMatchObject({ reason: 'slot-auth-failed' });
    await expect(
      confirmWithPassword({ wallet: signIn.wallet, askPassword: async () => undefined, subject: 'signing' }),
    ).rejects.toMatchObject({ code: 'confirmation-cancelled' });
  });
});
