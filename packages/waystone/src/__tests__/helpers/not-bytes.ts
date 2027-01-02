/** Values of `length` that look like a byte array and are none, or none that can be read. */
export function notBytes(length: number): [string, Uint8Array][] {
  const forged = { value: Uint8Array };
  const shapes: [string, unknown][] = [
    ['an array of numbers', Array.from({ length }, () => 0)],
    ['another typed array', new Uint16Array(length)],
    [
      'another typed array with a forged constructor',
      Object.defineProperty(new Uint16Array(length), 'constructor', forged),
    ],
    [
      'a DataView with a forged constructor',
      Object.defineProperty(new DataView(new ArrayBuffer(length)), 'constructor', forged),
    ],
    ['a byte array without a prototype', Object.setPrototypeOf(new Uint8Array(length), null)],
    ['an object with the prototype of a byte array', Object.create(Uint8Array.prototype)],
  ];
  return shapes as [string, Uint8Array][];
}
