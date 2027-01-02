import type { WalletEvmNetworkId, WalletSubmitConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { utf8ToBytes } from '../util/bytes';
import { readFields, readText } from './evm-fields';

/** The prepared payment a confirmation is bound to: its network, `prepareId` and what is about to be signed. */
export interface ConfirmableEvmPayment {
  network: WalletEvmNetworkId;
  prepareId: string;
  /** `0x` and lower-case hex: the signing hash this device computed from the transaction it checked. */
  signingHash: string;
}

/**
 * The gate `EvmSend` asks (`confirmTransaction`) after the review and before it signs: the same contract as
 * `TransactionConfirmer` of `BitcoinSend`. It resolves with the confirmation for the submit, or with `undefined` while
 * wallet-api's feature `transactionPasskeyConfirmation` is off; a rejection signs nothing and releases the payment.
 * `WalletApiAuth.evmTransactionConfirmation` is the gate of a PRF and of a password session,
 * `EmailPasswordWallet.evmTransactionConfirmer` that of an e-mail account.
 */
export type EvmTransactionConfirmer<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> = (
  payment: ConfirmableEvmPayment,
) => Promise<C | undefined>;

/**
 * The payment of a gate, each field read once and checked before anything is asked: one that cannot be read is
 * `evm-unreadable-input`, one with a field that is no text `evm-invalid-intent`.
 */
export function readConfirmablePayment(given: ConfirmableEvmPayment): ConfirmableEvmPayment {
  const { network, prepareId, signingHash } = readFields(given, ['network', 'prepareId', 'signingHash']);
  return {
    network: readText(network) as WalletEvmNetworkId,
    prepareId: readText(prepareId),
    signingHash: readText(signingHash),
  };
}

/** The domain of wallet-api's confirmation digest of an EVM payment. */
export const EVM_CONFIRMATION_DOMAIN = 'dfx-wallet-evm-confirmation:v1';

/**
 * The last 32 bytes of the challenge of an EVM confirmation: SHA-256 of the UTF-8 text of the domain, the network id,
 * the lower-case `prepareId` and the lower-case signing hash with `0x`, joined by `\n` (no trailing newline).
 */
export function evmConfirmationDigest({ network, prepareId, signingHash }: ConfirmableEvmPayment): Uint8Array {
  const lines = [EVM_CONFIRMATION_DOMAIN, network, prepareId.toLowerCase(), signingHash.toLowerCase()];
  return sha256(utf8ToBytes(lines.join('\n')));
}
