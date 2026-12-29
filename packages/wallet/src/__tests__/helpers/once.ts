/**
 * Test helper (no test file): `value` with every field of its objects and lists as a getter that throws when it is read
 * a second time, as an adapter could answer whose next answer is another one.
 */
export function once<T>(value: T, path = 'answer'): T {
  if (typeof value !== 'object' || value === null) return value;
  const copy = Array.isArray(value) ? [] : {};
  for (const [name, inner] of Object.entries(value)) {
    let read = false;
    Object.defineProperty(copy, name, {
      enumerable: true,
      get: () => {
        if (read) throw new Error(`${path}.${name} was read twice`);
        read = true;
        return once(inner, `${path}.${name}`);
      },
    });
  }
  return copy as T;
}
