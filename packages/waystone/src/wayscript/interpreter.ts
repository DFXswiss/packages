import { ripemd160, sha1 } from '@noble/hashes/legacy';
import { sha256 } from '@noble/hashes/sha2';
import { equalBytes } from '../bytes';
import type { P2mrPrevout } from '../p2mr';
import type { Shrincs } from '../shrincs/shrincs';
import { compactSize } from '../p2mr';
import type { RawTx } from '../transaction';
import { wayscriptKeyType, wayscriptSignatureCost } from './key-types';
import { splitWayscriptSignature, verifyWayscriptSignature } from './signature';
import { isWayscriptHashType, NO_CODE_SEPARATOR, wayscriptSigHash } from './signature-message';

/**
 * The script execution of Wayscript (leaf version 0xc2): BIP 342 from opcode decoding on, with the signature opcodes,
 * the signature budget and the large stack elements of the draft. Consensus rules only: what BIP 342 leaves to policy
 * (minimal pushes, minimal numbers) is not checked.
 */

/** The largest element of the initial stack. */
export const WAYSCRIPT_MAX_INITIAL_ELEMENT_BYTES = 6000;
/** The largest push in a script; a longer element is a large element and comes only from the witness. */
export const WAYSCRIPT_MAX_PUSH_BYTES = 520;
/** The most elements on stack and alternate stack together. */
export const WAYSCRIPT_MAX_STACK_ELEMENTS = 1000;

/** The first rule a script execution breaks. */
export type WayscriptError =
  | 'bad-opcode'
  | 'stack-size'
  | 'element-size'
  | 'push-size'
  | 'large-element'
  | 'stack-underflow'
  | 'unbalanced-conditional'
  | 'minimal-if'
  | 'number-size'
  | 'verify-failed'
  | 'op-return'
  | 'disabled-multisig'
  | 'negative-locktime'
  | 'unsatisfied-locktime'
  | 'clean-stack'
  | 'eval-false'
  | 'empty-public-key'
  | 'signature-budget'
  | 'key-data-size'
  | 'invalid-hash-type'
  | 'signature-size'
  | 'invalid-signature';

class ScriptFailure extends Error {
  constructor(readonly code: WayscriptError) {
    super(code);
  }
}

function fail(code: WayscriptError): never {
  throw new ScriptFailure(code);
}

export interface WayscriptExecution {
  tx: RawTx;
  inputIndex: number;
  prevouts: readonly P2mrPrevout[];
  script: Uint8Array;
  /** The witness without script, control block and annex. */
  stack: readonly Uint8Array[];
  leafHash: Uint8Array;
  controlBlock: Uint8Array;
  shrincs: Shrincs;
}

const OP_PUSHDATA1 = 0x4c;
const OP_PUSHDATA4 = 0x4e;
const OP_16 = 0x60;
const OP_IF = 0x63;
const OP_NOTIF = 0x64;
const OP_ELSE = 0x67;
const OP_ENDIF = 0x68;
const OP_CODESEPARATOR = 0xab;

const EMPTY = new Uint8Array(0);
const TRUE = Uint8Array.of(1);
const bool = (value: boolean) => (value ? TRUE : EMPTY);

function isOpSuccess(opcode: number): boolean {
  return (
    [0x50, 0x62, 0x89, 0x8a, 0x8d, 0x8e].includes(opcode) ||
    (opcode >= 0x7e && opcode <= 0x81) ||
    (opcode >= 0x83 && opcode <= 0x86) ||
    (opcode >= 0x95 && opcode <= 0x99) ||
    (opcode >= 0xbb && opcode <= 0xfe)
  );
}

interface Instruction {
  opcode: number;
  /** The pushed bytes of OP_0 to OP_PUSHDATA4. */
  push?: Uint8Array;
}

/** Decodes a script; 'success' as soon as an OP_SUCCESSx is met, also when what follows it does not decode. */
function decodeScript(script: Uint8Array): Instruction[] | 'success' {
  const instructions: Instruction[] = [];
  let offset = 0;
  const take = (length: number) => {
    if (length > script.length - offset) fail('bad-opcode');
    return script.subarray(offset, (offset += length));
  };
  while (offset < script.length) {
    const opcode = script[offset++];
    if (isOpSuccess(opcode)) return 'success';
    if (opcode > OP_PUSHDATA4) {
      instructions.push({ opcode });
      continue;
    }
    // OP_PUSHDATA1, 2 and 4 name the length in 1, 2 and 4 little-endian bytes.
    const length =
      opcode < OP_PUSHDATA1 ? opcode : take(1 << (opcode - OP_PUSHDATA1)).reduceRight((n, byte) => n * 256 + byte, 0);
    instructions.push({ opcode, push: take(length) });
  }
  return instructions;
}

/** A CScriptNum of at most `maxBytes` bytes. */
function decodeNumber(bytes: Uint8Array, maxBytes = 4): number {
  if (bytes.length > maxBytes) fail('number-size');
  if (bytes.length === 0) return 0;
  const last = bytes.length - 1;
  const magnitude = bytes.reduceRight((n, byte, index) => n * 256 + (index === last ? byte & 0x7f : byte), 0);
  return bytes[last] & 0x80 ? -magnitude : magnitude;
}

function encodeNumber(value: number): Uint8Array {
  const bytes: number[] = [];
  for (let rest = Math.abs(value); rest > 0; rest = Math.floor(rest / 256)) bytes.push(rest % 256);
  if (bytes.length > 0) {
    if (bytes[bytes.length - 1] & 0x80) bytes.push(0);
    if (value < 0) bytes[bytes.length - 1] |= 0x80;
  }
  return Uint8Array.from(bytes);
}

/** False for zero of any length, negative zero included. */
function isTrue(bytes: Uint8Array): boolean {
  return bytes.some((byte, index) => byte !== 0 && !(index === bytes.length - 1 && byte === 0x80));
}

const UNARY: Readonly<Record<number, (a: number) => number>> = {
  0x8b: (a) => a + 1, // OP_1ADD
  0x8c: (a) => a - 1, // OP_1SUB
  0x8f: (a) => -a, // OP_NEGATE
  0x90: (a) => Math.abs(a), // OP_ABS
  0x91: (a) => Number(a === 0), // OP_NOT
  0x92: (a) => Number(a !== 0), // OP_0NOTEQUAL
};

const BINARY: Readonly<Record<number, (a: number, b: number) => number>> = {
  0x93: (a, b) => a + b, // OP_ADD
  0x94: (a, b) => a - b, // OP_SUB
  0x9a: (a, b) => Number(a !== 0 && b !== 0), // OP_BOOLAND
  0x9b: (a, b) => Number(a !== 0 || b !== 0), // OP_BOOLOR
  0x9c: (a, b) => Number(a === b), // OP_NUMEQUAL
  0x9e: (a, b) => Number(a !== b), // OP_NUMNOTEQUAL
  0x9f: (a, b) => Number(a < b), // OP_LESSTHAN
  0xa0: (a, b) => Number(a > b), // OP_GREATERTHAN
  0xa1: (a, b) => Number(a <= b), // OP_LESSTHANOREQUAL
  0xa2: (a, b) => Number(a >= b), // OP_GREATERTHANOREQUAL
  0xa3: (a, b) => Math.min(a, b), // OP_MIN
  0xa4: (a, b) => Math.max(a, b), // OP_MAX
};

const HASHES: Readonly<Record<number, (bytes: Uint8Array) => Uint8Array>> = {
  0xa6: (bytes) => ripemd160(bytes), // OP_RIPEMD160
  0xa7: (bytes) => sha1(bytes), // OP_SHA1
  0xa8: (bytes) => sha256(bytes), // OP_SHA256
  0xa9: (bytes) => ripemd160(sha256(bytes)), // OP_HASH160
  0xaa: (bytes) => sha256(sha256(bytes)), // OP_HASH256
};

/** The state of one execution. Stack elements are never changed in place, so moving one copies nothing. */
class Machine {
  private readonly stack: Uint8Array[];
  private readonly altStack: Uint8Array[] = [];
  private readonly conditions: boolean[] = [];
  /** How many of `conditions` are false, so that no opcode has to walk through all of them. */
  private falseConditions = 0;
  private codeSeparatorPosition = NO_CODE_SEPARATOR;
  private budget: number;

  constructor(private readonly execution: WayscriptExecution) {
    this.stack = [...execution.stack];
    // The size of the serialized witness of the input: script, control block and annex included, nothing added.
    const { witness } = execution.tx.inputs[execution.inputIndex];
    this.budget = witness.reduce(
      (size, element) => size + compactSize(element.length).length + element.length,
      compactSize(witness.length).length,
    );
  }

  run(): void {
    const instructions = decodeScript(this.execution.script);
    if (instructions === 'success') return;
    if (this.stack.length > WAYSCRIPT_MAX_STACK_ELEMENTS) fail('stack-size');
    if (this.stack.some((element) => element.length > WAYSCRIPT_MAX_INITIAL_ELEMENT_BYTES)) fail('element-size');
    instructions.forEach((instruction, position) => {
      this.step(instruction, position);
      if (this.stack.length + this.altStack.length > WAYSCRIPT_MAX_STACK_ELEMENTS) fail('stack-size');
    });
    if (this.conditions.length > 0) fail('unbalanced-conditional');
    if (this.stack.length !== 1) fail('clean-stack');
    if (!isTrue(this.stack[0])) fail('eval-false');
  }

  private step({ opcode, push }: Instruction, position: number): void {
    // Checked in a branch that is not executed as well.
    if (push && push.length > WAYSCRIPT_MAX_PUSH_BYTES) fail('push-size');
    const executing = this.falseConditions === 0;
    if (opcode >= OP_IF && opcode <= OP_ENDIF) this.conditional(opcode, executing);
    else if (!executing) return;
    else if (push) this.stack.push(push);
    else if (opcode <= OP_16) this.stack.push(encodeNumber(opcode - 0x50));
    else if (opcode === OP_CODESEPARATOR) this.codeSeparatorPosition = position;
    else this.execute(opcode);
  }

  /** OP_IF, OP_NOTIF, OP_ELSE, OP_ENDIF; OP_VERIF and OP_VERNOTIF fail in any branch. */
  private conditional(opcode: number, executing: boolean): void {
    if (opcode === OP_IF || opcode === OP_NOTIF) {
      let value = false;
      if (executing) {
        if (this.stack.length < 1) fail('unbalanced-conditional');
        this.reads(1);
        const condition = this.pop();
        if (condition.length > 0 && !equalBytes(condition, TRUE)) fail('minimal-if');
        value = (condition.length === 1) === (opcode === OP_IF);
      }
      this.enter(value);
    } else if (opcode === OP_ELSE || opcode === OP_ENDIF) {
      const condition = this.conditions.pop();
      if (condition === undefined) fail('unbalanced-conditional');
      this.falseConditions -= Number(!condition);
      if (opcode === OP_ELSE) this.enter(!condition);
    } else {
      fail('bad-opcode');
    }
  }

  private enter(condition: boolean): void {
    this.conditions.push(condition);
    this.falseConditions += Number(!condition);
  }

  private need(elements: number): void {
    if (this.stack.length < elements) fail('stack-underflow');
  }

  /** The element at a position from the top (1 = top). */
  private at(position: number): Uint8Array {
    return this.stack[this.stack.length - position];
  }

  private pop(): Uint8Array {
    return this.stack.pop() as Uint8Array;
  }

  /** Fails when one of the elements at these positions, which the opcode reads or copies, is a large element. */
  private reads(...positions: number[]): void {
    this.need(Math.max(...positions));
    if (positions.some((position) => this.at(position).length > WAYSCRIPT_MAX_PUSH_BYTES)) fail('large-element');
  }

  /** Moves the element at a position to the top. */
  private roll(position: number): void {
    this.stack.push(...this.stack.splice(-position, 1));
  }

  private execute(opcode: number): void {
    if (UNARY[opcode]) {
      this.reads(1);
      this.stack.push(encodeNumber(UNARY[opcode](decodeNumber(this.pop()))));
      return;
    }
    if (BINARY[opcode]) {
      this.reads(1, 2);
      this.stack.push(encodeNumber(this.binary(opcode)));
      return;
    }
    if (HASHES[opcode]) {
      this.reads(1);
      this.stack.push(HASHES[opcode](this.pop()));
      return;
    }
    switch (opcode) {
      case 0x61: // OP_NOP
      case 0xb0: // OP_NOP1
      case 0xb3: // OP_NOP4 to OP_NOP10
      case 0xb4:
      case 0xb5:
      case 0xb6:
      case 0xb7:
      case 0xb8:
      case 0xb9:
        return;
      case 0x69: // OP_VERIFY
        this.reads(1);
        this.verify(isTrue(this.pop()));
        return;
      case 0x6a: // OP_RETURN
        return fail('op-return');
      case 0x6b: // OP_TOALTSTACK
        this.need(1);
        this.altStack.push(this.pop());
        return;
      case 0x6c: // OP_FROMALTSTACK
        if (this.altStack.length < 1) fail('stack-underflow');
        this.stack.push(this.altStack.pop() as Uint8Array);
        return;
      case 0x6d: // OP_2DROP
        this.need(2);
        this.stack.length -= 2;
        return;
      case 0x6e: // OP_2DUP
        this.reads(1, 2);
        this.stack.push(...this.stack.slice(-2));
        return;
      case 0x6f: // OP_3DUP
        this.reads(1, 2, 3);
        this.stack.push(...this.stack.slice(-3));
        return;
      case 0x70: // OP_2OVER
        this.reads(3, 4);
        this.stack.push(...this.stack.slice(-4, -2));
        return;
      case 0x71: // OP_2ROT
        this.need(6);
        this.roll(6);
        this.roll(6);
        return;
      case 0x72: // OP_2SWAP
        this.need(4);
        this.roll(4);
        this.roll(4);
        return;
      case 0x73: // OP_IFDUP
        this.reads(1);
        if (isTrue(this.at(1))) this.stack.push(this.at(1));
        return;
      case 0x74: // OP_DEPTH
        this.stack.push(encodeNumber(this.stack.length));
        return;
      case 0x75: // OP_DROP
        this.need(1);
        this.pop();
        return;
      case 0x76: // OP_DUP
        this.reads(1);
        this.stack.push(this.at(1));
        return;
      case 0x77: // OP_NIP
        this.need(2);
        this.stack.splice(-2, 1);
        return;
      case 0x78: // OP_OVER
        this.reads(2);
        this.stack.push(this.at(2));
        return;
      case 0x79: // OP_PICK
      case 0x7a: // OP_ROLL
        this.pickOrRoll(opcode === 0x79);
        return;
      case 0x7b: // OP_ROT
        this.need(3);
        this.roll(3);
        return;
      case 0x7c: // OP_SWAP
        this.need(2);
        this.roll(2);
        return;
      case 0x7d: // OP_TUCK
        this.need(2);
        this.reads(1);
        this.stack.splice(-2, 0, this.at(1));
        return;
      case 0x82: // OP_SIZE
        this.need(1);
        this.stack.push(encodeNumber(this.at(1).length));
        return;
      case 0x87: // OP_EQUAL
      case 0x88: // OP_EQUALVERIFY
        this.reads(1, 2);
        this.result(opcode === 0x88, equalBytes(this.pop(), this.pop()));
        return;
      case 0x9d: // OP_NUMEQUALVERIFY
        this.reads(1, 2);
        this.verify(this.binary(0x9c) !== 0);
        return;
      case 0xa5: // OP_WITHIN
        this.within();
        return;
      case 0xac: // OP_CHECKSIG
      case 0xad: // OP_CHECKSIGVERIFY
        this.need(2);
        this.result(opcode === 0xad, this.checkSignature(this.pop(), this.pop()));
        return;
      case 0xae: // OP_CHECKMULTISIG
      case 0xaf: // OP_CHECKMULTISIGVERIFY
        return fail('disabled-multisig');
      case 0xb1: // OP_CHECKLOCKTIMEVERIFY
        this.checkLockTime();
        return;
      case 0xb2: // OP_CHECKSEQUENCEVERIFY
        this.checkSequence();
        return;
      case 0xba: // OP_CHECKSIGADD
        this.checkSignatureAdd();
        return;
      default:
        // Only OP_INVALIDOPCODE (0xff) is left: every other undefined opcode is an OP_SUCCESSx.
        return fail('bad-opcode');
    }
  }

  private verify(value: boolean): void {
    if (!value) fail('verify-failed');
  }

  /** The result of an opcode that has a VERIFY form. */
  private result(verify: boolean, value: boolean): void {
    if (verify) this.verify(value);
    else this.stack.push(bool(value));
  }

  private binary(opcode: number): number {
    const b = this.pop();
    const a = this.pop();
    return BINARY[opcode](decodeNumber(a), decodeNumber(b));
  }

  private pickOrRoll(pick: boolean): void {
    this.need(2);
    this.reads(1);
    const n = decodeNumber(this.pop());
    if (n < 0 || n >= this.stack.length) fail('stack-underflow');
    if (pick) {
      this.reads(n + 1);
      this.stack.push(this.at(n + 1));
    } else {
      this.roll(n + 1);
    }
  }

  private within(): void {
    this.reads(1, 2, 3);
    const [value, minimum, maximum] = this.stack.splice(-3).map((bytes) => decodeNumber(bytes));
    this.stack.push(bool(minimum <= value && value < maximum));
  }

  private checkLockTime(): void {
    this.reads(1);
    const required = decodeNumber(this.at(1), 5);
    if (required < 0) fail('negative-locktime');
    const { tx, inputIndex } = this.execution;
    const isTime = (value: number) => value >= 500_000_000;
    const satisfied = isTime(required) === isTime(tx.lockTime) && required <= tx.lockTime;
    if (!satisfied || tx.inputs[inputIndex].sequence === 0xffffffff) fail('unsatisfied-locktime');
  }

  private checkSequence(): void {
    this.reads(1);
    const required = decodeNumber(this.at(1), 5);
    if (required < 0) fail('negative-locktime');
    const bit = (value: number, index: number) => Math.floor(value / 2 ** index) % 2 === 1;
    if (bit(required, 31)) return;
    const { tx, inputIndex } = this.execution;
    const { sequence } = tx.inputs[inputIndex];
    const satisfied =
      tx.version >>> 0 >= 2 &&
      !bit(sequence, 31) &&
      bit(sequence, 22) === bit(required, 22) &&
      required % 0x10000 <= sequence % 0x10000;
    if (!satisfied) fail('unsatisfied-locktime');
  }

  private checkSignatureAdd(): void {
    this.need(3);
    const publicKey = this.pop();
    const count = decodeNumber(this.pop());
    const signature = this.pop();
    this.stack.push(encodeNumber(count + Number(this.checkSignature(publicKey, signature))));
  }

  /** Steps 1 to 5 of the draft's "Signature opcodes": false only for an empty signature, every other defect fails. */
  private checkSignature(publicKey: Uint8Array, signature: Uint8Array): boolean {
    if (publicKey.length === 0) fail('empty-public-key');
    if (signature.length === 0) return false;
    this.budget -= wayscriptSignatureCost(publicKey[0], signature.length);
    if (this.budget < 0) fail('signature-budget');

    const keyType = wayscriptKeyType(publicKey[0]);
    if (!keyType) return true;
    if (publicKey.length !== keyType.publicKeyBytes) fail('key-data-size');
    const { tx, inputIndex, prevouts, leafHash, controlBlock, shrincs } = this.execution;
    const hashType = signature[signature.length - 1];
    if (!isWayscriptHashType(hashType, tx, inputIndex)) fail('invalid-hash-type');
    // The order of step 3: the message first, then the sizes of the component signatures.
    const m = wayscriptSigHash({
      tx,
      inputIndex,
      prevouts,
      hashType,
      leafHash,
      controlBlock,
      publicKey,
      codeSeparatorPosition: this.codeSeparatorPosition,
    });
    const signatures = splitWayscriptSignature(keyType, signature.subarray(0, -1));
    if (!signatures) fail('signature-size');
    if (!verifyWayscriptSignature(keyType, publicKey, signatures, m, shrincs)) fail('invalid-signature');
    return true;
  }
}

/** Executes a Wayscript leaf; undefined on success, else the first rule broken. It throws for no script. */
export function executeWayscript(execution: WayscriptExecution): WayscriptError | undefined {
  try {
    new Machine(execution).run();
    return undefined;
  } catch (error) {
    /* istanbul ignore next -- unreachable: nothing in an execution throws another error; one would be a defect */
    if (!(error instanceof ScriptFailure)) throw error;
    return error.code;
  }
}
