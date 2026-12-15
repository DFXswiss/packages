import type { WalletApi, WalletEmailTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException, isConfirmKeyMissing } from '@dfx.swiss/core';
import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import {
  Argon2idFunction,
  BitcoinSend,
  BitcoinSubmitError,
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

// The confirmation of an e-mail account (owner decision of 2026-12-15): where the wallet asks for a passkey to confirm,
// an e-mail session confirms with its wallet password, checked on the device with PasswordWallet.slotKeyFromPassword;
// for a prepared payment the password's confirmation key signs the one-time challenge of confirm/begin (BIP340), which
// wallet-api checks with the public key of register. A wrong password signs nothing and releases the prepared payment.

const EMAIL = 'user@example.com';
const PASSWORD = 'first password 1';
const NEW_PASSWORD = 'second password 2';
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PREPARE_ID = '77777777-7777-4777-8777-777777777777';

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

/** Whether `confirmation` is a valid signature of the server's challenge with the account's confirmation key. */
function verifies(server: FakeWalletServer, confirmation: WalletEmailTransactionConfirmation): boolean {
  const challenge = base64UrlDecode(server.confirmChallenges.get(confirmation.challengeId) as string);
  const message = emailConfirmationMessage(challenge, transactionConfirmationDigest(PAYMENT));
  const key = base64UrlDecode(server.emailAccounts.get(EMAIL)?.confirmKey as string);
  return schnorr.verify(base64UrlDecode(confirmation.signature), message, key);
}

/** A BitcoinSend with the given gate whose prepare, prepareCancel and sign are stand-ins. */
function setup(confirmTransaction: ReturnType<typeof emailPasswordConfirmer>) {
  const api = {
    bitcoinSubmit: jest.fn(async () => ({ txid: TXID, prepareId: PREPARE_ID, alreadySubmitted: false })),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
  };
  const send = new BitcoinSend({
    api: api as unknown as WalletApi,
    keys: KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'stg' }),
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

describe('the e-mail gate of a payment (EmailPasswordWallet.transactionConfirmer)', () => {
  it('checks the password, signs the one-time challenge and sends the signature with the submit', async () => {
    for (const flow of ['send', 'cancel'] as const) {
      const { server, email, signIn, argon2id } = await emailSession();
      const askPassword = jest.fn(async () => PASSWORD);
      const gate = email.transactionConfirmer({
        wallet: signIn.wallet,
        token: signIn.token,
        email: EMAIL,
        askPassword,
      });
      const { api, send, sign, review } = setup(gate);
      if (flow === 'send') await send.send(PARAMS, review);
      else await send.cancelPayment('f'.repeat(64), review);

      expect(askPassword).toHaveBeenCalledWith(PAYMENT);
      expect(sign).toHaveBeenCalledTimes(1);
      expect(paths(server)).toEqual([
        'GET /v1/wallet/seed',
        `POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/${PREPARE_ID}/confirm/begin`,
        'POST /v1/wallet/email/prelogin',
      ]);
      expect(server.requests[1].headers.Authorization).toBe('Bearer email-token');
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

  it('signs nothing, asks no challenge and releases the payment for a wrong password (payment and cancellation)', async () => {
    for (const flow of ['send', 'cancel'] as const) {
      const { server, email, signIn } = await emailSession();
      const gate = email.transactionConfirmer({
        wallet: signIn.wallet,
        token: signIn.token,
        email: EMAIL,
        askPassword: async () => 'wrong password 9',
      });
      const { api, send, sign, review } = setup(gate);
      const run = flow === 'send' ? send.send(PARAMS, review) : send.cancelPayment('f'.repeat(64), review);
      await expect(run).rejects.toMatchObject({ reason: 'slot-auth-failed' });
      expect(sign).not.toHaveBeenCalled();
      expect(api.bitcoinSubmit).not.toHaveBeenCalled();
      expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'email-token');
      expect(paths(server)).toEqual(['GET /v1/wallet/seed']);
    }
  });

  it('signs nothing when the user gives no password, and sends nothing', async () => {
    for (const answer of [undefined, '']) {
      const { server, email, signIn } = await emailSession();
      const gate = email.transactionConfirmer({
        wallet: signIn.wallet,
        token: signIn.token,
        email: EMAIL,
        askPassword: async () => answer,
      });
      const { api, send, sign, review } = setup(gate);
      await expect(send.send(PARAMS, review)).rejects.toMatchObject({ code: 'confirmation-cancelled' });
      expect(sign).not.toHaveBeenCalled();
      expect(api.bitcoinCancelPrepare).toHaveBeenCalled();
      expect(server.requests).toHaveLength(0);
    }
  });

  it('refuses a challenge that is not bound to this payment and signs nothing', async () => {
    const { server, email, signIn, argon2id } = await emailSession();
    server.confirmTxid = 'cd'.repeat(32);
    const gate = email.transactionConfirmer({
      wallet: signIn.wallet,
      token: signIn.token,
      email: EMAIL,
      askPassword: async () => PASSWORD,
    });
    const { send, sign, review } = setup(gate);
    await expect(send.send(PARAMS, review)).rejects.toMatchObject({ code: 'confirmation-mismatch' });
    expect(sign).not.toHaveBeenCalled();
    // Only the password check ran Argon2id: no confirmation key was derived for a foreign challenge.
    expect(argon2id.outputs).toHaveLength(1);
    expect(paths(server)).not.toContain('POST /v1/wallet/email/prelogin');
  });

  it('signs with the new key after a password change, which wallet-api then holds', async () => {
    const { server, email, signIn } = await emailSession();
    const before = server.emailAccounts.get(EMAIL)?.confirmKey;
    await email.changePassword({
      wallet: signIn.wallet,
      email: EMAIL,
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(server.emailAccounts.get(EMAIL)?.confirmKey).not.toBe(before);
    const gate = email.transactionConfirmer({
      wallet: signIn.wallet,
      token: signIn.token,
      email: EMAIL,
      askPassword: async () => NEW_PASSWORD,
    });
    const confirmation = (await gate(PAYMENT)) as WalletEmailTransactionConfirmation;
    expect(verifies(server, confirmation)).toBe(true);
  });

  it('refuses an invalid address when the gate is made, and takes fixed aux randomness for tests', async () => {
    const { server, signIn } = await emailSession();
    expect(() =>
      emailPasswordConfirmer({
        api: server.api,
        wallet: signIn.wallet,
        token: signIn.token,
        email: 'nope',
        askPassword: async () => PASSWORD,
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid-email' }));
    const gate = emailPasswordConfirmer({
      api: server.api,
      wallet: signIn.wallet,
      token: signIn.token,
      email: ' User@Example.com ',
      askPassword: async () => PASSWORD,
      argon2id: fastArgon(),
      auxRand: () => new Uint8Array(32),
    });
    const [one, two] = [
      (await gate(PAYMENT)) as WalletEmailTransactionConfirmation,
      (await gate(PAYMENT)) as WalletEmailTransactionConfirmation,
    ];
    // The fake server's challenges have a fixed random part, so with fixed aux randomness the signature is
    // deterministic: the gate passes `auxRand` through. Each begin is still a challenge of its own.
    expect(one.signature).toBe(two.signature);
    expect(one.challengeId).not.toBe(two.challengeId);
    expect(verifies(server, one) && verifies(server, two)).toBe(true);
    expect(JSON.parse(server.requests.find((r) => r.url.endsWith('/email/prelogin'))?.body as string)).toEqual({
      email: EMAIL,
    });
    expect(base64UrlEncode(base64UrlDecode(one.signature))).toBe(one.signature);
  });
});

describe('an e-mail account without a confirmation key (403 ConfirmKeyMissing)', () => {
  const missing = [
    ['without the catalog fields', new ApiException(403, 'ConfirmKeyMissing', 'ConfirmKeyMissing')],
    [
      'with the catalog fields',
      new ApiException(403, 'ConfirmKeyMissing', 'ConfirmKeyMissing', undefined, false, undefined, 'Sign in again.'),
    ],
  ] as const;

  it.each(missing)(
    'refuses the submit, releases the payment and tells the app to sign in again (%s)',
    async (_name, refusal) => {
      const { email, signIn } = await emailSession();
      const gate = email.transactionConfirmer({
        wallet: signIn.wallet,
        token: signIn.token,
        email: EMAIL,
        askPassword: async () => PASSWORD,
      });
      const { api, send, review } = setup(gate);
      api.bitcoinSubmit.mockRejectedValueOnce(refusal);
      const error = await send.send(PARAMS, review).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BitcoinSubmitError);
      expect(error).toMatchObject({ code: 'submit-refused' });
      expect(isConfirmKeyMissing(error)).toBe(true);
      // Nothing was queued: the prepared payment is released at once.
      expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'email-token');
      expect(api.bitcoinSubmit).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the prepared payment of a submit without a gate or confirmation, as every other final refusal', async () => {
    const api = {
      bitcoinSubmit: jest.fn(async () =>
        Promise.reject(new ApiException(403, 'ConfirmKeyMissing', 'ConfirmKeyMissing')),
      ),
      bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
    };
    const send = new BitcoinSend({
      api: api as unknown as WalletApi,
      keys: KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'stg' }),
      token: 'email-token',
      now: () => Date.parse('2026-11-28T00:00:00.000Z'),
      submitBackoffMs: () => 0,
    });
    const prepared = {
      blockchain: 'BitcoinRegtest',
      prepare: { prepareId: PREPARE_ID, expiresAt: '2026-11-28T00:10:00.000Z', psbt: PSBT, txid: TXID },
    } as unknown as PreparedBitcoinSend;
    const error = await send
      .submit(prepared, { hex: '00', txid: TXID } as SignedBitcoinTransaction)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'submit-refused' });
    expect(isConfirmKeyMissing(error)).toBe(true);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('is repaired by a new login, which sends the key; the next confirmation verifies', async () => {
    const { server, email } = await emailSession();
    const account = server.emailAccounts.get(EMAIL) as { confirmKey?: string };
    const registeredKey = account.confirmKey;
    delete account.confirmKey;
    const again = await email.login({ email: EMAIL, password: PASSWORD });
    expect(account.confirmKey).toBe(registeredKey);
    const gate = email.transactionConfirmer({
      wallet: again.wallet,
      token: again.token,
      email: EMAIL,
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
