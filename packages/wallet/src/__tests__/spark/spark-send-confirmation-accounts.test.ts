import type { WalletApi, WalletEmailTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha2';
import { RP_IDS } from '../../config/environment';
import {
  Argon2idFunction,
  EmailPasswordWallet,
  emailConfirmationMessage,
  emailSparkSendConfirmer,
  sparkSendConfirmationDigest,
} from '../../index';
import type { PasskeyCeremonies } from '../../passkey/ceremonies';
import { WalletApiAuth } from '../../session/wallet-api-auth';
import {
  SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS,
  type ConfirmableSparkSend,
  type PreparedSparkConfirmation,
} from '../../spark/device/spark-send-confirmation';
import { base64UrlDecode, base64UrlEncode, concatBytes } from '../../util/bytes';
import { FakeWalletServer } from '../helpers/fake-wallet-server';

// The confirmation of a Spark send for every kind of session while wallet-api's transactionPasskeyConfirmation is on
// (CONTRIBUTING.md "Password wallets are equal to PRF wallets"): a PRF session and a password session confirm with the
// passkey of the session (WalletApiAuth.sparkSendConfirmer, no password is asked); an e-mail account, which has no
// passkey, confirms with its wallet password like a Bitcoin payment (emailSparkSendConfirmer,
// EmailPasswordWallet.sparkSendConfirmer): the begin of the send carries `kind` `password` and `keyParameters`, the
// password is checked on the device and its Ed25519 key signs the challenge bound to the send.

const EMAIL = 'user@example.com';
const PASSWORD = 'first password 1';
const SEND: ConfirmableSparkSend = {
  id: '0193002d-0000-7000-8000-000000000042',
  clientRequestId: '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01',
  destination: 'lnbcrt10u1example',
  amountSat: 1000,
  feeSat: 3,
  swapSats: null,
};
const CHALLENGE = concatBytes(new Uint8Array(32).fill(5), sparkSendConfirmationDigest(SEND));

function fastArgon(): Argon2idFunction {
  return (async (password: Uint8Array, salt: Uint8Array) =>
    sha256(concatBytes(password, new Uint8Array([0]), salt))) as Argon2idFunction;
}

describe('the passkey confirmation of a Spark send: a PRF session and a password session alike', () => {
  const CREDENTIAL = new Uint8Array([9, 9, 9]);

  it.each([
    ['a PRF session', new Uint8Array(32).fill(1)],
    ['a password session (a passkey without PRF)', undefined],
  ])('confirms with the passkey of %s, without the PRF extension and without asking a password', async (_name, prf) => {
    const api = {
      sparkConfirmSendBegin: jest.fn(async () => ({
        challenge: base64UrlEncode(CHALLENGE),
        challengeId: 'c-1',
        rpId: RP_IDS.stg,
        sendId: SEND.id,
        kind: 'passkey',
      })),
    };
    const assertion = { id: 'CQkJ', rawId: 'CQkJ', type: 'public-key', response: {}, clientExtensionResults: {} };
    const ceremonies = {
      rpId: RP_IDS.stg,
      assert: jest.fn(async () => ({ credentialId: CREDENTIAL, assertion, prfOutput: prf })),
    };
    const flow = new WalletApiAuth({
      api: api as unknown as WalletApi,
      ceremonies: ceremonies as unknown as PasskeyCeremonies,
      env: 'stg',
    });
    const prepared = (await flow.sparkSendConfirmer('session', CREDENTIAL)(SEND)) as PreparedSparkConfirmation;
    await expect(prepared.confirm()).resolves.toEqual({ challengeId: 'c-1', response: assertion });
    expect(ceremonies.assert).toHaveBeenCalledWith({
      challenge: CHALLENGE,
      credentialId: CREDENTIAL,
      withoutPrf: true,
    });
    if (prf) expect(prf.every((byte) => byte === 0)).toBe(true);
  });
});

describe('the e-mail confirmation of a Spark send (emailSparkSendConfirmer)', () => {
  async function emailSession() {
    const server = new FakeWalletServer();
    const argon2id = fastArgon();
    const email = new EmailPasswordWallet({ api: server.api, bitcoinNetwork: 'testnet4', argon2id });
    const signIn = await email.register({ email: EMAIL, password: PASSWORD });
    const account = server.emailAccounts.get(EMAIL) as { kdf: unknown; confirmPublicKey: string };
    const begin = jest.spyOn(server.api, 'sparkConfirmSendBegin').mockResolvedValue({
      challenge: base64UrlEncode(CHALLENGE),
      challengeId: 'c-2',
      sendId: SEND.id,
      kind: 'password',
      keyParameters: { kdf: account.kdf, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' },
    } as never);
    return { server, email, signIn, account, begin, argon2id };
  }

  function verifies(publicKey: string, confirmation: WalletEmailTransactionConfirmation): boolean {
    return ed25519.verify(
      base64UrlDecode(confirmation.signature),
      emailConfirmationMessage(CHALLENGE),
      base64UrlDecode(publicKey),
    );
  }

  it('begins before the user is asked, then asks the password in the click and signs the challenge of the send', async () => {
    const { email, signIn, account, begin } = await emailSession();
    const askPassword = jest.fn(async () => PASSWORD);
    const gate = email.sparkSendConfirmer({ wallet: signIn.wallet, token: signIn.token, askPassword });

    const prepared = (await gate(SEND)) as PreparedSparkConfirmation;
    expect(begin).toHaveBeenCalledWith(SEND.id, signIn.token);
    expect(askPassword).not.toHaveBeenCalled();

    const confirmation = (await prepared.confirm()) as WalletEmailTransactionConfirmation;
    expect(askPassword).toHaveBeenCalledWith(SEND);
    expect(confirmation.challengeId).toBe('c-2');
    expect(verifies(account.confirmPublicKey, confirmation)).toBe(true);
    expect(confirmation).not.toHaveProperty('response');
  });

  it('signs nothing for a wrong or missing password', async () => {
    for (const given of ['wrong password 9', '', undefined]) {
      const { signIn, server } = await emailSession();
      const gate = emailSparkSendConfirmer({
        api: server.api,
        wallet: signIn.wallet,
        token: signIn.token,
        askPassword: async () => given,
        argon2id: fastArgon(),
      });
      const prepared = (await gate(SEND)) as PreparedSparkConfirmation;
      await expect(prepared.confirm()).rejects.toMatchObject({
        code: given ? 'encrypted-secret-unreadable' : 'confirmation-cancelled',
      });
    }
  });

  it.each([
    ['kind passkey', { kind: 'passkey' }],
    ['no keyParameters', { keyParameters: undefined }],
    ['keyParameters of another key', { keyParameters: { algorithm: 'Ed25519', keyInfo: 'other' } }],
    ['another send', { sendId: 'other' }],
    ['a challenge of another fee', { challenge: 'x' }],
  ])('refuses a begin with %s before the password is asked', async (_name, change) => {
    const { signIn, server, begin } = await emailSession();
    const current = await begin.getMockImplementation()?.('', '');
    begin.mockResolvedValue({ ...(current as object), ...change } as never);
    const askPassword = jest.fn(async () => PASSWORD);
    const gate = emailSparkSendConfirmer({ api: server.api, wallet: signIn.wallet, token: signIn.token, askPassword });
    await expect(gate(SEND)).rejects.toMatchObject({ code: 'confirmation-mismatch' });
    expect(askPassword).not.toHaveBeenCalled();
  });

  it('answers undefined while wallet-api has the feature off, and passes on every other refusal', async () => {
    const { signIn, server, begin } = await emailSession();
    const gate = emailSparkSendConfirmer({
      api: server.api,
      wallet: signIn.wallet,
      token: signIn.token,
      askPassword: async () => PASSWORD,
    });
    begin.mockRejectedValueOnce(new ApiException(403, 'WalletFeatureDisabled', 'WalletFeatureDisabled'));
    await expect(gate(SEND)).resolves.toBeUndefined();
    const missing = new ApiException(409, 'ConfirmationKeyMissing', 'ConfirmationKeyMissing');
    begin.mockRejectedValueOnce(missing);
    await expect(gate(SEND)).rejects.toBe(missing);
  });

  it('confirms once per challenge, and not after the challenge ran out', async () => {
    const { signIn, server } = await emailSession();
    let now = 1_000;
    const askPassword = jest.fn(async () => PASSWORD);
    const gate = emailSparkSendConfirmer({
      api: server.api,
      wallet: signIn.wallet,
      token: signIn.token,
      askPassword,
      argon2id: fastArgon(),
      now: () => now,
    });
    const first = (await gate(SEND)) as PreparedSparkConfirmation;
    expect(first.expiresAt).toBe(1_000 + SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS);
    await first.confirm();
    await expect(first.confirm()).rejects.toMatchObject({ code: 'passkey-challenge-used' });

    const late = (await gate(SEND)) as PreparedSparkConfirmation;
    now += SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS;
    await expect(late.confirm()).rejects.toMatchObject({ code: 'passkey-challenge-expired' });
    expect(askPassword).toHaveBeenCalledTimes(1);
  });
});
