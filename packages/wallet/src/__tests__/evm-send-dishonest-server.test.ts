import type { WalletEvmPayment, WalletEvmUnsignedTransaction } from '@dfx.swiss/core';
import type { EvmAddress } from '../derivation/evm-keys';
import { evmSigningHash } from '../evm/evm-transaction';
import { EvmSend, EvmSendParams, KeyRing, WalletError } from '../index';
import { bytesToHex, hexToBytes } from '../util/bytes';
import derivation from './fixtures/derivation-v1.json';
import fixture from './fixtures/evm-transactions.json';
import { FakeEvm } from './helpers/fake-evm';
import { FakeWalletServer } from './helpers/fake-wallet-server';

// What a dishonest wallet-api can put into each answer of a payment, a speed-up and a cancel. Every case ends before
// the user is asked and before anything is signed, and releases the prepared payment.

const KEYS = KeyRing.fromMnemonic(derivation.vectors[0].mnemonic, { bitcoinNetwork: 'mainnet' });
const FOREIGN_KEYS = KeyRing.fromMnemonic(derivation.vectors[1].mnemonic, { bitcoinNetwork: 'mainnet' });
const RECIPIENT = '0x3535353535353535353535353535353535353535';
const ATTACKER = '0x4646464646464646464646464646464646464646';
const ZCHF = '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB';
const FIRST = '00000000-0000-4000-8000-000000000001';
const SECOND = '00000000-0000-4000-8000-000000000002';
const GWEI = 10n ** 9n;
const PARAMS: EvmSendParams = {
  network: 'Ethereum',
  asset: { token: ZCHF },
  recipient: RECIPIENT,
  amount: 1_234_567n,
  fee: 'normal',
};
const rawOf = (name: string) => {
  const found = [...fixture.vectors, ...fixture.simulated].find((vector) => vector.name === name);
  if (!found) throw new Error(`No vector ${name}`);
  return found.rawTransaction;
};

type Answer = WalletEvmPayment;
type Change = (answer: Answer) => unknown;

function setup(address: string = KEYS.evm(0).address, keys = KEYS) {
  const server = new FakeWalletServer();
  const evm = new FakeEvm(server, address);
  const send = new EvmSend({ api: server.api, keys, env: 'loc', pollMs: 0, submitBackoffMs: () => 0 });
  const confirm = jest.fn(async () => true);
  return { server, evm, send, confirm };
}

const transaction =
  (change: object): Change =>
  (answer) => ({
    ...answer,
    signing: { ...answer.signing, transaction: { ...answer.signing?.transaction, ...change } },
  });
const action =
  (change: object): Change =>
  (answer) => ({ ...answer, action: { ...answer.action, ...change } });
const fee =
  (change: object): Change =>
  (answer) => ({ ...answer, fee: { ...answer.fee, ...change } });
const callData = (recipient: string, amount: bigint) =>
  `0xa9059cbb${recipient.slice(2).padStart(64, '0')}${amount.toString(16).padStart(64, '0')}`;

const PAYMENT_CASES: [title: string, code: string, change: Change][] = [
  ['no payment', 'prepare-mismatch', () => 'payment'],
  ['no payment id', 'prepare-mismatch', (answer) => ({ ...answer, prepareId: undefined })],
  ['another network', 'prepare-mismatch', (answer) => ({ ...answer, network: 'Base' })],
  ['another kind', 'prepare-mismatch', (answer) => ({ ...answer, kind: 'cancel' })],
  ['a state that is not prepared', 'prepare-mismatch', (answer) => ({ ...answer, state: 'queued' })],
  ['no action', 'evm-unknown-action', (answer) => ({ ...answer, action: null })],
  ['an unknown action', 'evm-unknown-action', action({ type: 'approve' })],
  ['an unknown asset', 'evm-contract-not-pinned', action({ assetId: 'Ethereum:SCAM' })],
  ['another asset', 'prepare-mismatch', action({ assetId: 'Ethereum:USDT' })],
  ['another recipient as action', 'prepare-mismatch', action({ recipient: ATTACKER })],
  ['another amount as action', 'prepare-mismatch', action({ amount: '1234568' })],
  ['an amount that is no text', 'evm-invalid-number', action({ amount: 1234567 })],
  ['an amount that is no number', 'evm-invalid-number', action({ amount: '1e6' })],
  ['nothing to sign', 'prepare-mismatch', (answer) => ({ ...answer, signing: null })],
  ['no transaction', 'evm-unsupported-type', (answer) => ({ ...answer, signing: { signingHash: '0x' } })],
  ['an unknown transaction type', 'evm-unsupported-type', transaction({ type: 'eip4844' })],
  ['another recipient in the call', 'evm-wrong-recipient', transaction({ data: callData(ATTACKER, 1_234_567n) })],
  ['another amount in the call', 'evm-wrong-amount', transaction({ data: callData(RECIPIENT, 1_234_568n) })],
  ['native coin besides the token', 'evm-unexpected-value', transaction({ value: '1' })],
  ['another token', 'evm-wrong-contract', transaction({ to: '0xdAC17F958D2ee523a2206206994597C13D831ec7' })],
  ['the mainnet', 'evm-wrong-chain', transaction({ chainId: 1 })],
  ['another chain', 'evm-wrong-chain', transaction({ chainId: 900_008_453 })],
  ['a chain id as text', 'evm-invalid-number', transaction({ chainId: '900000001' })],
  ['a negative nonce', 'evm-invalid-number', transaction({ nonce: -1 })],
  ['no nonce', 'evm-missing-nonce', transaction({ nonce: undefined })],
  ['a hex number', 'evm-invalid-number', transaction({ gasLimit: '0xfde8' })],
  ['a number with a leading zero', 'evm-invalid-number', transaction({ maxFeePerGas: '030000000000' })],
  ['an access list', 'evm-unexpected-field', transaction({ accessList: [{ address: ATTACKER, storageKeys: [] }] })],
  ['the fee of the other type', 'evm-unexpected-field', transaction({ gasPrice: '1' })],
  ['another nonce than its hash', 'evm-wrong-signing-hash', transaction({ nonce: 10 })],
  [
    'no signing hash',
    'evm-wrong-signing-hash',
    (answer) => ({ ...answer, signing: { transaction: answer.signing?.transaction } }),
  ],
  ['no fee', 'prepare-mismatch', (answer) => ({ ...answer, fee: null })],
  ['a fee in another coin', 'prepare-mismatch', fee({ assetId: 'Ethereum:ZCHF' })],
  ['a ceiling that is no text', 'evm-invalid-number', fee({ ceiling: 1 })],
  ['gas above the ceiling', 'evm-fee-too-high', fee({ ceiling: String(65_000n * 30n * GWEI - 1n) })],
  ['an L1 data fee above the ceiling', 'evm-fee-too-high', fee({ l1DataFee: String(65_000n * 30n * GWEI + 1n) })],
  ['an L1 data fee the gas leaves no room for', 'evm-fee-too-high', fee({ l1DataFee: '1' })],
];

const SENDER_CASES: [title: string, code: string, from: unknown][] = [
  ['the address of another key', 'evm-wrong-sender', FOREIGN_KEYS.evm(0).address],
  ['no sender', 'evm-invalid-address', undefined],
  ['null as sender', 'evm-invalid-address', null],
  ['a sender that is no text', 'evm-invalid-address', [KEYS.evm(0).address]],
  ['a sender that is too short', 'evm-invalid-address', KEYS.evm(0).address.slice(0, -1)],
  ['a sender without 0x', 'evm-invalid-address', KEYS.evm(0).address.slice(2)],
  ['a sender with a wrong checksum', 'evm-invalid-address', `0x${KEYS.evm(0).address.slice(2).toUpperCase()}`],
];

describe('EvmSend against a dishonest wallet-api', () => {
  it.each(SENDER_CASES)('refuses to pay, to speed up and to cancel for %s (%s)', async (_title, code, from) => {
    const target = { network: 'Ethereum' as const, prepareId: FIRST };
    const change: Change = (answer) => ({ ...answer, from });
    const payment = setup();
    payment.evm.change.prepare = change;
    await expect(payment.send.send(PARAMS, payment.confirm)).rejects.toMatchObject({ name: 'WalletError', code });
    expect(payment.confirm).not.toHaveBeenCalled();
    expect(payment.evm.submitted).toEqual([]);
    expect(payment.evm.released).toEqual([FIRST]);

    for (const kind of ['speedUp', 'cancel'] as const) {
      const { evm, send, confirm } = setup();
      await send.send(PARAMS, confirm);
      confirm.mockClear();
      evm.change[kind] = change;
      const run =
        kind === 'speedUp' ? send.speedUp({ ...target, fee: 'fast' }, confirm) : send.cancelPayment(target, confirm);
      await expect(run).rejects.toMatchObject({ name: 'WalletError', code });
      expect(confirm).not.toHaveBeenCalled();
      expect(evm.submitted).toHaveLength(1);
      expect(evm.released).toEqual([SECOND]);
    }
  });

  it('refuses an estimate that turns into the payment of another sender, and takes the own one in lower case', async () => {
    const { evm, send, confirm } = setup();
    evm.estimating = 1;
    evm.change.payment = (answer: Answer) => ({ ...answer, from: ATTACKER });
    await expect(send.send(PARAMS, confirm)).rejects.toMatchObject({ code: 'evm-wrong-sender' });
    expect(confirm).not.toHaveBeenCalled();
    evm.change = { prepare: (answer: Answer) => ({ ...answer, from: answer.from.toLowerCase() }) };
    expect((await send.send(PARAMS, confirm)).payment.state).toBe('queued');
  });

  it('speeds up a payment whose cancel the answer leaves out, with the nonce of both: the limit of the proof', async () => {
    const { send, confirm } = setup();
    const { kept } = await send.send(PARAMS, confirm);
    const target = { network: 'Ethereum' as const, prepareId: FIRST, kept };
    const cancel = await send.cancelPayment(target, confirm);
    // Asked for the first version, the stand-in names that one alone and not the cancel.
    const { review } = await send.speedUp({ ...target, fee: 'fast' }, confirm);
    expect(review.payment).toEqual(kept);
    expect(review.summary.nonce).toBe(cancel.review.summary.nonce);
  });

  it.each(PAYMENT_CASES)('refuses a prepared payment with %s (%s)', async (_title, code, change) => {
    const { evm, send, confirm } = setup();
    evm.change.prepare = change;
    await expect(send.send(PARAMS, confirm)).rejects.toMatchObject({ name: 'WalletError', code });
    expect(confirm).not.toHaveBeenCalled();
    expect(evm.submitted).toEqual([]);
  });

  it('releases the payment it refuses', async () => {
    const { evm, send, confirm } = setup();
    evm.change.prepare = action({ recipient: ATTACKER });
    await expect(send.send(PARAMS, confirm)).rejects.toBeInstanceOf(WalletError);
    expect(evm.released).toEqual([FIRST]);
  });

  it('refuses an estimate that turns into another payment', async () => {
    for (const [change, code] of [
      [(answer: Answer) => ({ ...answer, prepareId: SECOND }), 'prepare-mismatch'],
      [action({ recipient: ATTACKER }), 'prepare-mismatch'],
      [transaction({ data: callData(ATTACKER, 1_234_567n) }), 'evm-wrong-recipient'],
    ] as const) {
      const { evm, send, confirm } = setup();
      evm.estimating = 1;
      evm.change.payment = change;
      await expect(send.send(PARAMS, confirm)).rejects.toMatchObject({ code });
      expect(confirm).not.toHaveBeenCalled();
      expect(evm.released).toEqual([FIRST]);
    }
  });

  it('refuses a fee above what the caller allows, at exactly one wei', async () => {
    const ceiling = 65_000n * 30n * GWEI;
    const { send, confirm } = setup();
    const refused = send.send({ ...PARAMS, maxFee: ceiling - 1n }, confirm);
    await expect(refused).rejects.toMatchObject({ code: 'evm-fee-too-high' });
    expect(confirm).not.toHaveBeenCalled();
    expect((await send.send({ ...PARAMS, maxFee: ceiling.toString() }, confirm)).review.feeCeiling).toBe(ceiling);
  });

  it.each<[title: string, change: Change]>([
    ['another payment', (answer) => ({ ...answer, prepareId: SECOND })],
    ['another network', (answer) => ({ ...answer, network: 'Base' })],
    ['another transaction', (answer) => ({ ...answer, hash: `0x${'ab'.repeat(32)}` })],
    ['no transaction', (answer) => ({ ...answer, hash: null })],
    ['a state from before the submit', (answer) => ({ ...answer, state: 'prepared' })],
  ])('leaves the outcome open when the submit is answered with %s', async (_title, change) => {
    const { evm, send, confirm } = setup();
    evm.change.submit = change;
    const error = await send.send(PARAMS, confirm).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'submit-unknown', response: expect.anything(), signed: { prepareId: FIRST } });
    expect(evm.released).toEqual([]);
    expect(evm.submitted).toHaveLength(1);
  });

  it('leaves the outcome open when the submit is answered with no payment at all', async () => {
    const { evm, send, confirm } = setup();
    evm.change.submit = () => null;
    await expect(send.send(PARAMS, confirm)).rejects.toMatchObject({ code: 'submit-unknown' });
    expect(evm.released).toEqual([]);
  });

  describe('a speed-up and a cancel', () => {
    const versions =
      (...raw: unknown[]): Change =>
      (answer) => ({ ...answer, versionTransactions: raw });
    const own = rawOf('Simulated Ethereum: EIP-1559, ZCHF');
    const cancelled = rawOf('Simulated Ethereum: cancel');

    async function replacement(kind: 'speedUp' | 'cancel', change: Change, params: object = {}) {
      const { evm, send, confirm } = setup();
      await send.send(PARAMS, confirm);
      confirm.mockClear();
      evm.change[kind] = change;
      const target = { network: 'Ethereum' as const, prepareId: FIRST, ...params };
      const run =
        kind === 'speedUp' ? send.speedUp({ ...target, fee: 'fast' }, confirm) : send.cancelPayment(target, confirm);
      const error = (await run.catch((caught: unknown) => caught)) as WalletError;
      expect(error).toBeInstanceOf(WalletError);
      expect(confirm).not.toHaveBeenCalled();
      expect(evm.submitted).toHaveLength(1);
      expect(evm.released).toEqual([SECOND]);
      return error;
    }

    it.each<[title: string, cause: string | undefined, change: Change]>([
      ['no list', undefined, (answer) => ({ ...answer, versionTransactions: null })],
      ['an empty list', undefined, versions()],
      ['more than 25 versions', undefined, versions(...Array<string>(26).fill(own))],
      ['something that is no transaction', 'invalid-evm-transaction', versions('0xzz')],
      ['a payment to someone else', 'evm-wrong-recipient', action({ recipient: ATTACKER })],
      ['a payment of another amount', 'evm-wrong-amount', action({ amount: '1' })],
      ['a transaction on the mainnet', 'evm-wrong-chain', versions(rawOf('Ethereum: EIP-1559, ZCHF'))],
      [
        'a second transaction with another nonce',
        'evm-wrong-nonce',
        versions(own, rawOf('Simulated Ethereum: EIP-1559, native')),
      ],
    ])('refuses both when the answer proves the replaced payment with %s', async (_title, cause, change) => {
      for (const kind of ['speedUp', 'cancel'] as const) {
        const error = await replacement(kind, change);
        expect(error.code).toBe('evm-replacement-unproven');
        if (cause) expect(error.cause).toMatchObject({ code: cause });
        else expect(error.cause).toBeUndefined();
      }
    });

    it('refuses versions another key signed', async () => {
      // A wallet of its own that is shown the transaction of this one.
      const { evm, send, confirm } = setup(FOREIGN_KEYS.evm(0).address, FOREIGN_KEYS);
      await send.send(PARAMS, confirm);
      evm.change.cancel = versions(own);
      const run = send.cancelPayment({ network: 'Ethereum', prepareId: FIRST }, confirm);
      await expect(run).rejects.toMatchObject({
        code: 'evm-replacement-unproven',
        cause: { code: 'evm-wrong-sender' },
      });
    });

    it('takes no cancelled payment for one to speed up, and no cancel for the payment itself', async () => {
      expect((await replacement('speedUp', versions(own, cancelled))).code).toBe('evm-replacement-unproven');
      expect((await replacement('cancel', versions(cancelled))).code).toBe('evm-replacement-unproven');
    });

    it('refuses another nonce than that of the payment: it would pay twice', async () => {
      for (const kind of ['speedUp', 'cancel'] as const) {
        expect((await replacement(kind, transaction({ nonce: 10 }))).code).toBe('evm-wrong-nonce');
      }
    });

    it('refuses a replacement that does something else', async () => {
      const elsewhere = transaction({ data: callData(ATTACKER, 1_234_567n) });
      expect((await replacement('speedUp', elsewhere)).code).toBe('evm-wrong-recipient');
      expect((await replacement('cancel', transaction({ to: ATTACKER }))).code).toBe('evm-wrong-recipient');
      expect((await replacement('cancel', transaction({ value: '1' }))).code).toBe('evm-wrong-amount');
      expect((await replacement('speedUp', (answer) => ({ ...answer, kind: 'cancel' }))).code).toBe('prepare-mismatch');
    });

    it('refuses a replacement that does not raise both fees', async () => {
      // The newest version is one with the fees of the speed-up itself.
      const faster = rawOf('Simulated Ethereum: speed-up, ZCHF');
      expect((await replacement('speedUp', versions(own, faster))).code).toBe('evm-fee-not-raised');
      expect((await replacement('cancel', versions(own, faster))).code).toBe('evm-fee-not-raised');
    });

    // The payment itself has 30 gwei as maxFeePerGas and 1 gwei as tip.
    it.each([
      ['only maxFeePerGas', 40n * GWEI, GWEI],
      ['only the tip', 30n * GWEI, 2n * GWEI],
    ])('refuses a replacement that raises %s', async (_title, maxFeePerGas, maxPriorityFeePerGas) => {
      const change: Change = (answer) => {
        const given = answer.signing?.transaction as WalletEvmUnsignedTransaction;
        const signingHash = evmSigningHash({
          type: 'eip1559',
          chainId: given.chainId,
          nonce: BigInt(given.nonce),
          to: given.to as EvmAddress,
          value: BigInt(given.value),
          data: hexToBytes(given.data.slice(2)),
          gasLimit: BigInt(given.gasLimit),
          maxFeePerGas,
          maxPriorityFeePerGas,
        });
        const fees = { maxFeePerGas: String(maxFeePerGas), maxPriorityFeePerGas: String(maxPriorityFeePerGas) };
        return {
          ...answer,
          signing: { transaction: { ...given, ...fees }, signingHash: `0x${bytesToHex(signingHash)}` },
        };
      };
      for (const kind of ['speedUp', 'cancel'] as const) {
        expect((await replacement(kind, change)).code).toBe('evm-fee-not-raised');
      }
    });

    it('refuses a replacement of another payment than the one the app kept', async () => {
      const kept = { asset: { token: ZCHF }, recipient: RECIPIENT, amount: '1234567', nonce: '9' };
      for (const change of [{ asset: 'native' }, { recipient: ATTACKER }, { amount: '1' }, { nonce: '8' }]) {
        for (const kind of ['speedUp', 'cancel'] as const) {
          const error = await replacement(kind, (answer) => answer, { kept: { ...kept, ...change } });
          expect(error.code).toBe('prepare-mismatch');
        }
      }
    });

    it('refuses a fee above what the caller allows', async () => {
      expect((await replacement('cancel', (answer) => answer, { maxFee: 1n })).code).toBe('evm-fee-too-high');
    });
  });
});
