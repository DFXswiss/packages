// EXPERIMENTAL Waystone live harness: tampers the signature of a signed P2MR spend in a submit request, so that the
// spec can show that the patched node rejects it by consensus. `w` is @dfx.swiss/waystone (its built dist), passed in
// so that the helper carries no path of its own.

const HEX = /^(?:[0-9a-f]{2})+$/i;

/** Flips the low bit of the middle byte of `signature` (a copy). */
export function flipSignature(signature) {
  if (signature.length === 0) throw new Error('tamper: empty signature');
  const copy = Uint8Array.from(signature);
  copy[copy.length >> 1] ^= 0x01;
  return copy;
}

/**
 * The raw transaction `hex` with the signature of the first script-path witness (at least signature, script and
 * control block) flipped, or undefined when `hex` is no such transaction.
 */
export function tamperRawTx(hex, w) {
  if (!HEX.test(hex)) return undefined;
  let tx;
  try {
    tx = w.parseRawTx(w.hexToBytes(hex.toLowerCase()));
  } catch {
    return undefined;
  }
  const index = tx.inputs.findIndex((input) => input.witness.length >= 3);
  if (index < 0) return undefined;
  const inputs = tx.inputs.map((input, i) =>
    i === index ? { ...input, witness: [flipSignature(input.witness[0]), ...input.witness.slice(1)] } : input,
  );
  return w.bytesToHex(w.serializeRawTx({ ...tx, inputs }));
}

function tamperHexField(hex, w) {
  if (!HEX.test(hex)) throw new Error('tamper: the signature field is no hex');
  return w.bytesToHex(flipSignature(w.hexToBytes(hex.toLowerCase())));
}

/**
 * Returns `{ body, path }`: a deep copy of the JSON `body` of a submit request in which exactly one signature is
 * tampered, and the path of the changed field. It takes the first string that is a signed transaction with a
 * script-path witness; without one, the first `witness` array (its first element) or `signature` string. Throws when
 * the body carries none of them, so that a changed contract fails the case instead of passing it untampered.
 */
export function tamperSubmitBody(body, w) {
  const copy = structuredClone(body);
  const found = { path: undefined };
  const visit = (node, path, mode) => {
    if (found.path !== undefined || node === null || typeof node !== 'object') return node;
    for (const key of Object.keys(node)) {
      if (found.path !== undefined) break;
      const value = node[key];
      const here = [...path, key];
      if (mode === 'tx' && typeof value === 'string') {
        const tampered = tamperRawTx(value, w);
        if (tampered !== undefined) {
          node[key] = tampered;
          found.path = here.join('.');
        }
      } else if (mode === 'field' && key === 'witness' && Array.isArray(value) && typeof value[0] === 'string') {
        value[0] = tamperHexField(value[0], w);
        found.path = [...here, '0'].join('.');
      } else if (mode === 'field' && key === 'signature' && typeof value === 'string') {
        node[key] = tamperHexField(value, w);
        found.path = here.join('.');
      } else {
        visit(value, here, mode);
      }
    }
    return node;
  };
  visit(copy, [], 'tx');
  if (found.path === undefined) visit(copy, [], 'field');
  if (found.path === undefined) throw new Error('tamper: the submit body carries no signed transaction or signature');
  return { body: copy, path: found.path };
}
