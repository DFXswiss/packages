// The device's own witness check of `WaystoneLiveWallet.send` cannot fail with a correct signer, so this test replaces
// the check of `@dfx.swiss/waystone` with one that refuses, to show that nothing is submitted then.
import * as waystone from '@dfx.swiss/waystone';
import type { WalletWaystoneLiveAccount, WalletWaystoneLivePrepare } from '@dfx.swiss/core';
import { WaystoneLiveWallet, type WaystoneLiveApi } from '../index';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

jest.mock('@dfx.swiss/waystone', () => ({
  ...jest.requireActual('@dfx.swiss/waystone'),
  checkWaystoneDemoInput: jest.fn(() => ({ valid: false, error: 'invalid-signature' })),
}));

it('submits nothing when its own witness check refuses a signature', async () => {
  const p521 = waystone.p521DemoRandomSecretKey();
  const keys = { keyType: 'secp521r1' as const, secp256k1SecretKey: new Uint8Array(0), secp521r1SecretKey: p521 };
  const tree = waystone.p2mrTree(waystone.waystoneDemoLeaves('secp521r1', waystone.waystoneDemoPublicKey(keys)));
  const spk = waystone.p2mrScriptPubKey(tree.merkleRoot);
  const destination = waystone.p2mrScriptPubKey(new Uint8Array(32).fill(9));
  const txid = '11'.repeat(32);
  const tx: waystone.RawTx = {
    version: 2,
    inputs: [{ txid: hexToBytes(txid).reverse(), vout: 0, scriptSig: new Uint8Array(0), sequence: 0, witness: [] }],
    outputs: [{ script: destination, amount: 9_000n }],
    lockTime: 0,
  };
  const account = {
    address: waystone.p2mrAddress(tree.merkleRoot, 'regtest'),
    utxos: [{ txid, vout: 0, amountSats: 10_000, height: 1, confirmations: 1 }],
  } as WalletWaystoneLiveAccount;
  const prepared: WalletWaystoneLivePrepare = {
    prepareId: 'prep-1',
    unsignedTx: bytesToHex(waystone.serializeRawTx(tx)),
    prevouts: [{ amountSats: 10_000, scriptPubKey: bytesToHex(spk) }],
    inputs: [
      {
        index: 0,
        leafScript: bytesToHex(tree.leaves[0].script),
        controlBlock: bytesToHex(tree.leaves[0].controlBlock),
      },
    ],
    hashType: 1,
    keyVersion: 0xa1,
    feeSats: 1000,
    changeSats: 0,
    expiresAt: '2026-12-18T00:05:00.000Z',
  };
  const api = {
    waystoneLiveAddress: jest.fn(async () => ({
      address: account.address,
      scriptPubKey: bytesToHex(spk),
      keyType: 'secp521r1',
    })),
    waystoneLiveAccount: jest.fn(async () => account),
    waystoneLivePrepare: jest.fn(async () => prepared),
    waystoneLiveSubmit: jest.fn(),
  } as unknown as WaystoneLiveApi;
  const wallet = new WaystoneLiveWallet({
    api,
    env: 'dev',
    regtestEnvs: ['dev'],
    config: { families: { bitcoin: true, spark: false, evm: false }, features: { waystoneRegtest: true } },
    keyType: 'secp521r1',
    randomSecp521r1Key: () => p521,
  });
  await wallet.address();
  const error = await wallet
    .send({ destination: waystone.p2mrAddress(new Uint8Array(32).fill(9), 'regtest'), amountSats: 9_000 })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(WalletError);
  expect((error as WalletError).code).toBe('waystone-live-prepare-mismatch');
  expect(waystone.checkWaystoneDemoInput).toHaveBeenCalled();
  expect(api.waystoneLiveSubmit).not.toHaveBeenCalled();
});
