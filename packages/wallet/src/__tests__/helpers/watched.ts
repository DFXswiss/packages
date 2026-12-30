/** An object of a class with `values` as its getters, each of which tells `read` when it is read. */
export function watched<T extends object>(values: T, name: string, read: (what: string) => void): T {
  const type = {};
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(type, key, {
      get: () => {
        read(`${name}.${key}`);
        return value;
      },
    });
  }
  return Object.create(type);
}
