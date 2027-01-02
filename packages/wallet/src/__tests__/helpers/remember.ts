import { bytesToHex, isBytes } from '../../util/bytes';

type Pure = (...args: unknown[]) => unknown;

/** `args` as a text that is the same only for the same input; `undefined` when the answer may not be remembered. */
function inputOf(args: unknown[]): string | undefined {
  const parts: string[] = [];
  for (const arg of args) {
    if (isBytes(arg)) parts.push(`bytes ${bytesToHex(arg)}`);
    else if (arg === undefined || ['string', 'bigint', 'boolean'].includes(typeof arg)) {
      parts.push(`${typeof arg} ${String(arg)}`);
    } else if (Object.getPrototypeOf(arg) === Object.prototype) {
      const options = arg as Record<string, unknown>;
      // `extraEntropy: true` asks for a random nonce.
      if (options.extraEntropy === true) return undefined;
      const inner = inputOf(Object.keys(options).flatMap((name) => [name, options[name]]));
      if (inner === undefined) return undefined;
      parts.push(`options ${inner}`);
    } else return undefined;
  }
  return JSON.stringify(parts);
}

/**
 * Test helper (no test file): makes the method `name` of `owner` remember its answers in this test file (Jest loads the
 * modules anew for each). The first call with an input computes for real; the same input again gets the same answer
 * without the arithmetic. Only for a function that depends on nothing but its input. What throws is remembered only with
 * `failures`: the same input then throws the same error again.
 */
export function remember(owner: object, name: string, { failures = false } = {}): void {
  const functions = owner as Record<string, Pure>;
  const compute = functions[name].bind(owner);
  const answers = new Map<string, unknown>();
  const errors = new Map<string, unknown>();
  functions[name] = (...args) => {
    // Before the call: the caller wipes its private key afterwards.
    const input = inputOf(args);
    if (input === undefined) return compute(...args);
    if (errors.has(input)) throw errors.get(input);
    if (!answers.has(input)) {
      try {
        answers.set(input, compute(...args));
      } catch (error) {
        if (failures) errors.set(input, error);
        throw error;
      }
    }
    const answer = answers.get(input);
    // Points and signatures are frozen; bytes are handed out as a copy.
    return isBytes(answer) ? answer.slice() : answer;
  };
}
