import { isWalletFeatureEnabled, type WalletConfig } from '@dfx.swiss/core';
import {
  p521DemoRandomSecretKey,
  signWaystoneDemo,
  type WaystoneDemoKeyType,
  type WaystoneDemoReport,
} from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
import { isRegtestAllowed, type WalletEnv } from '../config/environment';
import { wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * The wallet's entry to the EXPERIMENTAL offline Waystone signing demo of `@dfx.swiss/waystone` (`signWaystoneDemo`):
 * it runs only while wallet-api's switch `waystoneRegtest` is on in the config the caller loaded (an absent switch or
 * config counts as off), only in environments with regtest (never PRD), makes fresh synthetic keys from the CSPRNG for
 * each run (never from the wallet seed), and zeroes them afterwards. The demo itself makes no request; it needs no key
 * of the wallet, so every kind of session runs it alike.
 */

export interface WaystoneDemoOptions {
  /** `GET /v1/wallet/config` as the caller loaded it; the demo runs only while `features.waystoneRegtest` is true. */
  config: WalletConfig | undefined;
  env: WalletEnv;
  regtestEnvs?: readonly WalletEnv[];
  keyType: WaystoneDemoKeyType;
  /** Sources of the synthetic keys; tests only. Default: the CSPRNG. */
  randomSecp256k1Key?: () => Uint8Array;
  randomSecp521r1Key?: () => Uint8Array;
}

/** Runs the offline demo once with fresh synthetic keys. */
export function runWaystoneOfflineDemo(options: WaystoneDemoOptions): WaystoneDemoReport {
  if (!isWalletFeatureEnabled(options.config, 'waystoneRegtest')) throw new WalletError('waystone-feature-disabled');
  if (!isRegtestAllowed(options.env, options.regtestEnvs)) throw new WalletError('waystone-regtest-unavailable');
  const secp256k1SecretKey = (options.randomSecp256k1Key ?? schnorr.utils.randomPrivateKey)();
  const secp521r1SecretKey = (options.randomSecp521r1Key ?? p521DemoRandomSecretKey)();
  try {
    return signWaystoneDemo({ keyType: options.keyType, secp256k1SecretKey, secp521r1SecretKey });
  } catch (cause) {
    throw new WalletError((cause as { code?: string }).code ?? 'waystone-demo-failed', undefined, { cause });
  } finally {
    wipeBytes(secp256k1SecretKey, secp521r1SecretKey);
  }
}
