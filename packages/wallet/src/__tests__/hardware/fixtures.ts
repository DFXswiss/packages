import type { WalletApi, WalletBitcoinPrepare, WalletListEntry } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { base64 } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { SigHash, Transaction } from '@scure/btc-signer';
import type { BitcoinNetwork } from '../../config/environment';
import { KeyRing } from '../../derivation/keyring';
import { BitcoinWatchAccount } from '../../derivation/watch-account';
import type { HardwareErrorCode } from '../../hardware/common';
import { buildBitcoinSendPsbt, describeBitcoinPsbtKeys, estimateBitcoinVsize } from '../../index';
import type { BitcoinPsbtSignContext } from '../../index';
import { bitcoinOutputScript } from '../../signing/bitcoin-psbt';
import { FOREIGN_SCRIPT, fundingTransaction } from '../bitcoin-funding';

/**
 * Test helpers (no test file): the hardware wallets are faked at the SDK boundary by a "device" that holds the well
 * known test mnemonic and signs with keys derived here, independently of the code under test.
 */

export const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
export const GATE = { env: 'loc' as const };
export const DESTINATION = 'bcrt1p8wpt9v4frpf3tkn0srd97pksgsxc5hs52lafxwru9kgeephvs7rqjeprhg';
export const NOW = () => Date.parse('2026-11-28T00:00:00.000Z');

export const ring = (network: BitcoinNetwork = 'regtest') =>
  KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: network, env: 'loc' });
export const RING = ring();
export const ACCOUNT = BitcoinWatchAccount.fromKeyRing(RING);
export const INFO = RING.bitcoinAccount();

const MASTER = HDKey.fromMasterSeed(mnemonicToSeedSync(ABANDON));

/** The device's private key of a path. */
export function devicePrivateKey(path: string): Uint8Array {
  return MASTER.derive(path).privateKey as Uint8Array;
}

/** The device's partial signatures (DER + SIGHASH_ALL) of every input, by the paths of the PSBT's derivations. */
export function deviceSignatures(psbt: string): { index: number; pubkey: Uint8Array; signature: Uint8Array }[] {
  const tx = Transaction.fromPSBT(base64.decode(psbt));
  const result: { index: number; pubkey: Uint8Array; signature: Uint8Array }[] = [];
  for (let i = 0; i < tx.inputsLength; i++) {
    const [[pubkey, { path }]] = tx.getInput(i).bip32Derivation as [Uint8Array, { path: number[] }][];
    const key = MASTER.derive(
      `m/${path.map((step) => (step >= 0x80000000 ? `${step - 0x80000000}'` : `${step}`)).join('/')}`,
    );
    tx.signIdx(key.privateKey as Uint8Array, i, [SigHash.ALL]);
    const [[, signature]] = tx.getInput(i).partialSig as [Uint8Array, Uint8Array][];
    result.push({ index: i, pubkey, signature });
  }
  return result;
}

/** One address row of the wallet list, as wallet-api answers it for an xpub wallet. */
export const walletRow = (chain: 0 | 1, index: number, used: boolean) => ({
  blockchain: 'BitcoinRegtest' as const,
  address: RING.bitcoinAddress(chain, index).address,
  scriptType: 'p2wpkh' as never,
  descriptor: null,
  chain,
  index,
  syncing: false,
  used,
});

/** The device account in the wallet list: the xpub wallet of {@link ACCOUNT}. */
export const DEVICE_WALLET: Pick<WalletListEntry, 'id' | 'descriptor' | 'blockchains' | 'addresses'> = {
  id: '99999999-9999-4999-8999-999999999999',
  descriptor: ACCOUNT.descriptor(),
  blockchains: ['BitcoinRegtest'],
  addresses: [walletRow(0, 0, true), walletRow(0, 1, true), walletRow(0, 2, false), walletRow(1, 0, false)],
};

export const SEND_PARAMS = {
  wallet: DEVICE_WALLET,
  destination: DESTINATION,
  amount: 50_000,
  feeRateSatPerVb: 2,
};

export interface PrepareAnswerOptions {
  /** The chain and index of the two spent addresses (default 0/0 and 0/1). */
  from?: [chain: 0 | 1, index: number][];
  changeIndex?: number;
}

/** A prepare answer with BIP-32 derivation on inputs and change, as wallet-api#95 builds it for a hardware wallet. */
export function prepareAnswer(options: PrepareAnswerOptions = {}): WalletBitcoinPrepare {
  const changeIndex = options.changeIndex ?? 0;
  const from: [0 | 1, number][] = options.from ?? [
    [0, 0],
    [0, 1],
  ];
  const [first, second] = from.map(([chain, index]) => RING.bitcoinAddress(chain, index).address);
  const fundA = fundingTransaction(
    [
      { script: FOREIGN_SCRIPT, amount: 1_000n },
      { script: bitcoinOutputScript(first, 'regtest'), amount: 40_000n },
    ],
    { seed: 0x41 },
  );
  const fundB = fundingTransaction([{ script: bitcoinOutputScript(second, 'regtest'), amount: 25_000n }], {
    seed: 0x42,
  });
  const built = buildBitcoinSendPsbt(RING, {
    to: DESTINATION,
    amount: 50_000,
    feeRate: 2,
    changeIndex,
    scan: 1 + Math.max(...from.map(([, index]) => index), changeIndex, 99),
    utxos: [
      { txid: fundA.txid, vout: 1, value: 40_000, address: first, rawTransaction: fundA.hex },
      { txid: fundB.txid, vout: 0, value: 25_000, address: second, rawTransaction: fundB.hex },
    ],
  });
  const tx = Transaction.fromPSBT(base64.decode(built.psbt));
  const change = built.outputs.find((output) => output.change);
  return {
    prepareId: '77777777-7777-4777-8777-777777777777',
    expiresAt: '2026-11-28T00:10:00.000Z',
    blockchain: 'BitcoinRegtest',
    psbt: built.psbt,
    txid: bytesToHex(sha256(sha256(tx.unsignedTx)).reverse()),
    destination: DESTINATION,
    amount: 50_000,
    fee: Number(built.fee),
    feeRate: 2,
    change: Number(change?.amount ?? 0n),
    changeAddress: RING.bitcoinAddress(1, changeIndex).address,
    changeAddedToFee: 0,
    vsize: estimateBitcoinVsize(built).max,
    rbf: true,
    totalInput: 65_000,
    uneconomicalUtxos: 0,
    inputs: built.inputs.map((input) => ({
      txid: input.txid,
      vout: input.vout,
      value: Number(input.amount),
      address: input.vout === 1 ? first : second,
    })),
    outputs: built.outputs.map((output) => ({
      address: output.address as string,
      value: Number(output.amount),
      kind: output.change ? ('change' as const) : ('destination' as const),
    })),
  };
}

/**
 * Everything of the account sent to its own first change address as the "destination", which a device would not show.
 * `named`: whether the PSBT names the address as own.
 */
export function ownChangeAnswer(named: boolean): WalletBitcoinPrepare {
  const prepare = prepareAnswer();
  const address = prepare.changeAddress as string;
  const from = Transaction.fromPSBT(base64.decode(prepare.psbt));
  const tx = new Transaction();
  for (let i = 0; i < from.inputsLength; i++) tx.addInput(from.getInput(i));
  const [fee, amount] = [356, 64_644];
  const { script, bip32Derivation } = from.getOutput(1);
  tx.addOutput({ script, amount: BigInt(amount), ...(named ? { bip32Derivation } : {}) });
  return {
    ...prepare,
    psbt: base64.encode(tx.toPSBT(0)),
    txid: bytesToHex(sha256(sha256(tx.unsignedTx)).reverse()),
    destination: address,
    amount,
    fee,
    change: 0,
    vsize: 178,
    outputs: [{ address, value: amount, kind: 'destination' }],
  };
}

const ACCOUNT_KEYPATH = [0x80000054, 0x80000001, 0x80000000];
const le32 = (value: number) => bytesToHex(Uint8Array.of(value, value >>> 8, value >>> 16, value >>> 24));

/** The raw BIP-32 derivation record of an input (type 6) or output (type 2) of a PSBT, in hex. */
function derivationRecord(type: 'input' | 'output', key: [0 | 1, number], path = key, fingerprint = INFO.fingerprint) {
  const publicKey = bytesToHex(RING.bitcoinAddress(...key).publicKey);
  const steps = [...ACCOUNT_KEYPATH, ...path].map(le32).join('');
  return `22${type === 'input' ? '06' : '02'}${publicKey}18${fingerprint}${steps}`;
}

/**
 * The PSBT of {@link prepareAnswer} as a server could send it: the same transaction, with derivations no check looks at.
 * A PSBT keeps its records in the order they were written, and a device library takes the first with its fingerprint.
 */
export function hostilePsbts(): { name: string; psbt: string }[] {
  const input = derivationRecord('input', [0, 0]);
  const change = derivationRecord('output', [1, 0]);
  const raw = bytesToHex(base64.decode(prepareAnswer().psbt));
  const edit = (name: string, from: string, to: string) => {
    if (raw.split(from).length !== 2) throw new Error(`Not once in the PSBT: ${from}`);
    const psbt = base64.encode(Uint8Array.from(Buffer.from(raw.replace(from, to), 'hex')));
    return { name, psbt };
  };
  const foreign = (type: 'input' | 'output') => derivationRecord(type, [1, 9], [1, 9], 'deadbeef');
  return [
    edit('a second derivation on the change', change, derivationRecord('output', [1, 9]) + change),
    edit('a second derivation on an input', input, derivationRecord('input', [0, 9]) + input),
    // The empty map of the recipient ends right before the change.
    edit('a derivation on the recipient', `00${change}`, `${derivationRecord('output', [1, 9])}00${change}`),
    edit('a derivation of another fingerprint on an input', input, foreign('input') + input),
    edit('a derivation of another fingerprint on the change', change, foreign('output') + change),
    edit('the derivation of the change twice', change, change + change),
    edit('two paths for the key of the change', change, derivationRecord('output', [1, 0], [1, 9]) + change),
  ];
}

/** The context `BitcoinSend` passes to a signer for `psbt`. */
export function signContext(psbt: string, account: BitcoinWatchAccount = ACCOUNT): BitcoinPsbtSignContext {
  const { summary, keys } = describeBitcoinPsbtKeys(account, psbt);
  return { network: account.bitcoinNetwork, account: account.bitcoinAccount(), summary, keys };
}

/** Every error code of `@bitboxswiss/bitbox-api` 0.4.0 (its `internal/errors.js`), and what the signer makes of it. */
export const BITBOX_LIBRARY_ERRORS: Record<string, HardwareErrorCode> = {
  'bitbox-user-abort': 'hardware-cancelled',
  'pairing-rejected': 'hardware-cancelled',
  'user-abort': 'hardware-not-selected',
  version: 'hardware-firmware-outdated',
  ...Object.fromEntries(
    [
      ...['unknown-js', 'could-not-open', 'invalid-type', 'psbt-parse', 'chain-id-too-large', 'unknown'],
      ...['communication', 'noise', 'noise-config', 'unexpected-response', 'protobuf-decode', 'keypath-parse'],
      ...['antiklepto', 'eth-typed-message', 'btc-sign', 'bitbox-unknown', 'bitbox-invalid-input', 'bitbox-memory'],
      ...['bitbox-generic', 'bitbox-invalid-state', 'bitbox-disabled', 'bitbox-duplicate', 'bitbox-noise-encrypt'],
      ...['bitbox-noise-decrypt', 'psbt-sign-error', 'psbt-key-not-unique', 'psbt-key-not-found'],
      ...['psbt-unknown-output-type', 'psbt-invalid-op-return', 'psbt-invalid-account-keypath', 'unsupported'],
      ...['not-implemented', 'invalid-state'],
    ].map((code) => [code, 'hardware-device-error' as const]),
  ),
};

/** A wallet-api that answers `prepare` and accepts every submit with the transaction's txid. */
export function fakeWalletApi(prepare: WalletBitcoinPrepare) {
  const bitcoinSubmit = jest.fn(async (_chain: string, request: { transactionHex: string }) => ({
    txid: Transaction.fromRaw(Uint8Array.from(Buffer.from(request.transactionHex, 'hex'))).id,
    status: 'queued',
    alreadySubmitted: false,
  }));
  const bitcoinPrepare = jest.fn().mockResolvedValue(prepare);
  const bitcoinCancelPrepare = jest.fn(async (): Promise<void> => undefined);
  const bitcoinCheckPrepare = jest.fn(async (): Promise<void> => undefined);
  const calls = { bitcoinPrepare, bitcoinSubmit, bitcoinCancelPrepare, bitcoinCheckPrepare };
  return { api: { ...calls } as unknown as WalletApi, ...calls };
}
