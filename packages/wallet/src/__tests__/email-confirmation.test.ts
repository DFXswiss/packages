import type { WalletApi, WalletTransactionConfirmation } from '@dfx.swiss/core';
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
  emailPasswordConfirmer,
} from '../index';
import type { PreparedBitcoinCancel, PreparedBitcoinSend } from '../session/bitcoin-send';
import type { SignedBitcoinTransaction } from '../signing/bitcoin-psbt';
import { concatBytes } from '../util/bytes';
import { FakeWalletServer } from './helpers/fake-wallet-server';

// The confirmation of an e-mail account (owner decision of 2026-12-15): where the wallet asks for a passkey to confirm,
// an e-mail session confirms with its wallet password, checked on the device with PasswordWallet.slotKeyFromPassword.
// A wrong password signs nothing and releases the prepared payment.

const EMAIL = 'user@example.com';
const PASSWORD = 'first password 1';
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

const fastArgon: Argon2idFunction = async (password, salt) => sha256(concatBytes(password, new Uint8Array([0]), salt));

/** An e-mail session (register, then the wallet locked as after a reload) and its server. */
async function emailSession() {
  const server = new FakeWalletServer();
  const email = new EmailPasswordWallet({ api: server.api, bitcoinNetwork: 'testnet4', argon2id: fastArgon });
  const { wallet } = await email.register({ email: EMAIL, password: PASSWORD });
  server.requests.length = 0;
  return { server, wallet };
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

describe('emailPasswordConfirmer: the gate of a payment of an e-mail session', () => {
  it('asks the password with the payment, checks it on the device and then signs (payment and cancellation)', async () => {
    for (const flow of ['send', 'cancel'] as const) {
      const { server, wallet } = await emailSession();
      const askPassword = jest.fn(async () => PASSWORD);
      const { api, send, sign, review } = setup(emailPasswordConfirmer({ wallet, askPassword }));
      if (flow === 'send') await send.send(PARAMS, review);
      else await send.cancelPayment('f'.repeat(64), review);
      expect(askPassword).toHaveBeenCalledWith(PAYMENT);
      expect(sign).toHaveBeenCalledTimes(1);
      // No server-side confirmation is sent while wallet-api has none for an account without a passkey.
      expect(api.bitcoinSubmit).toHaveBeenCalledWith(
        'BitcoinRegtest',
        { prepareId: PREPARE_ID, transactionHex: '00' },
        'email-token',
      );
      expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
      // The check read the stored seed only; nothing of the password went out.
      expect(server.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
        'GET /v1/wallet/seed',
      ]);
      expect(server.requests.some((request) => (request.body ?? '').includes(PASSWORD))).toBe(false);
    }
  });

  it('signs nothing and releases the payment for a wrong password (payment and cancellation)', async () => {
    for (const flow of ['send', 'cancel'] as const) {
      const { wallet } = await emailSession();
      const serverConfirmation = jest.fn(async () => undefined);
      const { api, send, sign, review } = setup(
        emailPasswordConfirmer({ wallet, askPassword: async () => 'wrong password 9', serverConfirmation }),
      );
      const run = flow === 'send' ? send.send(PARAMS, review) : send.cancelPayment('f'.repeat(64), review);
      await expect(run).rejects.toMatchObject({ reason: 'slot-auth-failed' });
      expect(sign).not.toHaveBeenCalled();
      expect(serverConfirmation).not.toHaveBeenCalled();
      expect(api.bitcoinSubmit).not.toHaveBeenCalled();
      expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', PREPARE_ID, 'email-token');
    }
  });

  it('signs nothing when the user gives no password, and reads nothing', async () => {
    for (const answer of [undefined, '']) {
      const { server, wallet } = await emailSession();
      const { api, send, sign, review } = setup(emailPasswordConfirmer({ wallet, askPassword: async () => answer }));
      await expect(send.send(PARAMS, review)).rejects.toMatchObject({ code: 'confirmation-cancelled' });
      expect(sign).not.toHaveBeenCalled();
      expect(api.bitcoinCancelPrepare).toHaveBeenCalled();
      expect(server.requests).toHaveLength(0);
    }
  });

  it('checks the password against the stored slot also after a lock, and the locked wallet keeps no key', async () => {
    const { wallet } = await emailSession();
    const { send, sign, review } = setup(
      emailPasswordConfirmer({
        wallet,
        askPassword: async () => {
          wallet.lock();
          return PASSWORD;
        },
      }),
    );
    // The check needs no open wallet (it reads the stored slot, as after unlockOnDevice); a locked wallet keeps no key.
    await send.send(PARAMS, review);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(wallet.slotKey()).toBeUndefined();
  });

  it('sends the answer of the server-side hook with the submit, only after the password was checked', async () => {
    const { wallet } = await emailSession();
    const confirmation: WalletTransactionConfirmation = { challengeId: 'c', response: { id: 'r' } };
    const order: string[] = [];
    const serverConfirmation = jest.fn(async () => {
      order.push('server');
      return confirmation;
    });
    const { api, send, review } = setup(
      emailPasswordConfirmer({
        wallet,
        askPassword: async () => {
          order.push('password');
          return PASSWORD;
        },
        serverConfirmation,
      }),
    );
    await send.send(PARAMS, review);
    expect(order).toEqual(['password', 'server']);
    expect(serverConfirmation).toHaveBeenCalledWith(PAYMENT);
    expect(api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: PREPARE_ID, transactionHex: '00', confirmation },
      'email-token',
    );
  });
});

describe('confirmWithPassword: every other confirmation of an e-mail session (sell, signing, opening)', () => {
  it('resolves for the right password and passes the subject to the prompt', async () => {
    const { wallet } = await emailSession();
    const askPassword = jest.fn(async () => PASSWORD);
    await expect(confirmWithPassword({ wallet, askPassword, subject: { kind: 'sell' } })).resolves.toBeUndefined();
    expect(askPassword).toHaveBeenCalledWith({ kind: 'sell' });
  });

  it('rejects a wrong or missing password', async () => {
    const { wallet } = await emailSession();
    await expect(
      confirmWithPassword({ wallet, askPassword: async () => 'wrong password 9', subject: 'opening' }),
    ).rejects.toMatchObject({ reason: 'slot-auth-failed' });
    await expect(
      confirmWithPassword({ wallet, askPassword: async () => undefined, subject: 'signing' }),
    ).rejects.toMatchObject({ code: 'confirmation-cancelled' });
  });
});
