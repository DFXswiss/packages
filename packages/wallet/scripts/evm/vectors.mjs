// Known-answer vectors of the EVM transaction signer of @dfx.swiss/wallet.
//
// Every transaction is built, serialized and signed by ethers and by viem, neither of which the wallet uses, and is
// written only when both give the same bytes and the same hash. The worked example of EIP-155 is copied from the text of
// the EIP and checked with ethers. The keys are those of the public test mnemonics in derivation-v1.json.
//
// Usage (Node >= 22), not part of the workspace or CI:
//   cd packages/wallet/scripts/evm
//   npm run setup      # npm install --no-package-lock --ignore-scripts (exact pins in package.json)
//   npm run vectors    # writes ../../src/__tests__/fixtures/evm-transactions.json

import { getBytes, HDNodeWallet, Interface, Signature, SigningKey, Transaction } from 'ethers';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFunctionData, erc20Abi, keccak256 } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, '../../src/__tests__/fixtures');
const { dependencies } = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'));
const mnemonics = JSON.parse(readFileSync(join(FIXTURES, 'derivation-v1.json'), 'utf8')).vectors.map((v) => v.mnemonic);

const GWEI = 10n ** 9n;
const RECIPIENT = '0x3535353535353535353535353535353535353535';
const OTHER_RECIPIENT = '0x00000000219ab540356cBB839Cbe05303d7705Fa';
const erc20 = new Interface(['function transfer(address to, uint256 amount) returns (bool)']);
const quantity = (value) => `0x${BigInt(value).toString(16)}`;

function assertEqual(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: ${actual} is not ${expected}`);
}

/** Signs one transaction with both libraries: a transfer, a speed-up (the same with another action) or a cancel. */
async function vector({ name, action = 'transfer', mnemonic = 0, accountIndex = 0, chainId, token, ...rest }) {
  const { recipient = RECIPIENT, amount, type = 'eip1559', nonce, gasLimit } = rest;
  const { maxFeePerGas, maxPriorityFeePerGas, gasPrice } = rest;
  const legacy = type === 'legacy';
  const fees = legacy ? { gasPrice } : { maxFeePerGas, maxPriorityFeePerGas };
  const phrase = mnemonics[mnemonic];
  const wallet = HDNodeWallet.fromPhrase(phrase, '', `m/44'/60'/0'/0/${accountIndex}`);
  if (action === 'cancel') {
    assertEqual(rest.recipient, undefined, `${name}: recipient of a cancel`);
    assertEqual(amount, 0n, `${name}: amount of a cancel`);
  }
  const to = action === 'cancel' ? wallet.address : (token ?? recipient);
  const value = token ? 0n : amount;
  const data = token ? erc20.encodeFunctionData('transfer', [recipient, amount]) : '0x';
  if (token) {
    const args = [recipient, amount];
    assertEqual(encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args }), data, `${name}: call data`);
  }

  const byEthers = Transaction.from({ type: legacy ? 0 : 2, chainId, nonce, to, value, data, gasLimit, ...fees });
  byEthers.signature = wallet.signingKey.sign(byEthers.unsignedHash);

  const account = mnemonicToAccount(phrase, { addressIndex: accountIndex });
  assertEqual(account.address, wallet.address, `${name}: sender`);
  const byViem = await account.signTransaction({ type, chainId, nonce, to, value, data, gas: gasLimit, ...fees });
  assertEqual(byViem, byEthers.serialized, `${name}: signed bytes`);
  assertEqual(keccak256(byViem), byEthers.hash, `${name}: hash`);

  return {
    name,
    mnemonic,
    intent: {
      action,
      chainId,
      from: wallet.address,
      accountIndex,
      ...(action === 'transfer' ? {} : { replacedNonce: nonce.toString() }),
      ...(action === 'cancel' ? {} : { asset: token ? { token } : 'native', recipient, amount: amount.toString() }),
      maxFee: (gasLimit * (legacy ? gasPrice : maxFeePerGas)).toString(),
    },
    prepared: {
      type: legacy ? '0x0' : '0x2',
      chainId: quantity(chainId),
      from: wallet.address,
      nonce: quantity(nonce),
      to,
      value: quantity(value),
      data,
      gasLimit: quantity(gasLimit),
      ...Object.fromEntries(Object.entries(fees).map(([field, fee]) => [field, quantity(fee)])),
    },
    signingHash: byEthers.unsignedHash,
    rawTransaction: byEthers.serialized,
    hash: byEthers.hash,
  };
}

/** The first nonce at which `part` (r or s) of the signature starts with a zero byte, which RLP drops. */
async function shortSignature(part, parameters) {
  for (let nonce = 0; nonce < 100_000; nonce++) {
    const result = await vector({ ...parameters, nonce });
    if (getBytes(Transaction.from(result.rawTransaction).signature[part])[0] === 0) return result;
  }
  throw new Error(`No short ${part} found`);
}

const native = { gasLimit: 21_000n, maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: GWEI, amount: 10n ** 18n };
const call = { gasLimit: 65_000n, maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: GWEI };
const TOKENS = [
  { chain: 'Ethereum', chainId: 1, symbol: 'ZCHF', token: '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB' },
  { chain: 'BNB Smart Chain', chainId: 56, symbol: 'USDT', token: '0x55d398326f99059fF775485246999027B3197955' },
  { chain: 'Polygon', chainId: 137, symbol: 'USDC', token: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
  { chain: 'Arbitrum One', chainId: 42161, symbol: 'USDC', token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
  { chain: 'Optimism', chainId: 10, symbol: 'USDC', token: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85' },
  { chain: 'Base', chainId: 8453, symbol: 'USDC', token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
];
const [ethereum, bnb] = TOKENS;

const vectors = [];
for (const [i, { chain, chainId, symbol, token }] of TOKENS.entries()) {
  const keys = { mnemonic: i % mnemonics.length, accountIndex: i % 2 };
  vectors.push(await vector({ name: `${chain}: EIP-1559, native`, ...keys, chainId, ...native, nonce: i }));
  const payment = { chainId, token, ...call, amount: 1_234_567n, nonce: 9 };
  vectors.push(await vector({ name: `${chain}: EIP-1559, ${symbol}`, ...keys, ...payment }));
}
const legacy = { type: 'legacy', chainId: bnb.chainId, gasPrice: 3n * GWEI };
vectors.push(
  await vector({ name: 'BNB Smart Chain: legacy, native', ...legacy, gasLimit: 21_000n, amount: 1n, nonce: 0 }),
  await vector({
    name: 'BNB Smart Chain: legacy, USDT',
    ...legacy,
    token: bnb.token,
    gasLimit: 60_000n,
    amount: 5n * 10n ** 18n,
    nonce: 300,
  }),
);
// The edges of the integer encoding.
for (const [nonce, amount] of [
  [127, 127n],
  [128, 128n],
  [255, 255n],
  [256, 256n],
  [2 ** 40, 2n ** 200n],
]) {
  const name = `Edge: nonce ${nonce}, amount ${amount}`;
  vectors.push(await vector({ name, chainId: 1, ...native, maxPriorityFeePerGas: 0n, amount, nonce }));
}
vectors.push(
  await vector({
    name: 'Edge: the largest token amount, a recipient with leading zeros, account 100',
    accountIndex: 100,
    chainId: ethereum.chainId,
    token: ethereum.token,
    recipient: OTHER_RECIPIENT,
    ...call,
    amount: 2n ** 256n - 1n,
    nonce: 1,
  }),
);
for (const part of ['r', 's']) {
  vectors.push(await shortSignature(part, { name: `Edge: EIP-1559, short ${part}`, chainId: 1, ...native }));
  const parameters = { name: `Edge: legacy, short ${part}`, ...legacy, gasLimit: 21_000n, amount: 1n };
  vectors.push(await shortSignature(part, parameters));
}

// Replacements of payments above: the same nonce, and fees that are higher by at least an eighth.
const raised = { maxFeePerGas: 40n * GWEI, maxPriorityFeePerGas: 2n * GWEI };
const cancel = { action: 'cancel', amount: 0n, gasLimit: 21_000n };
const bnbPayment = { ...legacy, token: bnb.token, gasLimit: 60_000n, amount: 5n * 10n ** 18n, nonce: 300 };
for (const replacement of [
  { name: 'Speed-up: EIP-1559, native', action: 'speedUp', chainId: 1, ...native, ...raised, nonce: 0 },
  {
    name: 'Speed-up: EIP-1559, ZCHF',
    action: 'speedUp',
    chainId: ethereum.chainId,
    token: ethereum.token,
    ...call,
    ...raised,
    amount: 1_234_567n,
    nonce: 9,
  },
  { name: 'Speed-up: legacy, USDT', action: 'speedUp', ...bnbPayment, gasPrice: 4n * GWEI },
  { name: 'Cancel: EIP-1559', ...cancel, chainId: 1, ...raised, nonce: 9 },
  { name: 'Cancel: legacy', ...cancel, ...legacy, gasPrice: 4n * GWEI, nonce: 300 },
]) {
  vectors.push(await vector(replacement));
}

// The simulated chains of dev, stg and loc: the chain id of the mainnet plus 900000000, and its token contracts.
const simulated = [];
for (const { chain, chainId: mainnet, symbol, token } of TOKENS) {
  const chainId = 900_000_000 + mainnet;
  simulated.push(
    await vector({ name: `Simulated ${chain}: EIP-1559, native`, chainId, ...native, nonce: 0 }),
    await vector({
      name: `Simulated ${chain}: EIP-1559, ${symbol}`,
      chainId,
      token,
      ...call,
      amount: 1_234_567n,
      nonce: 9,
    }),
  );
}
const zchf = { chainId: 900_000_001, token: ethereum.token, ...call, ...raised, amount: 1_234_567n, nonce: 9 };
const usdt = { ...bnbPayment, chainId: 900_000_056 };
simulated.push(
  await vector({ name: 'Simulated Ethereum: speed-up, ZCHF', action: 'speedUp', ...zchf }),
  await vector({ name: 'Simulated Ethereum: cancel', ...cancel, chainId: 900_000_001, ...raised, nonce: 9 }),
  await vector({ name: 'Simulated BNB Smart Chain: legacy, USDT', ...usdt }),
);

// https://eips.ethereum.org/EIPS/eip-155, section "Example": the numbers of the text.
const eip155 = {
  source: 'https://eips.ethereum.org/EIPS/eip-155',
  privateKey: '0x4646464646464646464646464646464646464646464646464646464646464646',
  chainId: 1,
  nonce: '9',
  gasPrice: '20000000000',
  gasLimit: '21000',
  to: '0x3535353535353535353535353535353535353535',
  value: '1000000000000000000',
  signingData: '0xec098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a764000080018080',
  signingHash: '0xdaf5a779ae972f972197303d7b574746c7ef83eadac0f2791ad23db92e4c8e53',
  v: '37',
  r: '18515461264373351373200002665853028612451056578545711640558177340181847433846',
  s: '46948507304638947509940763649030358759909902576025900602547168820602576006531',
};
const example = Transaction.from(eip155.signingData);
assertEqual(example.unsignedHash, eip155.signingHash, 'EIP-155: signing hash');
example.signature = new SigningKey(eip155.privateKey).sign(example.unsignedHash);
assertEqual(BigInt(example.signature.r).toString(), eip155.r, 'EIP-155: r');
assertEqual(BigInt(example.signature.s).toString(), eip155.s, 'EIP-155: s');
assertEqual(Signature.getChainIdV(eip155.chainId, example.signature.v).toString(), eip155.v, 'EIP-155: v');
eip155.rawTransaction = example.serialized;
eip155.from = example.from;

const fixture = {
  description:
    'Signed EVM transactions, generated by packages/wallet/scripts/evm/vectors.mjs with libraries the wallet does not use; both give the same bytes. Test keys of the public mnemonics in derivation-v1.json. Do not edit by hand.',
  libraries: { ethers: dependencies.ethers, viem: dependencies.viem },
  eip155,
  vectors,
  simulated,
};
writeFileSync(join(FIXTURES, 'evm-transactions.json'), `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`${vectors.length} vectors, ${simulated.length} for simulated chains`);
