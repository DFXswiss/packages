import { equalBytes } from './bytes';
import {
  p2mrAnnex,
  p2mrLeafHash,
  p2mrRootFromControlBlock,
  p2mrWitnessProgram,
  WAYSCRIPT_LEAF_VERSION,
  type P2mrPrevout,
} from './p2mr';
import type { Shrincs } from './shrincs/shrincs';
import type { RawTx } from './transaction';
import { executeWayscript, type WayscriptError } from './wayscript/interpreter';
import { checkInputReference } from './wayscript/signature-message';

/** The first rule a P2MR spend breaks: one of the output type's, else one of the script execution's. */
export type P2mrSpendError =
  | 'not-p2mr-output'
  | 'script-sig-not-empty'
  | 'fewer-than-two-witness-elements'
  | 'invalid-control-block-size'
  | 'witness-program-mismatch'
  | WayscriptError;

export type P2mrSpendCheck =
  | {
      valid: true;
      leafVersion: number;
      merkleRoot: Uint8Array;
      /** False for an undefined leaf version: the spend is valid because no rule applies, not because one was met. */
      executed: boolean;
    }
  | { valid: false; error: P2mrSpendError; leafVersion?: number; merkleRoot?: Uint8Array };

/**
 * Checks the witness of input `inputIndex` of `tx` by the script validation rules of the Waystone draft and, for leaf
 * version 0xc2, of the Wayscript draft; BIP 141 adds that the scriptSig is empty. Every other leaf version succeeds once
 * its Merkle proof does. It never throws for a malformed witness, only for arguments that name no input
 * (`p2mr-invalid-prevouts`, `p2mr-invalid-input-index`).
 */
export function checkP2mrInput(
  tx: RawTx,
  inputIndex: number,
  prevouts: readonly P2mrPrevout[],
  shrincs: Shrincs,
): P2mrSpendCheck {
  checkInputReference(tx, inputIndex, prevouts);
  const { script: scriptPubKey } = prevouts[inputIndex];
  const program = p2mrWitnessProgram(scriptPubKey);
  if (!program) return { valid: false, error: 'not-p2mr-output' };

  const { scriptSig, witness } = tx.inputs[inputIndex];
  if (scriptSig.length > 0) return { valid: false, error: 'script-sig-not-empty' };
  const stack = [...witness];
  if (p2mrAnnex(scriptPubKey, stack)) stack.pop();
  if (stack.length < 2) return { valid: false, error: 'fewer-than-two-witness-elements' };
  const [script, controlBlock] = stack.splice(-2);
  const merkleRoot = p2mrRootFromControlBlock(controlBlock, script);
  if (!merkleRoot) return { valid: false, error: 'invalid-control-block-size' };
  const leafVersion = controlBlock[0];
  if (!equalBytes(merkleRoot, program)) {
    return { valid: false, error: 'witness-program-mismatch', leafVersion, merkleRoot };
  }
  if (leafVersion !== WAYSCRIPT_LEAF_VERSION) return { valid: true, leafVersion, merkleRoot, executed: false };

  const leafHash = p2mrLeafHash(leafVersion, script);
  const error = executeWayscript({ tx, inputIndex, prevouts, script, stack, leafHash, controlBlock, shrincs });
  return error
    ? { valid: false, error, leafVersion, merkleRoot }
    : { valid: true, leafVersion, merkleRoot, executed: true };
}
