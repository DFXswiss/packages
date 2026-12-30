import type { WalletEnv } from '../config/environment';
import type { EvmAddress } from '../derivation/evm-keys';
import { KeyRing, withPrivateKey } from '../derivation/keyring';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { EVM_CALLS } from './evm-calls';
import { checkEvmTransactionWith, PreparedEvmTransaction } from './evm-check';
import { isObject, readFields } from './evm-fields';
import type { EvmIntent } from './evm-intent';
import { evmTransactionHash, recoverEvmSender, signEvmFields } from './evm-transaction';

export interface EvmSignRequest {
  /** What the user confirmed. */
  intent: EvmIntent;
  /** The transaction to sign. */
  prepared: PreparedEvmTransaction;
  /**
   * The environment the app was built for, never a value of an answer: `prd` signs for mainnets only, every other one
   * for the simulated chains only. Default `prd`.
   */
  env?: WalletEnv;
}

export interface SignedEvmTransaction {
  /** The serialized transaction as `eth_sendRawTransaction` takes it, `0x`-prefixed lower-case hex. */
  rawTransaction: string;
  /** The transaction hash, `0x`-prefixed lower-case hex. */
  hash: string;
  from: EvmAddress;
}

/**
 * The only EVM transaction signer of the wallet: signs `prepared` with the key of the confirmed sender after
 * `checkEvmTransaction` found in it exactly what `intent` says. It takes no hash, no message, no typed data and no
 * call data it cannot decode. Synchronous and without network access: a confirmation gate (as `confirmTransaction` of
 * `BitcoinSend`) runs before it, and the check here repeats on the objects as they are then.
 */
export function signEvmTransaction(keys: KeyRing, request: EvmSignRequest): SignedEvmTransaction {
  // A missing request is a request without an intent: refused by the check, not by a TypeError.
  const given = readFields(isObject(request) ? request : {}, [
    'intent',
    'prepared',
    'env',
  ]) as unknown as EvmSignRequest;
  const { intent, transaction } = checkEvmTransactionWith(EVM_CALLS, given.intent, given.prepared, given.env);
  const { from, accountIndex: index } = intent;
  if (keys.evm(index).address !== from) {
    throw new WalletError('evm-wrong-sender', `${from} is not EVM account ${index} of this wallet`);
  }
  const raw = withPrivateKey(keys, { family: 'evm', index }, (privateKey) => signEvmFields(transaction, privateKey));
  // The bytes leave only when their own signature names the confirmed sender: a guard against a faulty key or signature.
  if (recoverEvmSender(raw) !== from) throw new WalletError('evm-signature-invalid', 'The signature is wrong');
  return { rawTransaction: `0x${bytesToHex(raw)}`, hash: `0x${bytesToHex(evmTransactionHash(raw))}`, from };
}
