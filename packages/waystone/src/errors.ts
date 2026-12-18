/** Every error the package throws; `code` is a stable identifier, `message` never contains a secret. */
export class WaystoneError extends Error {
  readonly code: string;

  constructor(code: string, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = 'WaystoneError';
    this.code = code;
  }
}

export function isWaystoneError(error: unknown, code?: string): error is WaystoneError {
  return error instanceof WaystoneError && (code === undefined || error.code === code);
}
