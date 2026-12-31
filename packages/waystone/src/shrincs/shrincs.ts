import { sha256 } from '@noble/hashes/sha2';
import { base64 } from '@scure/base';
import { bytesToHex, equalBytes, wipe as wipeArrays } from '../bytes';
import { WaystoneError } from '../errors';
import { SHRINCS_C_SOURCE, WAYSTONE_SPECS } from '../sources';
import { SHRINCS_WASM_BASE64, SHRINCS_WASM_SHA256 } from './shrincs-wasm';

/**
 * SHRINCS (BIP 363, a draft, version 0.2.0) through one pinned implementation: shrincs-c, compiled to WebAssembly by
 * `shrincs/build-wasm.sh` and embedded in this package (`shrincs-wasm.ts`), so nothing is loaded from the network. The
 * node patch (`harness/regtest-node`) compiles the same vendored sources natively, so browser signing and
 * node verification run the same code. `__tests__/shrincs.test.ts` checks the module against the authors' published
 * vectors, which the pinned reference (`WAYSTONE_SPECS.shrincs`, `bip-0363/impl/shrincs.py`) regenerates byte for byte.
 *
 * What it offers: key generation with the FXMSS structure {0x00, 0x01}, stateless signing (no state, no counter), and
 * verification of stateless and stateful signatures. The module keeps no secret between calls: each call wipes the module's input buffer and
 * its whole stack before it returns, also when it fails.
 */

const BIP = WAYSTONE_SPECS.shrincs;

/** Both links point to the commits `sources.ts` pins. */
export const SHRINCS_SPEC = Object.freeze({
  bip: 'BIP 363 (draft) 0.2.0',
  reference: `https://github.com/${BIP.repository}/blob/${BIP.commit}/bip-0363/impl/shrincs.py`,
  implementation: `https://github.com/${SHRINCS_C_SOURCE.repository}/tree/${SHRINCS_C_SOURCE.commit}`,
  license: 'MIT (shrincs-c), CC0-1.0 OR MIT (BIP 363 reference)',
  wasmSha256: SHRINCS_WASM_SHA256,
});

export const SHRINCS_SEED_BYTES = 48;
export const SHRINCS_SECRET_KEY_BYTES = 82;
export const SHRINCS_PUBLIC_KEY_BYTES = 48;
export const SHRINCS_STATELESS_SIGNATURE_BYTES = 5777;
export const SHRINCS_MAX_CONTEXT_BYTES = 255;
/** The FXMSS structure of every key this package makes (unbalanced, depth 1); it never signs with the stateful part. */
export const SHRINCS_STRUCTURE: readonly number[] = Object.freeze([0x00, 0x01]);

export interface ShrincsKeyPair {
  /** 82 bytes; the caller wipes it. */
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

/** The loaded module. Every method is synchronous, so a caller can wipe its keys right after. */
export interface Shrincs {
  /**
   * The key pair of a 48-byte seed. `structure` defaults to {@link SHRINCS_STRUCTURE}, the one this package uses; another
   * one (2 bytes, a balanced depth of at most 8) exists only to reproduce the authors' key generation vectors.
   */
  keygen(seed: Uint8Array, structure?: Uint8Array): ShrincsKeyPair;
  /**
   * A 5777-byte stateless signature; `optRand` (16 bytes) or deterministic without it. BIP 363 lets only a secret key
   * sign that equals the output of key generation for the seed and the structure it holds (signing uses the roots in it
   * without recomputing them), so every call generates the key again and compares all 82 bytes: `shrincs-invalid-key`
   * for any difference, and for a structure `keygen` refuses. Another `sk_prf` alone is no difference: no root depends on
   * it, so such a key is the genuine key of another seed, with the same public key.
   */
  signStateless(message: Uint8Array, context: Uint8Array, secretKey: Uint8Array, optRand?: Uint8Array): Uint8Array;
  /** Never throws: false for any malformed input. */
  verify(message: Uint8Array, signature: Uint8Array, context: Uint8Array, publicKey: Uint8Array): boolean;
}

interface ShrincsExports {
  memory: { buffer: ArrayBuffer };
  ws_io(): number;
  ws_io_bytes(): number;
  ws_stack_bytes(): number;
  ws_keygen(seckey: number, pubkey: number, seed: number, structure: number): number;
  ws_sign_stateless(
    sig: number,
    msg: number,
    msgLen: number,
    ctx: number,
    ctxLen: number,
    sk: number,
    rand: number,
  ): number;
  ws_verify(msg: number, msgLen: number, sig: number, sigLen: number, ctx: number, ctxLen: number, pk: number): number;
}

/** The part of the WebAssembly API the loader uses (the package's `lib` has no DOM types). */
export interface ShrincsWasmRuntime {
  instantiate(bytes: Uint8Array, imports: object): Promise<{ instance: { exports: unknown } }>;
}

function runtime(): ShrincsWasmRuntime {
  const wasm = (globalThis as { WebAssembly?: ShrincsWasmRuntime }).WebAssembly;
  if (!wasm) throw new WaystoneError('shrincs-unavailable');
  return wasm;
}

function checkBytes(value: Uint8Array, length: number): void {
  if (!(value instanceof Uint8Array) || value.length !== length) throw new WaystoneError('shrincs-invalid-input');
}

/** Wraps an instantiated module; every input goes through its I/O buffer, which is wiped with the stack afterwards. */
export function shrincsFromExports(api: ShrincsExports): Shrincs {
  const io = api.ws_io();
  const ioBytes = api.ws_io_bytes();
  const stackBytes = api.ws_stack_bytes();
  const memory = () => new Uint8Array(api.memory.buffer);
  const wipe = () => {
    const bytes = memory();
    bytes.fill(0, 0, stackBytes);
    bytes.fill(0, io, io + ioBytes);
  };
  /** Copies `parts` into the I/O buffer one after the other; answers their offsets. */
  const place = (parts: Uint8Array[]): number[] => {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    if (total > ioBytes) throw new WaystoneError('shrincs-invalid-input');
    const bytes = memory();
    let offset = io;
    return parts.map((part) => {
      bytes.set(part, offset);
      offset += part.length;
      return offset - part.length;
    });
  };
  const run = <T>(work: () => T): T => {
    try {
      return work();
    } finally {
      wipe();
    }
  };

  const keygen = (seed: Uint8Array, structure?: Uint8Array): ShrincsKeyPair => {
    checkBytes(seed, SHRINCS_SEED_BYTES);
    // A balanced tree of depth d costs 2^d leaves; nothing but the vectors (depth 8 at most) needs another structure.
    if (structure !== undefined) {
      checkBytes(structure, 2);
      if (structure[0] === 0x01 && structure[1] > 8) throw new WaystoneError('shrincs-invalid-input');
    }
    return run(() => {
      const [seedAt, secretAt, publicAt, structureAt] = place([
        seed,
        new Uint8Array(SHRINCS_SECRET_KEY_BYTES),
        new Uint8Array(SHRINCS_PUBLIC_KEY_BYTES),
        structure ?? new Uint8Array(0),
      ]);
      if (api.ws_keygen(secretAt, publicAt, seedAt, structure ? structureAt : 0) !== 0) {
        throw new WaystoneError('shrincs-keygen-failed');
      }
      const bytes = memory();
      return {
        secretKey: bytes.slice(secretAt, secretAt + SHRINCS_SECRET_KEY_BYTES),
        publicKey: bytes.slice(publicAt, publicAt + SHRINCS_PUBLIC_KEY_BYTES),
      };
    });
  };

  /** Refuses a secret key (seed 48, sl_root 16, sf_structure 2, sf_root 16) that key generation does not make. */
  const checkSecretKey = (key: Uint8Array): void => {
    let made: ShrincsKeyPair;
    try {
      made = keygen(key.subarray(0, SHRINCS_SEED_BYTES), key.subarray(64, 66));
    } catch (cause) {
      throw new WaystoneError('shrincs-invalid-key', undefined, { cause });
    }
    const same = equalBytes(made.secretKey, key);
    wipeArrays(made.secretKey);
    if (!same) throw new WaystoneError('shrincs-invalid-key');
  };

  return {
    keygen,

    signStateless(message, context, secretKey, optRand) {
      checkBytes(secretKey, SHRINCS_SECRET_KEY_BYTES);
      if (optRand !== undefined) checkBytes(optRand, 16);
      if (!(message instanceof Uint8Array) || !(context instanceof Uint8Array)) {
        throw new WaystoneError('shrincs-invalid-input');
      }
      if (context.length > SHRINCS_MAX_CONTEXT_BYTES) throw new WaystoneError('shrincs-invalid-input');
      // The checked key is the one that signs: a copy, whatever becomes of the caller's bytes.
      const key = new Uint8Array(secretKey);
      try {
        checkSecretKey(key);
        return run(() => {
          const [sigAt, messageAt, contextAt, secretAt, randAt] = place([
            new Uint8Array(SHRINCS_STATELESS_SIGNATURE_BYTES),
            message,
            context,
            key,
            optRand ?? new Uint8Array(0),
          ]);
          const length = api.ws_sign_stateless(
            sigAt,
            messageAt,
            message.length,
            contextAt,
            context.length,
            secretAt,
            optRand ? randAt : 0,
          );
          if (length !== SHRINCS_STATELESS_SIGNATURE_BYTES) throw new WaystoneError('shrincs-sign-failed');
          return memory().slice(sigAt, sigAt + length);
        });
      } finally {
        wipeArrays(key);
      }
    },

    verify(message, signature, context, publicKey) {
      try {
        checkBytes(publicKey, SHRINCS_PUBLIC_KEY_BYTES);
        if (!(message instanceof Uint8Array) || !(signature instanceof Uint8Array)) return false;
        if (!(context instanceof Uint8Array) || context.length > SHRINCS_MAX_CONTEXT_BYTES) return false;
        return run(() => {
          const [messageAt, sigAt, contextAt, publicAt] = place([message, signature, context, publicKey]);
          return (
            api.ws_verify(messageAt, message.length, sigAt, signature.length, contextAt, context.length, publicAt) === 1
          );
        });
      } catch {
        return false;
      }
    },
  };
}

/**
 * Instantiates the embedded module after checking its SHA-256. `wasm` is for tests; by default the platform's
 * WebAssembly (a browser's needs `'wasm-unsafe-eval'` where a Content Security Policy sets `script-src`).
 */
export async function instantiateShrincs(wasm: ShrincsWasmRuntime = runtime()): Promise<Shrincs> {
  const bytes = base64.decode(SHRINCS_WASM_BASE64);
  if (bytesToHex(sha256(bytes)) !== SHRINCS_WASM_SHA256) throw new WaystoneError('shrincs-unavailable');
  let api: ShrincsExports;
  try {
    api = (await wasm.instantiate(bytes, {})).instance.exports as ShrincsExports;
  } catch (cause) {
    throw new WaystoneError('shrincs-unavailable', undefined, { cause });
  }
  return shrincsFromExports(api);
}

let loaded: Promise<Shrincs> | undefined;

/** The module, instantiated once per page (a failed load is tried again on the next call). */
export function loadShrincs(): Promise<Shrincs> {
  if (!loaded) {
    loaded = instantiateShrincs().catch((error: unknown) => {
      loaded = undefined;
      throw error;
    });
  }
  return loaded;
}
