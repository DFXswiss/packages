import type {
  WalletWaystonePrepare,
  WalletWaystonePrepareRequest,
  WalletWaystoneVerify,
  WalletWaystoneVerifyRequest,
} from '@dfx.swiss/core';
import {
  checkP2mrInput,
  loadShrincs,
  serializeRawTx,
  WAYSTONE_REGTEST_HASH_TYPE,
  WAYSTONE_UNSUPPORTED,
  wayscriptPublicKeyOf,
  waystoneRegtestSpend,
  type Shrincs,
  type WaystoneRegtestSpend,
  type WaystoneUnsupported,
} from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
import { isRegtestAllowed, type WalletEnv } from '../config/environment';
import { bytesToHex, concatBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { WAYSTONE_RULES_VERSION } from './live-core';

/**
 * The regtest-only Waystone experiment of the passkey wallet (wallet-api switch `waystoneRegtest`): one P2MR spend by the
 * standard of https://waystone.info/standard/ with a key of secp256k1 alone. The wallet's own key is never of that type
 * (`WaystoneTripleWallet`). The rules are drafts, not active on Bitcoin.
 *
 * The device makes a disposable secp256k1 key from the CSPRNG for one run. It is never derived from the wallet seed,
 * never stored and never sent; it is zeroed when the run ends. wallet-api builds the P2MR output of a two-leaf tree over
 * that key and an unsigned spend of a synthetic prevout (never on chain). The device recomputes all of it itself and
 * signs only when wallet-api's answer is byte for byte what it computed (`waystone-prepare-mismatch` otherwise). A
 * wallet-api with another `rulesVersion` has no Waystone for it (`waystone-node-unavailable`, no error for the user). It
 * then checks its own witness and one with a tampered signature, and lets wallet-api check both with its own
 * implementation. Nothing is broadcast: there is no route for it. The experiment needs no key of the wallet, so a
 * password session and a PRF session run it alike.
 */

/** The two wallet-api routes of the experiment (`WalletApi` of `@dfx.swiss/core` has them). */
export interface WaystoneRegtestApi {
  waystoneRegtestPrepare(request: WalletWaystonePrepareRequest): Promise<WalletWaystonePrepare>;
  waystoneRegtestVerify(request: WalletWaystoneVerifyRequest): Promise<WalletWaystoneVerify>;
}

export interface WaystoneRegtestExperimentDeps {
  api: WaystoneRegtestApi;
  /** Environment of the app build; regtest is refused on PRD whatever `regtestEnvs` says. */
  env: WalletEnv;
  regtestEnvs?: readonly WalletEnv[];
  /** Source of the disposable key; tests only. Defaults to the CSPRNG. */
  randomPrivateKey?: () => Uint8Array;
}

/** A result of a witness check: `error` names the first rule broken. */
export interface WaystoneCheck {
  valid: boolean;
  error?: string;
}

export interface WaystoneRegtestReport {
  network: 'regtest';
  address: string;
  merkleRoot: string;
  scriptPubKey: string;
  leafCount: number;
  spentLeafIndex: number;
  controlBlock: string;
  sigHash: string;
  /** The witness of the synthetic spend: signature, leaf script, control block. Holds no secret. */
  witness: string[];
  device: WaystoneCheck;
  walletApi: WaystoneCheck;
  tamperedSignature: { device: WaystoneCheck; walletApi: WaystoneCheck };
  broadcast: false;
  unsupported: readonly WaystoneUnsupported[];
}

const SPENT_LEAF = 0;
/** The key type of the disposable key, a copy of the standard's value for secp256k1 alone. */
const KEY_TYPE = 0x01;

/** The fields of a prepare answer the device signs on; a malformed answer throws. */
function projection(value: WalletWaystonePrepare): string {
  return JSON.stringify({
    network: value.network,
    blockchain: value.blockchain,
    broadcast: value.broadcast,
    output: {
      merkleRoot: value.output.merkleRoot,
      scriptPubKey: value.output.scriptPubKey,
      address: value.output.address,
    },
    leaves: value.leaves.map(({ leafVersion, script, leafHash, controlBlock }) => ({
      leafVersion,
      script,
      leafHash,
      controlBlock,
    })),
    spend: {
      unsignedTx: value.spend.unsignedTx,
      inputIndex: value.spend.inputIndex,
      prevouts: value.spend.prevouts.map(({ amountSats, scriptPubKey }) => ({ amountSats, scriptPubKey })),
      leafIndex: value.spend.leafIndex,
      hashType: value.spend.hashType,
      sigHash: value.spend.sigHash,
    },
  });
}

/** Whether wallet-api answered exactly what the device computed; a malformed answer is no match. */
function sameAnswer(answer: WalletWaystonePrepare, expected: WaystoneRegtestSpend): boolean {
  const own: WalletWaystonePrepare = {
    network: 'regtest',
    blockchain: 'BitcoinRegtest',
    broadcast: false,
    sources: {},
    output: {
      merkleRoot: bytesToHex(expected.tree.merkleRoot),
      scriptPubKey: bytesToHex(expected.scriptPubKey),
      address: expected.address,
    },
    leaves: expected.tree.leaves.map((leaf) => ({
      leafVersion: leaf.leafVersion,
      script: bytesToHex(leaf.script),
      leafHash: bytesToHex(leaf.leafHash),
      controlBlock: bytesToHex(leaf.controlBlock),
    })),
    spend: {
      unsignedTx: bytesToHex(serializeRawTx(expected.tx)),
      inputIndex: 0,
      prevouts: expected.prevouts.map((prevout) => ({
        amountSats: Number(prevout.amount),
        scriptPubKey: bytesToHex(prevout.script),
      })),
      leafIndex: SPENT_LEAF,
      hashType: WAYSTONE_REGTEST_HASH_TYPE,
      sigHash: bytesToHex(expected.sigHash),
    },
    unsupported: [],
  };
  try {
    return projection(answer) === projection(own);
  } catch {
    return false;
  }
}

/**
 * A refusal of wallet-api. Under `WAYSTONE_RULES_VERSION` both requests are always well-formed, so 400 comes from a
 * wallet-api with another `rulesVersion` (a lower one takes another form of public key): Waystone is not available there.
 */
function apiError(error: unknown): WalletError {
  const { code, statusCode } = (error ?? {}) as { code?: unknown; statusCode?: unknown };
  if (statusCode === 400) return new WalletError('waystone-node-unavailable', undefined, { cause: error });
  if (code === 'WalletFeatureDisabled')
    return new WalletError('waystone-feature-disabled', undefined, { cause: error });
  if (code === 'WaystoneRegtestUnavailable') {
    return new WalletError('waystone-regtest-unavailable', undefined, { cause: error });
  }
  return new WalletError('waystone-request-failed', undefined, { cause: error });
}

function checkOf(result: { valid: boolean; error?: string }): WaystoneCheck {
  return result.valid ? { valid: true } : { valid: false, error: result.error };
}

export class WaystoneRegtestExperiment {
  constructor(private readonly deps: WaystoneRegtestExperimentDeps) {}

  /** Runs the experiment once with a fresh disposable key. */
  async run(): Promise<WaystoneRegtestReport> {
    const { api, env, regtestEnvs } = this.deps;
    if (!isRegtestAllowed(env, regtestEnvs)) throw new WalletError('waystone-regtest-unavailable');
    let shrincs: Shrincs;
    try {
      // The check of a witness covers every key type of the drafts, so it takes the SHRINCS module for this one too.
      shrincs = await loadShrincs();
    } catch (cause) {
      throw new WalletError('waystone-request-failed', undefined, { cause });
    }
    const privateKey = (this.deps.randomPrivateKey ?? schnorr.utils.randomPrivateKey)();
    try {
      const publicKey = wayscriptPublicKeyOf(KEY_TYPE, { secp256k1: privateKey });
      const expected = waystoneRegtestSpend(publicKey);
      const prepared = await api.waystoneRegtestPrepare({ publicKey: bytesToHex(publicKey) }).catch((error) => {
        throw apiError(error);
      });
      if (prepared?.rulesVersion !== WAYSTONE_RULES_VERSION) throw new WalletError('waystone-node-unavailable');
      if (!sameAnswer(prepared, expected)) throw new WalletError('waystone-prepare-mismatch');

      const leaf = expected.tree.leaves[SPENT_LEAF];
      const hashType = Uint8Array.of(WAYSTONE_REGTEST_HASH_TYPE);
      const signature = concatBytes(schnorr.sign(expected.sigHash, privateKey), hashType);
      const tampered = signature.slice();
      tampered[0] ^= 0x01;
      const witnessOf = (sig: Uint8Array) => [sig, leaf.script, leaf.controlBlock];
      const deviceCheck = (sig: Uint8Array) =>
        checkOf(
          checkP2mrInput(
            { ...expected.tx, inputs: [{ ...expected.tx.inputs[0], witness: witnessOf(sig) }] },
            0,
            expected.prevouts,
            shrincs,
          ),
        );
      const walletApiCheck = async (sig: Uint8Array) =>
        checkOf(
          await api
            .waystoneRegtestVerify({
              unsignedTx: prepared.spend.unsignedTx,
              prevouts: prepared.spend.prevouts,
              inputIndex: 0,
              witness: witnessOf(sig).map(bytesToHex),
            })
            .catch((error) => {
              throw apiError(error);
            }),
        );

      return {
        network: 'regtest',
        address: expected.address,
        merkleRoot: bytesToHex(expected.tree.merkleRoot),
        scriptPubKey: bytesToHex(expected.scriptPubKey),
        leafCount: expected.tree.leaves.length,
        spentLeafIndex: SPENT_LEAF,
        controlBlock: bytesToHex(leaf.controlBlock),
        sigHash: bytesToHex(expected.sigHash),
        witness: witnessOf(signature).map(bytesToHex),
        device: deviceCheck(signature),
        walletApi: await walletApiCheck(signature),
        tamperedSignature: { device: deviceCheck(tampered), walletApi: await walletApiCheck(tampered) },
        broadcast: false,
        unsupported: WAYSTONE_UNSUPPORTED,
      };
    } finally {
      wipeBytes(privateKey);
    }
  }
}
