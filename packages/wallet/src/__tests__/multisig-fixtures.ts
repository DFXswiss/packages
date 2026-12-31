import type { WalletApi, WalletUltraAddress, WalletUltraPrepare } from '@dfx.swiss/core';
import { base64 } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { bip32Path, SigHash, Transaction } from '@scure/btc-signer';
import type { BitcoinNetwork } from '../config/environment';
import { bitcoinPsbtTxid, MultisigWallet } from '../index';
import type { MultisigAddress, MultisigKey, MultisigSigner, MultisigSignContext } from '../index';
import { bitcoinOutputScript } from '../signing/bitcoin-psbt';
import { bytesToHex } from '../util/bytes';
import { FOREIGN_SCRIPT, fundingTransaction } from './bitcoin-funding';
import { ABANDON, DESTINATION } from './hardware/fixtures';

/**
 * Test helpers (no test file): a 2-of-3 multisig wallet of three published BIP-39 test vectors, and the parts around it
 * (wallet-api, the devices), which derive and sign here, independently of the code under test.
 */

export const WORDS = {
  /** The DFX Web Wallet of the tests. */
  '73c5da0a': ABANDON,
  b8688df1: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  '3f635a63': 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong',
} as const;
export type Fingerprint = keyof typeof WORDS;
export const WALLET_KEY = '73c5da0a';
export const DEVICE_A = 'b8688df1';
export const DEVICE_B = '3f635a63';

/** `m/48'/0'/0'/2'` and `m/48'/1'/0'/2'` of the three seeds, derived with `@scure/bip32` from the words. */
const XPUBS: Record<0 | 1, Record<Fingerprint, string>> = {
  0: {
    '73c5da0a':
      'xpub6DkFAXWQ2dHxq2vatrt9qyA3bXYU4ToWQwCHbf5XB2mSTexcHZCeKS1VZYcPoBd5X8yVcbXFHJR9R8UCVpt82VX1VhR28mCyxUFL4r6KFrf',
    b8688df1:
      'xpub6FQya7zGhR92kacYsNnjreouvnHJMpXYsUXnW6NJJAJRCKsa26TzDy4LdnGhEurr3d6y1J8PJ7EEMKQp74XTqYvmGJNogYXSKDszYHtF8mX',
    '3f635a63':
      'xpub6FHZCoNb3tg3o1GAJQxSwgFNF8mLRtTk2GgkF7n5rwzoxBhUEdFWa8cyZRHqytAzKZWsKz8627cQEMCCfR5GDSv6yXegqirpgDUX41Pxybr',
  },
  1: {
    '73c5da0a':
      'tpubDFH9dgzveyD8zTbPUFuLrGmCydNvxehyNdUXKJAQN8x4aZ4j6UZqGfnqFrD4NqyaTVGKbvEW54tsvPTK2UoSbCC1PJY8iCNiwTL3RWZEheQ',
    b8688df1:
      'tpubDEfobrrtptRTbKf4gysDhoabneABDTAcdj3Vbn4XwPsLE2pmqpizSPRG6zHsbAMuiSgWmWPsYCLHTKTPpyrGJ5rAoTpKoQNZcxodiPf2tSJ',
    '3f635a63':
      'tpubDFPtPArj4GzBEFHohegg1Xatrc1Fi9oSox5LzuSRX91miwQxuUrEpBxpvDRsmZYJKYFhgdK3UStsjC8JKXfUbMinjFqiEM4uNwzVaCaHpys',
  },
};

export const coinOf = (network: BitcoinNetwork): 0 | 1 => (network === 'mainnet' ? 0 : 1);

/** The key of one seed on `network`, account 0. */
export const keyOf = (fingerprint: Fingerprint, network: BitcoinNetwork = 'regtest'): MultisigKey => ({
  fingerprint,
  path: `m/48'/${coinOf(network)}'/0'/2'`,
  xpub: XPUBS[coinOf(network)][fingerprint],
});

/** One key of a descriptor, written as given. */
export const named = ({ fingerprint, path, xpub }: MultisigKey, tail = '/<0;1>/*') =>
  `[${fingerprint}${path.slice(1).replace(/'/g, 'h')}]${xpub}${tail}`;

/** The keys of each coin type in the order the package writes them: by the text of their extended public keys. */
const ORDER: Record<0 | 1, Fingerprint[]> = {
  0: [WALLET_KEY, DEVICE_B, DEVICE_A],
  1: [DEVICE_A, WALLET_KEY, DEVICE_B],
};

/** Chain, index and address. */
type AddressVector = [chain: 0 | 1, index: number, address: string];

/**
 * The checksums and addresses of the wallet of the three keys, made with Bitcoin Core 29.2: `getdescriptorinfo` for the
 * checksum and `deriveaddresses "<descriptor>" "[0,7]"` for the addresses, once per network (`-chain=main`, `testnet4`,
 * `signet` for Mutinynet, and `regtest`).
 */
const TEST_ADDRESSES: AddressVector[] = [
  [0, 0, 'tb1qmv9kucx4tjtyfwddc3698p2flxqvts89n8kllr0hvdv7qs4z476s70nuf5'],
  [0, 7, 'tb1qjfta5chhq5w8ay6mq906spqzg2ynn7m3ax7qaeckvwra92z66zvq353sry'],
  [1, 0, 'tb1qp58f8l2cmpl8wx5ms7gcr7zfamsspr47rn45j4z3v6drakeffk6q6ezllu'],
  [1, 7, 'tb1qcjmz5ssrcljzhhvgwu3s9zkeglsaqvkt5zs0gpdhrznm3jfxutaqdr3myg'],
];
export const CORE_VECTORS: { network: BitcoinNetwork; checksum: string; addresses: AddressVector[] }[] = [
  {
    network: 'mainnet',
    checksum: 'd9p6ar8k',
    addresses: [
      [0, 0, 'bc1qea2gkgeszr7wm66x2ejkgdxm9nhg9462sszn75zmkhazev0t02vs70kkll'],
      [0, 7, 'bc1qgnpyklrunnuacezmeynsn4qd7hkrwyaluad5p2v8g4khxvdc0z5sng9u9g'],
      [1, 0, 'bc1qc6p3lpt2e2wv0vukgyykx3ca8fhy6pvlfg7sgv8e3qej473jjmxs29860y'],
      [1, 7, 'bc1qgg8643uzrnxyffuhgx40h7qyt9crx75e5h2e7vxewmgnzassa39sgvkgcr'],
    ],
  },
  { network: 'testnet4', checksum: 'dx8qxlh6', addresses: TEST_ADDRESSES },
  { network: 'mutinynet', checksum: 'dx8qxlh6', addresses: TEST_ADDRESSES },
  {
    network: 'regtest',
    checksum: 'dx8qxlh6',
    addresses: [
      [0, 0, 'bcrt1qmv9kucx4tjtyfwddc3698p2flxqvts89n8kllr0hvdv7qs4z476snke6uw'],
      [0, 7, 'bcrt1qjfta5chhq5w8ay6mq906spqzg2ynn7m3ax7qaeckvwra92z66zvqudmkk7'],
      [1, 0, 'bcrt1qp58f8l2cmpl8wx5ms7gcr7zfamsspr47rn45j4z3v6drakeffk6qhqge2x'],
      [1, 7, 'bcrt1qcjmz5ssrcljzhhvgwu3s9zkeglsaqvkt5zs0gpdhrznm3jfxutaqq6ma3j'],
    ],
  },
];

/** The descriptor in the form of the package, written here by hand, with the checksum of Bitcoin Core. */
export function coreDescriptor(network: BitcoinNetwork): string {
  const { checksum } = CORE_VECTORS.find((vector) => vector.network === network) as (typeof CORE_VECTORS)[number];
  const keys = ORDER[coinOf(network)].map((fingerprint) => named(keyOf(fingerprint, network)));
  return `wsh(sortedmulti(2,${keys.join(',')}))#${checksum}`;
}

export const DESCRIPTOR = coreDescriptor('regtest');
export const WALLET = MultisigWallet.parse(DESCRIPTOR, 'regtest');

/** `make` of two texts, which always gives the same: made once, because the sweeps ask for it hundreds of times. */
function kept<K extends string, T>(make: (first: K, second: string) => T): (first: K, second: string) => T {
  const made = new Map<string, T>();
  return (first, second) => {
    const key = `${first} ${second}`;
    if (!made.has(key)) made.set(key, make(first, second));
    return made.get(key) as T;
  };
}

const derived = kept(
  (fingerprint: Fingerprint, path) =>
    HDKey.fromMasterSeed(mnemonicToSeedSync(WORDS[fingerprint])).derive(path).privateKey as Uint8Array,
);
/** The private key of one seed at `path`. */
export const privateKeyOf = (fingerprint: Fingerprint, path: string): Uint8Array =>
  Uint8Array.from(derived(fingerprint, path));

/** What a signer of the seed answers: `psbt` with its partial signature on every input. */
export const signedBy = kept((fingerprint: Fingerprint, psbt) => {
  const tx = Transaction.fromPSBT(base64.decode(psbt));
  for (let i = 0; i < tx.inputsLength; i++) {
    const origins = tx.getInput(i).bip32Derivation as [Uint8Array, { fingerprint: number; path: number[] }][];
    const [, { path }] = origins.find(
      ([, origin]) => origin.fingerprint === parseInt(fingerprint, 16),
    ) as (typeof origins)[0];
    const steps = path.map((step) => (step >= 2 ** 31 ? `${step - 2 ** 31}'` : `${step}`));
    tx.signIdx(privateKeyOf(fingerprint, ['m', ...steps].join('/')), i, [SigHash.ALL]);
  }
  return base64.encode(tx.toPSBT(0));
});

/** A signer with the key of one seed, whose calls are recorded. */
export function fakeSigner(fingerprint: Fingerprint) {
  const signer = {
    multisigKey: jest.fn(
      async (..._args: Parameters<MultisigSigner['multisigKey']>): Promise<MultisigKey | undefined> =>
        keyOf(fingerprint),
    ),
    register: jest.fn(async (_wallet: MultisigWallet, _requireLive?: () => void): Promise<void> => undefined),
    signPsbt: jest.fn(async (psbt: string, _context: MultisigSignContext) => signedBy(fingerprint, psbt)),
  };
  return signer satisfies MultisigSigner;
}

export const derivations = ({ keys }: MultisigAddress): [Uint8Array, { fingerprint: number; path: number[] }][] =>
  keys.map(({ publicKey, fingerprint, path }) => [
    publicKey,
    { fingerprint: parseInt(fingerprint, 16), path: bip32Path(path) },
  ]);

export interface MultisigPrepareOptions {
  /** The wallet that pays; {@link WALLET} without one. */
  wallet?: MultisigWallet;
  /** The chain, index and amount of each spent output. */
  from?: [chain: 0 | 1, index: number, amount: number][];
  destination?: string;
  amount?: number;
  fee?: number;
  feeRate?: number;
  /** `null`: no change output; what the outputs leave is the fee. */
  changeIndex?: number | null;
}

/** The virtual size as wallet-api estimates it: 72-byte signatures, 41 + 254/4 vB per input. */
export const vsizeOf = (inputs: number, scripts: Uint8Array[]) =>
  Math.ceil((4 * (10 + 41 * inputs + scripts.reduce((sum, { length }) => sum + 9 + length, 0)) + 2 + 254 * inputs) / 4);

/** The parts of a payment on regtest, before they become a PSBT. */
export function multisigParts(options: MultisigPrepareOptions = {}) {
  const { wallet = WALLET, destination = DESTINATION, feeRate = 2, changeIndex = 0 } = options;
  const from = options.from ?? [
    [0, 0, 40_000],
    [0, 1, 25_000],
  ];
  const inputs = from.map(([chain, index, amount], i) => {
    const address = wallet.address(chain, index);
    const outputs = [
      { script: FOREIGN_SCRIPT, amount: 1_000n },
      { script: address.script, amount: BigInt(amount) },
    ];
    const funding = fundingTransaction(outputs, { seed: 0x51 + 0x10 * i });
    return { address, amount: BigInt(amount), funding, vout: 1 };
  });
  const total = from.reduce((sum, [, , amount]) => sum + amount, 0);
  const change = changeIndex === null ? undefined : wallet.address(1, changeIndex);
  const recipient = bitcoinOutputScript(destination, 'regtest');
  const vsize = vsizeOf(inputs.length, [recipient, ...(change ? [change.script] : [])]);
  const fee = options.fee ?? Math.ceil(feeRate * vsize);
  const amount = options.amount ?? (change ? 50_000 : total - fee);
  return { inputs, recipient, destination, change, amount, fee, feeRate, vsize, left: total - amount - fee };
}

type InputFields = Parameters<Transaction['addInput']>[0];
type OutputFields = Parameters<Transaction['addOutput']>[0];
/** What a test changes in the fields of the inputs and outputs before they are added. */
export interface MultisigEdit {
  input?: (fields: InputFields, i: number) => InputFields;
  output?: (fields: OutputFields, i: number) => OutputFields;
}

/** The PSBT of `parts` as wallet-api builds it: both UTXO fields, witness scripts and the three derivations. */
export function multisigTransaction(
  { inputs, recipient, change, amount, left }: ReturnType<typeof multisigParts>,
  { input = (fields) => fields, output = (fields) => fields }: MultisigEdit = {},
) {
  const tx = new Transaction();
  inputs.forEach(({ address, amount: value, funding, vout }, i) => {
    const fields = {
      txid: funding.txid,
      index: vout,
      witnessUtxo: { script: address.script, amount: value },
      nonWitnessUtxo: funding.raw,
      witnessScript: address.witnessScript,
      bip32Derivation: derivations(address),
    };
    tx.addInput(input(fields, i));
  });
  tx.addOutput(output({ script: recipient, amount: BigInt(amount) }, 0));
  if (change) {
    const { script, witnessScript } = change;
    tx.addOutput(output({ script, amount: BigInt(left), witnessScript, bip32Derivation: derivations(change) }, 1));
  }
  return tx;
}

/** The answer of `ultraPrepare` for a payment of 50,000 sat at 2 sat/vB from two outputs, with change at 1/0. */
export function multisigPrepare(options: MultisigPrepareOptions = {}, edit: MultisigEdit = {}): WalletUltraPrepare {
  const parts = multisigParts(options);
  const psbt = base64.encode(multisigTransaction(parts, edit).toPSBT(0));
  const { inputs, destination, change, amount, fee, feeRate, vsize, left } = parts;
  return {
    preparedId: '88888888-8888-4888-8888-888888888888',
    psbt,
    txid: bitcoinPsbtTxid(psbt),
    expiresAt: '2026-11-28T00:30:00.000Z',
    destination,
    amount,
    fee,
    feeRate,
    change: change ? left : 0,
    changeAddress: change ? change.address : null,
    vsize,
    inputs: inputs.map(({ funding, vout, amount: value, address }) => ({
      txid: funding.txid,
      vout,
      value: Number(value),
      address: address.address,
    })),
    outputs: [
      { address: destination, value: amount, kind: 'destination' as const },
      ...(change ? [{ address: change.address, value: left, kind: 'change' as const }] : []),
    ],
  } as WalletUltraPrepare;
}

/** One address row of the Ultra account view. */
export const ultraRow = (chain: 0 | 1, index: number, used: boolean) =>
  ({ address: WALLET.address(chain, index).address, chain, index, used }) as unknown as WalletUltraAddress;

/** The wallet in the Ultra account view. */
export const VIEW = {
  id: '12121212-1212-4212-8212-121212121212',
  descriptor: DESCRIPTOR,
  addresses: [ultraRow(0, 0, true), ultraRow(0, 1, true), ultraRow(0, 2, false), ultraRow(1, 0, false)],
};

export const PARAMS = { wallet: VIEW, destination: DESTINATION, amount: 50_000, feeRateSatPerVb: 2 };

/** The partial signatures of a PSBT, in hex. */
export const signaturesOf = (psbt: string): string[] => {
  const tx = Transaction.fromPSBT(base64.decode(psbt));
  return Array.from({ length: tx.inputsLength }, (_, i) => tx.getInput(i).partialSig ?? [])
    .flat()
    .map(([, signature]) => bytesToHex(signature));
};

/** A wallet-api that answers `prepare`, combines what it is sent, and accepts every submit. */
export function fakeUltraApi(prepare: WalletUltraPrepare) {
  const ultraPrepare = jest.fn(async (..._args: unknown[]) => prepare);
  const ultraCombine = jest.fn(async (_chain: string, { psbts }: { psbts: string[] }) => {
    const [first, ...others] = psbts.map((psbt) => Transaction.fromPSBT(base64.decode(psbt)));
    for (const other of others) first.combine(other);
    const signatures = Array.from({ length: first.inputsLength }, (_, i) => first.getInput(i).partialSig?.length ?? 0);
    return { psbt: base64.encode(first.toPSBT(0)), signatures, complete: signatures.every((count) => count >= 2) };
  });
  const ultraSubmit = jest.fn(async (_chain: string, request: { preparedId: string; psbt: string }) => ({
    txid: bitcoinPsbtTxid(request.psbt),
    prepareId: request.preparedId,
    status: 'queued',
    alreadySubmitted: false,
  }));
  const bitcoinCancelPrepare = jest.fn(async (..._args: unknown[]): Promise<void> => undefined);
  const bitcoinFees = jest.fn(async (..._args: unknown[]) => ({ rates: { fast: 5, normal: 2, slow: 1 } }));
  const bitcoinCheckPrepare = jest.fn(async (..._args: unknown[]): Promise<void> => undefined);
  const calls = { ultraPrepare, ultraCombine, ultraSubmit, bitcoinCancelPrepare, bitcoinCheckPrepare, bitcoinFees };
  return { api: { ...calls } as unknown as WalletApi, ...calls };
}
