import { base64 } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { Transaction } from '@scure/btc-signer';
import { multisigAccountPath, p2wpkhAddress } from '../derivation/bitcoin-keys';
import { withPrivateKey } from '../derivation/keyring';
import {
  describeMultisigPsbt,
  KeyRing,
  KeyRingMultisigSigner,
  MultisigWallet,
  signMultisigKeyProof,
  verifyBitcoinMessage,
} from '../index';
import type { BitcoinNetwork, MultisigSignContext } from '../index';
import { signedMultisigPsbtFault } from '../signing/multisig-psbt';
import {
  coreDescriptor,
  DEVICE_A,
  DEVICE_B,
  fakeSigner,
  keyOf,
  multisigPrepare,
  privateKeyOf,
  signaturesOf,
  signedBy,
  WALLET,
  WALLET_KEY,
  WORDS,
} from './multisig-fixtures';
import type { Fingerprint } from './multisig-fixtures';

const ringOf = (fingerprint: Fingerprint, bitcoinNetwork: BitcoinNetwork = 'regtest') =>
  KeyRing.fromMnemonic(WORDS[fingerprint], { bitcoinNetwork, env: 'loc' });
/** What a signer gets with `psbt`, as `MultisigSend` gives it. */
const contextOf = (psbt: string): MultisigSignContext => ({
  wallet: WALLET,
  key: keyOf(WALLET_KEY),
  summary: describeMultisigPsbt(WALLET, psbt),
});
const code = (run: () => unknown) => {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code: string }).code;
  }
};

/**
 * Known-answer vectors of the frozen derivation `m/48'/coin'/0'/2'` (CONTRIBUTING.md, "Frozen derivations and formats"):
 * published BIP-39 test words, the master fingerprint, and the account's extended public key on mainnet (coin type 0) and
 * on the test networks (coin type 1). The keys themselves are in `multisig-fixtures.ts`, where Bitcoin Core made the
 * addresses from them. These values never change.
 */
describe('the key of the wallet seed in a multisig wallet', () => {
  const NETWORKS = ['mainnet', 'testnet4', 'mutinynet', 'regtest'] as const;
  const VECTORS = (Object.keys(WORDS) as Fingerprint[]).flatMap((fingerprint) =>
    NETWORKS.map((network) => [fingerprint, network] as const),
  );

  it.each(VECTORS)('of the seed %s on %s is the frozen one', (fingerprint, network) => {
    const account = ringOf(fingerprint, network).bitcoinMultisigAccount();
    expect(account).toEqual(keyOf(fingerprint, network));
    expect(account.path).toBe(network === 'mainnet' ? "m/48'/0'/0'/2'" : "m/48'/1'/0'/2'");
  });

  it('is derived once, and handed out as a copy', () => {
    const ring = ringOf(WALLET_KEY);
    const derive = jest.spyOn(HDKey.prototype, 'derive');
    const first = ring.bitcoinMultisigAccount();
    const calls = derive.mock.calls.length;
    first.xpub = 'x';
    expect(ring.bitcoinMultisigAccount()).toEqual(keyOf(WALLET_KEY));
    expect(derive.mock.calls.length).toBe(calls);
    derive.mockRestore();
  });

  it('signs below its account only, and is gone with the ring', () => {
    const ring = ringOf(WALLET_KEY);
    for (const [chain, index] of [
      [0, 0],
      [1, 7],
    ] as const) {
      const own = withPrivateKey(ring, { family: 'multisig', chain, index }, (key) => Uint8Array.from(key));
      expect(own).toEqual(privateKeyOf(WALLET_KEY, `m/48'/1'/0'/2'/${chain}/${index}`));
    }
    for (const [chain, index] of [
      [2, 0],
      [0, -1],
      [0, 2 ** 31],
    ]) {
      expect(code(() => withPrivateKey(ring, { family: 'multisig', chain: chain as 0, index }, () => undefined))).toBe(
        'invalid-derivation-path',
      );
    }
    ring.wipe();
    const wiped = code(() => ring.bitcoinAccount());
    expect(wiped).toBeDefined();
    expect(code(() => ring.bitcoinMultisigAccount())).toBe(wiped);
  });

  it('names the path of any account', () => {
    expect(multisigAccountPath('mainnet', 3)).toBe("m/48'/0'/3'/2'");
    expect(code(() => multisigAccountPath('mainnet', -1))).toBe('invalid-derivation-path');
  });
});

describe('KeyRingMultisigSigner', () => {
  it('names its key in a wallet that holds it, and signs its inputs', async () => {
    const signer = new KeyRingMultisigSigner(ringOf(WALLET_KEY));
    await expect(signer.multisigKey(WALLET)).resolves.toEqual(keyOf(WALLET_KEY));
    const { psbt } = multisigPrepare();
    const signed = await signer.signPsbt(psbt, contextOf(psbt));
    // The signature is deterministic (RFC 6979): the independent signer of the same key gives the same one.
    expect(signaturesOf(signed)).toEqual(signaturesOf(signedBy(WALLET_KEY, psbt)));
    expect(signaturesOf(signed)).toHaveLength(2);
    expect(signedMultisigPsbtFault(WALLET, psbt, signedBy(DEVICE_A, signed))).toBeUndefined();
  });

  it('gives the signatures of Bitcoin Core', async () => {
    // Bitcoin Core 29.2, `descriptorprocesspsbt` with the private key of the wallet in the descriptor. Core repeats a
    // signature until its R is low; the first one of both inputs is at this amount.
    const { psbt } = multisigPrepare({ amount: 50_001 });
    const signed = await new KeyRingMultisigSigner(ringOf(WALLET_KEY)).signPsbt(psbt, contextOf(psbt));
    expect(signaturesOf(signed)).toEqual([
      '304402206392a4bb5a2d03da5c67cae9c69f3ddb130ea67329f6ea5e82e4245893124ca102202a53f0f105391b5548ed2ee2c86b197633e0ef64f525172d96cca5ff7381017c01',
      '304402207c10fd2ec47c399dcd2eaa8680d615bc97a61b9fb414b5b010251a6f1d713d6f022019291f5a97ac60119ff2009831738220ae945c2ef749097dfc7292c384a0439601',
    ]);
  });

  it('is no key of another wallet or network, and signs nothing of it', async () => {
    const mainnet = MultisigWallet.parse(coreDescriptor('mainnet'), 'mainnet');
    const foreign = new KeyRingMultisigSigner(
      KeyRing.fromMnemonic('test test test test test test test test test test test junk', {
        bitcoinNetwork: 'regtest',
        env: 'loc',
      }),
    );
    const own = new KeyRingMultisigSigner(ringOf(WALLET_KEY));
    for (const [signer, wallet] of [
      [foreign, WALLET],
      [own, mainnet],
    ] as const) {
      await expect(signer.multisigKey(wallet)).resolves.toBeUndefined();
      await expect(signer.signPsbt(multisigPrepare().psbt, { wallet } as never)).rejects.toMatchObject({
        code: 'multisig-wallet-key-missing',
      });
    }
  });

  it('signs only the payment of its context', async () => {
    const signer = new KeyRingMultisigSigner(ringOf(WALLET_KEY));
    const asked = multisigPrepare().psbt;
    const context = contextOf(asked);
    // 10,000 sat with a fee of 50,000 and the change at 1/99, for a payment of 50,000 sat; each value on its own as well.
    const others = [
      { amount: 10_000, fee: 50_000, changeIndex: 99 },
      { amount: 49_999 },
      { fee: 613 },
      { changeIndex: 99 },
      { destination: WALLET.address(0, 9).address },
    ].map((options) => multisigPrepare(options).psbt);
    const signs = jest.spyOn(Transaction.prototype, 'signIdx');
    const refused = { code: 'prepare-mismatch' };
    for (const other of others) await expect(signer.signPsbt(other, context)).rejects.toMatchObject(refused);
    const { summary } = context;
    const [first, second] = summary.outputs;
    for (const named of [
      undefined,
      { ...summary, network: 'testnet4' as const },
      { ...summary, fee: 611n },
      { ...summary, inputs: summary.inputs.slice(1) },
      { ...summary, outputs: [{ ...first, address: second.address }, second] },
      { ...summary, outputs: [first, { ...second, change: false }] },
    ]) {
      const forged = { ...context, summary: named } as MultisigSignContext;
      await expect(signer.signPsbt(asked, forged)).rejects.toMatchObject(refused);
    }
    expect(signs).not.toHaveBeenCalled();
    await expect(signer.signPsbt(asked, context)).resolves.toEqual(expect.any(String));
    expect(signs).toHaveBeenCalledTimes(2);
    signs.mockRestore();
  });

  it('signs nothing for a send that is over', async () => {
    const { psbt } = multisigPrepare();
    const signs = jest.spyOn(Transaction.prototype, 'signIdx');
    const over = new Error('ended');
    const requireLive = () => {
      throw over;
    };
    const signer = new KeyRingMultisigSigner(ringOf(WALLET_KEY));
    await expect(signer.signPsbt(psbt, { ...contextOf(psbt), requireLive })).rejects.toBe(over);
    expect(signs).not.toHaveBeenCalled();
    // While it goes on, the signature is there before anything else runs: no end and no cancel fits in between.
    void signer.signPsbt(psbt, { ...contextOf(psbt), requireLive: () => undefined });
    expect(signs).toHaveBeenCalledTimes(2);
    signs.mockRestore();
  });

  it('has the shape every signer has', async () => {
    await expect(fakeSigner(DEVICE_B).multisigKey(WALLET)).resolves.toEqual(keyOf(DEVICE_B));
  });
});

describe('signMultisigKeyProof', () => {
  const NONCE = '0123456789abcdef0123456789abcdef';
  const MESSAGE = `DFX Web Wallet key proof ${WALLET.checksum} ${NONCE}`;
  /**
   * Made with Bitcoin Core 29.2, `signmessagewithprivkey` with the private key of `m/48'/coin'/0'/2'/0/0`. Core writes the
   * header of a P2PKH signature (31 to 34), wallet-api takes the one of P2WPKH (39 to 42): here 32 became 40 (0x28).
   */
  const CORE_PROOFS = {
    mainnet:
      '2817ba3571e4d42adf68fc37c71d4b71a746dd6aa629ee74af4a3c985cbe0c3add68534dbe831300cc0f75e9fcf0439ef94d076dc9b8ffe1e6bcd7a3e120fbb0e5',
    regtest:
      '287603297ca94d3afd508bc0a66103d085d39250aad5c539c66c7b3fcc18da82d53a3c4737111189b633e52603c6fc6526ecec9f2079bf4ae9cbcd1e1098745692',
  };

  it.each(['mainnet', 'regtest'] as const)('signs the proof request with the key at 0/0 on %s', (network) => {
    const wallet = MultisigWallet.parse(coreDescriptor(network), network);
    const message = `DFX Web Wallet key proof ${wallet.checksum} ${NONCE}`;
    const { fingerprint, signature } = signMultisigKeyProof(ringOf(WALLET_KEY, network), wallet, message);
    expect(fingerprint).toBe(WALLET_KEY);
    const own = wallet.address(0, 0).keys.find((key) => key.fingerprint === WALLET_KEY);
    const address = p2wpkhAddress(own?.publicKey as Uint8Array, network);
    expect(verifyBitcoinMessage(network, address, message, signature)).toBe(true);
    expect(Buffer.from(base64.decode(signature)).toString('hex')).toBe(CORE_PROOFS[network]);
  });

  it('signs no other message', () => {
    const others = [
      MESSAGE.replace(WALLET.checksum, 'aaaaaaaa'),
      MESSAGE.replace('key proof', 'login'),
      `${MESSAGE}0`,
      '',
      undefined,
    ];
    for (const other of others) {
      expect(code(() => signMultisigKeyProof(ringOf(WALLET_KEY), WALLET, other as string))).toBe('invalid-message');
    }
  });

  it('signs for no wallet without the key', () => {
    const ring = KeyRing.fromMnemonic('test test test test test test test test test test test junk', {
      bitcoinNetwork: 'regtest',
      env: 'loc',
    });
    expect(code(() => signMultisigKeyProof(ring, WALLET, MESSAGE))).toBe('multisig-wallet-key-missing');
  });
});
