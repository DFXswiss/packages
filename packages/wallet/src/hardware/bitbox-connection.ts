import { deviceCall, errorMessage, HardwareWalletError } from './common';

/** The part of a paired device a connection closes. */
interface Closable {
  close(): void;
}

interface HidDeviceLike {
  vendorId: number;
  productId: number;
  opened: boolean;
  close(): Promise<void>;
}

const DEVICE = 'bitbox02' as const;
/** USB ids of a BitBox02 in its firmware. */
const VENDOR_ID = 0x03eb;
const PRODUCT_ID = 0x2403;

/** The library's code of an error (`{ code, message }`). */
function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null | undefined)?.code;
}

/** `bitbox-user-abort`: the user refused the prompt on the device. */
function refused(error: unknown): boolean {
  return codeOf(error) === 'bitbox-user-abort';
}

/** `user-abort`: the browser's device chooser was closed, or no BitBox02 was there to choose. */
async function chooserAware<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (codeOf(error) !== 'user-abort') throw error;
    throw new HardwareWalletError('hardware-not-selected', errorMessage(error), DEVICE, { cause: error });
  }
}

/**
 * Closes the page's open WebHID handles of a BitBox02. The library closes a device only through a paired session: one
 * given up before its pairing ended would stay open, and the next connection could not open it.
 */
async function releaseHid(): Promise<void> {
  const hid = (globalThis as { navigator?: { hid?: { getDevices(): Promise<HidDeviceLike[]> } } }).navigator?.hid;
  if (!hid) return;
  try {
    for (const device of await hid.getDevices()) {
      if (device.vendorId === VENDOR_ID && device.productId === PRODUCT_ID && device.opened) await device.close();
    }
  } catch {
    // Best effort: the device may be gone or closing already.
  }
}

/**
 * One connection to a BitBox02, from the chooser to its end. The library leaves a call without an answer when the
 * device is unplugged or closed while the call waits, so the connection ends every pending call itself with
 * `hardware-device-error`, and takes no new one.
 */
export class BitBoxConnection<P extends Closable> {
  private over = false;
  private device?: P;
  private endCalls!: (error: HardwareWalletError) => void;
  private readonly ended: Promise<never>;

  constructor() {
    this.ended = new Promise((_, reject) => (this.endCalls = reject));
    // Without a pending call nobody waits for the end.
    this.ended.catch(() => undefined);
  }

  get isOver(): boolean {
    return this.over;
  }

  /** Runs one library call; ends with its result, its error, or the end of the connection, whichever is first. */
  async run<T>(call: () => Promise<T>): Promise<T> {
    if (this.over) throw this.closedError();
    return Promise.race([deviceCall(DEVICE, () => chooserAware(call), refused), this.ended]);
  }

  /** Keeps the paired device; one that arrives after the end is closed at once. */
  pair(device: P): P {
    this.device = device;
    if (this.over) {
      this.closeDevice();
      throw this.closedError();
    }
    return device;
  }

  /**
   * The library's close callback fired: the device was unplugged, or the library gave the connection up. Answers whether
   * that ended the connection. The library fires it before it throws the reason of its own (a refused pairing), so a
   * pending call keeps one turn to end with that.
   */
  closed(): boolean {
    if (this.over) return false;
    this.over = true;
    setTimeout(() => this.endCalls(this.closedError()), 0);
    return true;
  }

  /** Ends the connection from this side: pending calls end first, then the device is closed. */
  async close(): Promise<void> {
    this.over = true;
    this.endCalls(this.closedError());
    this.closeDevice();
    await releaseHid();
  }

  private closeDevice(): void {
    try {
      this.device?.close();
    } catch {
      // The library refuses to close a device that is gone; its handle is released above.
    }
  }

  private closedError(): HardwareWalletError {
    return new HardwareWalletError('hardware-device-error', 'The connection to the BitBox02 was closed', DEVICE);
  }
}
