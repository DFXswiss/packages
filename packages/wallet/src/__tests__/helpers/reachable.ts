import { bytesToHex } from '../../util/bytes';

/**
 * Where `root` holds one of `secrets` (texts, or the same as bytes in hex), through every property, private ones and the
 * ones that are not enumerable included, and every entry of a list, a map or a set. Functions are not looked into, and
 * no getter is called: what the caller's stand-ins record or do is not the instance's.
 */
export function reachable(root: object, secrets: string[]): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, path: string) => {
    const text = value instanceof Uint8Array ? bytesToHex(value) : value;
    if (typeof text === 'string') {
      if (secrets.some((secret) => text.includes(secret))) found.push(path);
      return;
    }
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    if (value instanceof Map || value instanceof Set) {
      [...value.entries()].flat().forEach((entry, i) => visit(entry, `${path}<${i}>`));
    }
    for (const [name, property] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      visit(property.value, `${path}.${name}`);
    }
  };
  visit(root, 'send');
  return found;
}
