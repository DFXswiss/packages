// @dfx.swiss/waystone: the Waystone BIP drafts in TypeScript: P2MR outputs and spends, Wayscript (leaf version 0xc2),
// secp521r1 Schnorr signatures and SHRINCS. The drafts are not active on any Bitcoin network.
export { WaystoneError, isWaystoneError } from './errors';
export { bytesToHex, hexToBytes } from './bytes';
export { taggedHash } from './tagged-hash';

export { SHRINCS_C_SOURCE, WAYSTONE_PROPOSAL_URL, WAYSTONE_SPECS, WAYSTONE_UNSUPPORTED } from './sources';
export type { WaystoneUnsupported, WaystoneUnsupportedPart } from './sources';

// Outputs: script trees, control blocks, addresses, annexes.
export {
  ANNEX_TAG,
  BITCOIN_HRP,
  P2MR_MAX_DEPTH,
  P2MR_WITNESS_VERSION,
  WAYSCRIPT_LEAF_VERSION,
  compactSize,
  decodeP2mrAddress,
  isLeafVersion,
  p2mrAddress,
  p2mrAnnex,
  p2mrBranchHash,
  p2mrLeafHash,
  p2mrRootFromControlBlock,
  p2mrScriptPubKey,
  p2mrTree,
  p2mrWitnessProgram,
  verifyP2mrControlBlock,
} from './p2mr';
export type {
  BitcoinNetwork,
  P2mrLeaf,
  P2mrLeafInput,
  P2mrPrevout,
  P2mrTree,
  P2mrTreeNode,
  P2mrTreeOptions,
} from './p2mr';

// Spends: the consensus rules of both drafts for one input.
export { checkP2mrInput } from './p2mr-spend';
export type { P2mrSpendCheck, P2mrSpendError } from './p2mr-spend';

export { MAX_RAW_TX_BYTES, parseRawTx, serializeRawTx } from './transaction';
export type { RawTx, RawTxInput, RawTxOutput } from './transaction';

// Wayscript: key types, signature message, signatures, script execution.
export {
  WAYSCRIPT_COMPONENTS,
  WAYSCRIPT_KEY_TYPES,
  isWayscriptPublicKey,
  splitWayscriptKey,
  wayscriptChecksigScript,
  wayscriptKeyType,
  wayscriptPublicKey,
  wayscriptSignatureCost,
} from './wayscript/key-types';
export type { WayscriptComponent, WayscriptKeyType, WayscriptParts, WayscriptScheme } from './wayscript/key-types';
export {
  NO_CODE_SEPARATOR,
  WAYSCRIPT_HASH_TYPES,
  isWayscriptHashType,
  p2mrAnnexes,
  wayscriptSigHash,
  wayscriptSigMsg,
} from './wayscript/signature-message';
export type { WayscriptSigMsgInput } from './wayscript/signature-message';
export {
  WAYSCRIPT_SHRINCS_CONTEXT,
  signWayscriptInput,
  splitWayscriptSignature,
  verifyWayscriptSignature,
  wayscriptPublicKeyOf,
} from './wayscript/signature';
export type { WayscriptSecretKeys, WayscriptSigning } from './wayscript/signature';
export {
  WAYSCRIPT_MAX_INITIAL_ELEMENT_BYTES,
  WAYSCRIPT_MAX_PUSH_BYTES,
  WAYSCRIPT_MAX_STACK_ELEMENTS,
  executeWayscript,
} from './wayscript/interpreter';
export type { WayscriptError, WayscriptExecution } from './wayscript/interpreter';

// Schnorr signatures for secp521r1.
export {
  SECP521R1_PUBLIC_KEY_BYTES,
  SECP521R1_SECRET_KEY_BYTES,
  SECP521R1_SIGNATURE_BYTES,
  isSecp521r1PublicKey,
  secp521r1PublicKey,
  secp521r1SecretKey,
  secp521r1SecretKeyFromScalar,
  secp521r1Sign,
  secp521r1Verify,
} from './secp521r1/schnorr';

// SHRINCS (BIP 363, draft): the pinned shrincs-c, embedded as WebAssembly; signs statelessly, verifies both forms.
export {
  SHRINCS_MAX_CONTEXT_BYTES,
  SHRINCS_PUBLIC_KEY_BYTES,
  SHRINCS_SECRET_KEY_BYTES,
  SHRINCS_SEED_BYTES,
  SHRINCS_SPEC,
  SHRINCS_STATELESS_SIGNATURE_BYTES,
  SHRINCS_STRUCTURE,
  instantiateShrincs,
  loadShrincs,
} from './shrincs/shrincs';
export type { Shrincs, ShrincsKeyPair, ShrincsWasmRuntime } from './shrincs/shrincs';

// The wallet's output on the DFX test network v3: key type 0x43 in a single Wayscript leaf.
export {
  WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX,
  WAYSTONE_TRIPLE_HASH_TYPE,
  WAYSTONE_TRIPLE_KEY_TYPE,
  WAYSTONE_TRIPLE_KEY_TYPE_BYTE,
  WAYSTONE_TRIPLE_MAX_INPUTS,
  WAYSTONE_TRIPLE_PUBLIC_KEY_BYTES,
  WAYSTONE_TRIPLE_SCRIPT_BYTES,
  WAYSTONE_TRIPLE_SIGNATURE_BYTES,
  checkWaystoneTripleInput,
  isWaystoneTriplePublicKey,
  parseWaystoneTripleLeaf,
  signWaystoneTripleInput,
  waystoneTripleLeafScript,
  waystoneTripleOutput,
  waystoneTriplePublicKey,
} from './triple/triple-leaf';
export type {
  WaystoneTripleCheck,
  WaystoneTripleInputSigning,
  WaystoneTripleKeyType,
  WaystoneTripleOutput,
  WaystoneTripleSecretKeys,
} from './triple/triple-leaf';

// The synthetic spend of the regtest experiment, which is never broadcast.
export {
  CSV_144_DROP,
  WAYSTONE_REGTEST_HASH_TYPE,
  WAYSTONE_REGTEST_OUTPUT_SATS,
  WAYSTONE_REGTEST_PREVOUT_SATS,
  waystoneRegtestSpend,
} from './regtest-spend';
export type { WaystoneRegtestSpend } from './regtest-spend';
