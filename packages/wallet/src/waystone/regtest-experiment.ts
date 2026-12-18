import type {
  WalletWaystonePrepare,
  WalletWaystonePrepareRequest,
  WalletWaystoneVerify,
  WalletWaystoneVerifyRequest,
} from '@dfx.swiss/core';
import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { isRegtestAllowed, type WalletEnv } from '../config/environment';
import { bytesToHex, concatBytes, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import {
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  TAPSCRIPT_LEAF_VERSION,
  type P2mrLeafInput,
  type P2mrTree,
} from './p2mr';
import { checkP2mrInput, checksigLeafScript, p2mrSigHash, type P2mrPrevout } from './p2mr-spend';
import { P2MR_SPEC, WAYSTONE_UNSUPPORTED, type WaystoneUnsupported } from './sources';
import { serializeRawTx, type RawTx } from './transaction';

/**
 * The regtest-only Waystone/P2MR experiment of the passkey wallet (wallet-api switch `waystoneRegtest`).
 *
 * The device makes a disposable secp256k1 key from the CSPRNG for one run. It is never derived from the wallet seed,
 * never stored and never sent; it is zeroed when the run ends. wallet-api builds the P2MR output of a two-leaf tree over
 * that key and an unsigned spend of a synthetic prevout (never on chain). The device recomputes all of it itself and
 * signs only when wallet-api's answer is byte for byte what it computed (`waystone-prepare-mismatch` otherwise). It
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

/** The value of the synthetic prevout and of the spend's first output. */
export const WAYSTONE_REGTEST_PREVOUT_SATS = 100_000n;
export const WAYSTONE_REGTEST_OUTPUT_SATS = 99_000n;
const PREVOUT_TAG = 'dfx.swiss/waystone-regtest/synthetic-prevout/v1';
const MARKER = 'dfx-waystone-regtest-experiment';
const SPENT_LEAF = 0;

/** What wallet-api must answer for `publicKey`, computed on the device from the contract alone. */
export interface WaystoneRegtestSpend {
  tree: P2mrTree;
  scriptPubKey: Uint8Array;
  address: string;
  tx: RawTx;
  prevouts: P2mrPrevout[];
  sigHash: Uint8Array;
}

/**
 * The tree, the output and the synthetic spend for an x-only key: leaf 0 `<key> OP_CHECKSIG`, leaf 1 `144
 * OP_CHECKSEQUENCEVERIFY OP_DROP <key> OP_CHECKSIG`, both leaf version 0xc0; one input spending a prevout whose txid is
 * `SHA256(tag || root)`; outputs 99000 sats back to the same output and an OP_RETURN marker.
 */
export function waystoneRegtestSpend(xOnlyKey: Uint8Array): WaystoneRegtestSpend {
  const checksig = checksigLeafScript(xOnlyKey);
  return syntheticRegtestSpend(
    [
      { script: checksig, leafVersion: TAPSCRIPT_LEAF_VERSION },
      { script: concatBytes(CSV_144_DROP, checksig), leafVersion: TAPSCRIPT_LEAF_VERSION },
    ],
    0x00,
    0x00,
  );
}

/** `144 OP_CHECKSEQUENCEVERIFY OP_DROP`, the prefix of the second leaf. */
export const CSV_144_DROP = Uint8Array.of(0x02, 0x90, 0x00, 0xb2, 0x75);

/**
 * The output of `leaves` and the synthetic spend of leaf 0 (see {@link waystoneRegtestSpend}) with its signature hash
 * for `hashType` and `keyVersion`.
 */
export function syntheticRegtestSpend(
  leaves: readonly [P2mrLeafInput, P2mrLeafInput],
  hashType: number,
  keyVersion: number,
): WaystoneRegtestSpend {
  const tree = p2mrTree(leaves);
  const scriptPubKey = p2mrScriptPubKey(tree.merkleRoot);
  const marker = utf8ToBytes(MARKER);
  const tx: RawTx = {
    version: 2,
    inputs: [
      {
        txid: sha256(concatBytes(utf8ToBytes(PREVOUT_TAG), tree.merkleRoot)),
        vout: 0,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [],
      },
    ],
    outputs: [
      { amount: WAYSTONE_REGTEST_OUTPUT_SATS, script: scriptPubKey },
      { amount: 0n, script: concatBytes(Uint8Array.of(0x6a, marker.length), marker) },
    ],
    lockTime: 0,
  };
  const prevouts = [{ amount: WAYSTONE_REGTEST_PREVOUT_SATS, script: scriptPubKey }];
  const sigHash = p2mrSigHash({
    tx,
    inputIndex: 0,
    prevouts,
    hashType,
    keyVersion,
    leafHash: tree.leaves[SPENT_LEAF].leafHash,
  });
  return { tree, scriptPubKey, address: p2mrAddress(tree.merkleRoot, 'regtest'), tx, prevouts, sigHash };
}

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
    sources: { bip360: { version: P2MR_SPEC.version, commit: P2MR_SPEC.commit } },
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
      hashType: 0,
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

function apiError(error: unknown): WalletError {
  const code = (error as { code?: unknown } | undefined)?.code;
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
    const privateKey = (this.deps.randomPrivateKey ?? schnorr.utils.randomPrivateKey)();
    try {
      const publicKey = schnorr.getPublicKey(privateKey);
      const expected = waystoneRegtestSpend(publicKey);
      const prepared = await api.waystoneRegtestPrepare({ publicKey: bytesToHex(publicKey) }).catch((error) => {
        throw apiError(error);
      });
      if (!sameAnswer(prepared, expected)) throw new WalletError('waystone-prepare-mismatch');

      const leaf = expected.tree.leaves[SPENT_LEAF];
      const signature = schnorr.sign(expected.sigHash, privateKey);
      const tampered = signature.slice();
      tampered[0] ^= 0x01;
      const witnessOf = (sig: Uint8Array) => [sig, leaf.script, leaf.controlBlock];
      const deviceCheck = (sig: Uint8Array) =>
        checkOf(
          checkP2mrInput(
            { ...expected.tx, inputs: [{ ...expected.tx.inputs[0], witness: witnessOf(sig) }] },
            0,
            expected.prevouts,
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
