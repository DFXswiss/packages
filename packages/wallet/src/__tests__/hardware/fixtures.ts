import type { WalletApi, WalletBitcoinPrepare } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { base64 } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { SigHash, Transaction } from '@scure/btc-signer';
import type { BitcoinNetwork } from '../../config/environment';
import { KeyRing } from '../../derivation/keyring';
import { BitcoinWatchAccount } from '../../derivation/watch-account';
import { buildBitcoinSendPsbt, describeBitcoinPsbtKeys, estimateBitcoinVsize } from '../../index';
import type { BitcoinPsbtSignContext } from '../../index';
import { bitcoinOutputScript } from '../../signing/bitcoin-psbt';
import { FOREIGN_SCRIPT, fundingTransaction } from '../bitcoin-funding';

/**
 * Test helpers (no test file): the hardware wallets are faked at the SDK boundary by a "device" that holds the well
 * known test mnemonic and signs with keys derived here, independently of the code under test.
 */

export const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
export const GATE = { env: 'stg' as const };
export const DESTINATION = 'bcrt1p8wpt9v4frpf3tkn0srd97pksgsxc5hs52lafxwru9kgeephvs7rqjeprhg';
export const NOW = () => Date.parse('2026-11-28T00:00:00.000Z');

export const ring = (network: BitcoinNetwork = 'regtest') =>
  KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: network, env: 'stg' });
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

const FUND_A = fundingTransaction(
  [
    { script: FOREIGN_SCRIPT, amount: 1_000n },
    { script: bitcoinOutputScript(RING.bitcoinAddress(0, 0).address, 'regtest'), amount: 40_000n },
  ],
  { seed: 0x41 },
);
const FUND_B = fundingTransaction(
  [{ script: bitcoinOutputScript(RING.bitcoinAddress(0, 1).address, 'regtest'), amount: 25_000n }],
  { seed: 0x42 },
);

export const SEND_PARAMS = {
  addresses: [RING.bitcoinAddress(0, 0).address, RING.bitcoinAddress(0, 1).address],
  changeAddress: RING.bitcoinAddress(1, 0).address,
  destination: DESTINATION,
  amount: 50_000,
  feeRateSatPerVb: 2,
};

/** A prepare answer with BIP-32 derivation on inputs and change, as wallet-api#95 builds it for a hardware wallet. */
export function prepareAnswer(): WalletBitcoinPrepare {
  const built = buildBitcoinSendPsbt(RING, {
    to: DESTINATION,
    amount: 50_000,
    feeRate: 2,
    changeIndex: 0,
    utxos: [
      { txid: FUND_A.txid, vout: 1, value: 40_000, address: SEND_PARAMS.addresses[0], rawTransaction: FUND_A.hex },
      { txid: FUND_B.txid, vout: 0, value: 25_000, address: SEND_PARAMS.addresses[1], rawTransaction: FUND_B.hex },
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
    changeAddress: SEND_PARAMS.changeAddress,
    changeAddedToFee: 0,
    vsize: estimateBitcoinVsize(built).max,
    rbf: true,
    totalInput: 65_000,
    uneconomicalUtxos: 0,
    inputs: built.inputs.map((input) => ({
      txid: input.txid,
      vout: input.vout,
      value: Number(input.amount),
      address: input.vout === 1 ? SEND_PARAMS.addresses[0] : SEND_PARAMS.addresses[1],
    })),
    outputs: built.outputs.map((output) => ({
      address: output.address as string,
      value: Number(output.amount),
      kind: output.change ? ('change' as const) : ('destination' as const),
    })),
  };
}

/** The context `BitcoinSend` passes to a signer for `psbt`. */
export function signContext(psbt: string, account: BitcoinWatchAccount = ACCOUNT): BitcoinPsbtSignContext {
  const { summary, keys } = describeBitcoinPsbtKeys(account, psbt);
  return { network: account.bitcoinNetwork, account: account.bitcoinAccount(), summary, keys };
}

/** A wallet-api that answers `prepare` and accepts every submit with the transaction's txid. */
export function fakeWalletApi(prepare: WalletBitcoinPrepare) {
  const bitcoinSubmit = jest.fn(async (_chain: string, request: { transactionHex: string }) => ({
    txid: Transaction.fromRaw(Uint8Array.from(Buffer.from(request.transactionHex, 'hex'))).id,
    status: 'queued',
    alreadySubmitted: false,
  }));
  const api = { bitcoinPrepare: jest.fn().mockResolvedValue(prepare), bitcoinSubmit } as unknown as WalletApi;
  return { api, bitcoinSubmit };
}
