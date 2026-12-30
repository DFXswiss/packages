/** Changes every field of what the caller's code was given, down to the last one it may change. */
export function spoil(given: unknown, prepareId: string): void {
  if (typeof given !== 'object' || given === null || given instanceof Uint8Array) return;
  for (const [name, value] of Object.entries(given)) {
    spoil(value, prepareId);
    try {
      (given as Record<string, unknown>)[name] = name === 'prepareId' ? prepareId : typeof value === 'number' ? 1 : 'x';
    } catch {
      // Frozen.
    }
  }
  try {
    if (Array.isArray(given)) given.length = 0;
    else (given as Record<string, unknown>).prepareId = prepareId;
  } catch {
    // Frozen.
  }
}
