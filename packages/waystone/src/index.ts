// @dfx.swiss/waystone: BIP-360 P2MR construction, P2MR spends (signature message, BIP-340 signing, witness check) and
// the EXPERIMENTAL offline Waystone signing demo. Regtest experiments only; no consensus or interoperability claim.
export { WaystoneError, isWaystoneError } from './errors';
export { bytesToHex, hexToBytes } from './bytes';

export { P2MR_SPEC, WAYSTONE_PROPOSAL_URL, WAYSTONE_UNSUPPORTED } from './sources';
export type { WaystoneUnsupported, WaystoneUnsupportedPart } from './sources';

export {
  BITCOIN_HRP,
  P2MR_MAX_DEPTH,
  P2MR_WITNESS_VERSION,
  TAPSCRIPT_LEAF_VERSION,
  compactSize,
  decodeP2mrAddress,
  isLeafVersion,
  p2mrAddress,
  p2mrBranchHash,
  p2mrLeafHash,
  p2mrOutput,
  p2mrRootFromControlBlock,
  p2mrScriptPubKey,
  p2mrTree,
  p2mrWitnessProgram,
  taggedHash,
  verifyP2mrControlBlock,
} from './p2mr';
export type { BitcoinNetwork, P2mrLeaf, P2mrLeafInput, P2mrTree, P2mrTreeNode } from './p2mr';

export {
  VALID_HASH_TYPES,
  checkP2mrInput,
  checkP2mrWitness,
  checksigLeafKey,
  checksigLeafScript,
  executeTapscriptChecksig,
  p2mrSigHash,
  p2mrSigMsg,
  signP2mrChecksigLeaf,
} from './p2mr-spend';
export type {
  P2mrLeafExecution,
  P2mrLeafExecutor,
  P2mrPrevout,
  P2mrSigMsgInput,
  P2mrSpendCheck,
  P2mrSpendError,
} from './p2mr-spend';

export { MAX_RAW_TX_BYTES, parseRawTx, serializeRawTx } from './transaction';
export type { RawTx, RawTxInput, RawTxOutput } from './transaction';

export {
  CSV_144_DROP,
  WAYSTONE_REGTEST_OUTPUT_SATS,
  WAYSTONE_REGTEST_PREVOUT_SATS,
  syntheticRegtestSpend,
  waystoneRegtestSpend,
} from './regtest-spend';
export type { WaystoneRegtestSpend } from './regtest-spend';

// EXPERIMENTAL offline Waystone signing demo: assumed leaf version, prefix bytes and secp521r1 scheme.
export {
  P521_DEMO_PUBLIC_KEY_BYTES,
  P521_DEMO_SECRET_KEY_BYTES,
  P521_DEMO_SIGNATURE_BYTES,
  p521DemoPublicKey,
  p521DemoRandomSecretKey,
  p521DemoSign,
  p521DemoVerify,
} from './demo/p521-schnorr';
export {
  WAYSTONE_DEMO_ASSUMPTIONS,
  WAYSTONE_DEMO_HASH_TYPE,
  WAYSTONE_DEMO_KEY_TYPES,
  WAYSTONE_DEMO_LEAF_VERSION,
  checkWaystoneDemoInput,
  executeWaystoneDemoLeaf,
  parseWaystoneDemoLeaf,
  signWaystoneDemo,
  signWaystoneDemoInput,
  waystoneDemoLeafScript,
  waystoneDemoLeaves,
  waystoneDemoPublicKey,
  waystoneDemoSignature,
} from './demo/demo-leaf';
export type {
  WaystoneDemoInputSigning,
  WaystoneDemoKeyType,
  WaystoneDemoKeyTypeInfo,
  WaystoneDemoKeys,
  WaystoneDemoReport,
} from './demo/demo-leaf';
