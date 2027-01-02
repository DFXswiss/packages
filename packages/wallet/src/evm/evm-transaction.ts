import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { EvmAddress, evmAddressFromPublicKey, toChecksumAddress } from '../derivation/evm-keys';
import { bytesToHex, concatBytes, hexToBytes, isBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { bytesInteger, integerBytes } from './evm-fields';
import { decodeRlp, encodeRlp, RlpItem } from './rlp';

// Package-internal: these functions take any transaction and any key. Only `signEvmTransaction` calls the signer, after
// it checked the transaction against the confirmed intent; none of them is exported from the package index.

interface CommonFields {
  chainId: number;
  nonce: bigint;
  gasLimit: bigint;
  to: EvmAddress;
  value: bigint;
  data: Uint8Array;
}

/** A transaction with its fees. The access list of a type 2 transaction is always empty. */
export type EvmTransactionFields = CommonFields &
  ({ type: 'eip1559'; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { type: 'legacy'; gasPrice: bigint });

/** EIP-2718 type byte of an EIP-1559 transaction. */
const EIP1559_TYPE = 0x02;
/** EIP-155: `v = chain id * 2 + 35 + parity`. */
const EIP155_OFFSET = 35n;
const EMPTY = new Uint8Array();

/** The keccak-256 hash a signature of the transaction commits to (EIP-1559; EIP-155 with `chain id, 0, 0`). */
export function evmSigningHash(transaction: EvmTransactionFields): Uint8Array {
  if (transaction.type === 'eip1559') return keccak_256(typed(eip1559Items(transaction)));
  return keccak_256(encodeRlp([...legacyItems(transaction), integerBytes(BigInt(transaction.chainId)), EMPTY, EMPTY]));
}

/** Signs with a deterministic nonce (RFC 6979) and low s (EIP-2) and returns the serialized transaction. */
export function signEvmFields(transaction: EvmTransactionFields, privateKey: Uint8Array): Uint8Array {
  const { r, s, recovery } = secp256k1.sign(evmSigningHash(transaction), privateKey, { lowS: true });
  const parity = BigInt(recovery);
  if (transaction.type === 'eip1559') {
    return typed([...eip1559Items(transaction), ...[parity, r, s].map(integerBytes)]);
  }
  const v = BigInt(transaction.chainId) * 2n + EIP155_OFFSET + parity;
  return encodeRlp([...legacyItems(transaction), ...[v, r, s].map(integerBytes)]);
}

/** The hash a network knows a signed transaction by. */
export function evmTransactionHash(raw: Uint8Array): Uint8Array {
  return keccak_256(raw);
}

/**
 * The address whose key signed the bytes of a type 2 or EIP-155 transaction, recovered from these bytes alone. Refuses
 * (`invalid-rlp`, `invalid-evm-transaction`) an encoding that is not canonical RLP, another number of fields, and a
 * signature that is not canonical or has a high s. It does not look into the unsigned fields: that they form a valid
 * transaction is known from `checkEvmTransactionWith` and the serialization here, not from this function.
 */
export function recoverEvmSender(raw: Uint8Array): EvmAddress {
  return readSigned(raw).sender;
}

/** A signed transaction read back from its bytes. */
export interface DecodedEvmTransaction {
  sender: EvmAddress;
  transaction: EvmTransactionFields;
}

/**
 * Reads the bytes of a signed type 2 or EIP-155 transaction back into its fields, with the sender its signature names.
 * Refuses what {@link recoverEvmSender} refuses, and fields this package never signs: a `to` that is no address, an
 * integer that is not canonical, and an access list with an entry. Whether the fields are those of an allowed payment is
 * for `checkEvmTransactionWith` to say.
 */
export function decodeEvmTransaction(raw: Uint8Array): DecodedEvmTransaction {
  const { sender, unsigned, legacyChainId } = readSigned(raw);
  if (legacyChainId !== undefined) {
    const [nonce, gasPrice, gasLimit, to, value, data] = unsigned;
    const common = readCommon(legacyChainId, { nonce, gasLimit, to, value, data });
    return { sender, transaction: { type: 'legacy', ...common, gasPrice: readInteger(gasPrice) } };
  }
  const [chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value, data, accessList] = unsigned;
  if (isBytes(accessList) || accessList.length !== 0) throw invalid('it has an access list');
  const fees = {
    maxFeePerGas: readInteger(maxFeePerGas),
    maxPriorityFeePerGas: readInteger(maxPriorityFeePerGas),
  };
  const common = readCommon(readInteger(chainId), { nonce, gasLimit, to, value, data });
  return { sender, transaction: { type: 'eip1559', ...common, ...fees } };
}

function readCommon(
  chainId: bigint,
  { nonce, gasLimit, to, value, data }: Record<'nonce' | 'gasLimit' | 'to' | 'value' | 'data', RlpItem>,
): CommonFields {
  if (!isBytes(to) || to.length !== 20) throw invalid('its recipient is no address');
  if (!isBytes(data)) throw invalid('its data are no bytes');
  return {
    chainId: Number(chainId),
    nonce: readInteger(nonce),
    gasLimit: readInteger(gasLimit),
    to: toChecksumAddress(`0x${bytesToHex(to)}`),
    value: readInteger(value),
    data,
  };
}

/** The sender and the unsigned fields; `legacyChainId` only for a legacy transaction, whose `v` carries it. */
function readSigned(raw: Uint8Array): { sender: EvmAddress; unsigned: readonly RlpItem[]; legacyChainId?: bigint } {
  const isTyped = raw[0] === EIP1559_TYPE;
  const items = decodeRlp(isTyped ? raw.subarray(1) : raw);
  if (isBytes(items) || items.length !== (isTyped ? 12 : 9)) throw invalid('unexpected number of fields');
  const unsigned = items.slice(0, -3);
  const [v, r, s] = items.slice(-3).map(readInteger);

  let parity = v;
  let payload: Uint8Array;
  let legacyChainId: bigint | undefined;
  if (isTyped) {
    payload = typed(unsigned);
  } else {
    // 37 is the smallest v of EIP-155 (chain id 1); 27 and 28 are signatures without replay protection.
    if (v < 37n) throw invalid('no replay protection');
    parity = (v - EIP155_OFFSET) % 2n;
    legacyChainId = (v - EIP155_OFFSET) / 2n;
    payload = encodeRlp([...unsigned, integerBytes(legacyChainId), EMPTY, EMPTY]);
  }
  if (parity > 1n) throw invalid('the signature parity is neither 0 nor 1');
  const sender = evmAddressFromPublicKey(recoverPublicKey(keccak_256(payload), r, s, Number(parity)));
  return { sender, unsigned, legacyChainId };
}

function recoverPublicKey(hash: Uint8Array, r: bigint, s: bigint, parity: number): Uint8Array {
  let publicKey: Uint8Array | undefined;
  try {
    const signature = new secp256k1.Signature(r, s, parity);
    if (!signature.hasHighS()) publicKey = signature.recoverPublicKey(hash).toRawBytes(true);
  } catch {
    // r or s out of range, or no curve point: the same refusal as a high s.
  }
  if (!publicKey) throw invalid('the signature is not valid');
  return publicKey;
}

function readInteger(item: RlpItem): bigint {
  if (!isBytes(item) || item[0] === 0) throw invalid('an integer is not canonical');
  return bytesInteger(item);
}

function eip1559Items(transaction: EvmTransactionFields & { type: 'eip1559' }): RlpItem[] {
  const { chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value, data } = transaction;
  const fees = [BigInt(chainId), nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit].map(integerBytes);
  return [...fees, addressBytes(to), integerBytes(value), data, []];
}

function legacyItems(transaction: EvmTransactionFields & { type: 'legacy' }): RlpItem[] {
  const { nonce, gasPrice, gasLimit, to, value, data } = transaction;
  return [...[nonce, gasPrice, gasLimit].map(integerBytes), addressBytes(to), integerBytes(value), data];
}

function typed(items: readonly RlpItem[]): Uint8Array {
  return concatBytes(Uint8Array.of(EIP1559_TYPE), encodeRlp(items));
}

function addressBytes(address: EvmAddress): Uint8Array {
  return hexToBytes(address.slice(2));
}

function invalid(detail: string): WalletError {
  return new WalletError('invalid-evm-transaction', `Not a signed EVM transaction of this wallet: ${detail}`);
}
