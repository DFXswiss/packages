// What @dfx.swiss/waystone and the patched node call the same broken rule. The library's name comes first; the node's
// reasons are ids of `nodeErrors` in ../fixtures/wayscript-cases.json or texts of the node.
export const LIBRARY_ERRORS = {
  'script-sig-not-empty': ['Witness requires empty scriptSig'],
  'fewer-than-two-witness-elements': ['witness_empty', 'program_mismatch'],
  'invalid-control-block-size': ['control_size'],
  'witness-program-mismatch': ['program_mismatch'],
  'bad-opcode': ['bad_opcode'],
  'stack-size': ['stack_size'],
  'element-size': ['push_size'],
  'push-size': ['push_size'],
  'large-element': ['large_element'],
  'stack-underflow': ['Operation not valid with the current stack size', 'Operation not valid with the current altstack size'],
  'unbalanced-conditional': ['Invalid OP_IF construction', 'Operation not valid with the current stack size'],
  'minimal-if': ['minimalif'],
  'number-size': ['scriptnum'],
  'verify-failed': [
    'checksigverify',
    'Script failed an OP_VERIFY operation',
    'Script failed an OP_EQUALVERIFY operation',
    'Script failed an OP_NUMEQUALVERIFY operation',
  ],
  'op-return': ['op_return'],
  'disabled-multisig': ['checkmultisig'],
  'negative-locktime': ['Negative locktime'],
  'unsatisfied-locktime': ['Locktime requirement not satisfied'],
  'clean-stack': ['cleanstack'],
  'eval-false': ['eval_false'],
  'empty-public-key': ['pubkey_empty'],
  'signature-budget': ['budget'],
  'key-data-size': ['key_data_size'],
  'invalid-hash-type': ['hash_type'],
  'signature-size': ['sig_size'],
  'invalid-signature': ['sig_secp256k1', 'sig_secp521r1', 'sig_shrincs'],
};

/**
 * The library's known-answer vectors in the form of ../fixtures/wayscript-cases.json. A vector is about one input, but the
 * node judges the transaction. run.sh lets it check the inputs in their order (-par=1), so that it names the first one that
 * fails.
 */
export const libraryCases = ({ funding, cases }) => ({
  funding,
  cases: cases.map(({ group, name, error = 'valid', inputIndex, tx, prevouts }) => ({
    id: `${group}: ${name}`, group, rule: 'vector of the library', expect: error, input: inputIndex, tx, prevouts })),
});
