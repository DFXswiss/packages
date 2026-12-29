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

/** The BitBox02 handles the page may use, in the browser's order; none without WebHID or when it cannot name them. */
async function bitBoxHandles(): Promise<HidDeviceLike[]> {
  const hid = (globalThis as { navigator?: { hid?: { getDevices(): Promise<HidDeviceLike[]> } } }).navigator?.hid;
  try {
    const devices = (await hid?.getDevices()) ?? [];
    return devices.filter(({ vendorId, productId }) => vendorId === VENDOR_ID && productId === PRODUCT_ID);
  } catch {
    return [];
  }
}

/**
 * The handle the user just chose, for a page that could use none before. With several open ones it cannot be told
 * apart, so none is taken.
 */
async function chosenHandle(): Promise<HidDeviceLike | undefined> {
  const open = (await bitBoxHandles()).filter((device) => device.opened);
  return open.length === 1 ? open[0] : undefined;
}

/**
 * One connection to a BitBox02, from the chooser to its end. The library leaves a call without an answer when the
 * device is unplugged or closed while the call waits, so the connection ends every pending call itself with
 * `hardware-device-error`, and takes no new one. No answer that comes in after the end counts.
 */
export class BitBoxConnection<P extends Closable> {
  private over = false;
  private device?: P;
  /** Finds the page's handle this connection opened, until it is released. */
  private own?: () => Promise<HidDeviceLike | undefined>;
  private endCalls!: (error: HardwareWalletError) => void;
  private readonly ended: Promise<never>;

  constructor() {
    this.ended = new Promise((_, reject) => (this.endCalls = reject));
    // Without a pending call nobody waits for the end.
    this.ended.catch(() => undefined);
  }

  /** Runs one library call; ends with its result, its error, or the end of the connection, whichever is first. */
  async run<T>(call: () => Promise<T>): Promise<T> {
    this.requireOpen();
    const answer = await Promise.race([deviceCall(DEVICE, () => chooserAware(call), refused), this.ended]);
    // The device was unplugged before the answer got here: `closed` rejects a turn later, so it is dropped here.
    this.requireOpen();
    return answer;
  }

  /** Refuses with the device error once the connection is over. */
  requireOpen(): void {
    if (this.over) throw this.closedError();
  }

  /**
   * Opens the device with the library's `connect` and keeps the handle that opened. The library closes a device only
   * through a paired session, so one given up before its pairing ended would stay open, and the next connection could
   * not open it. Another signer or the page itself can hold a BitBox02 of its own: only this handle is ever released.
   */
  async open<T>(connect: () => Promise<T>): Promise<T> {
    // The library takes the first device the page may use already and asks the user only when there is none.
    const [first] = await bitBoxHandles();
    this.requireOpen();
    // Until the library answers: a device that is open before this attempt belongs to somebody else.
    const taken = first?.opened === true;
    this.own = async () => (taken ? undefined : (first ?? chosenHandle()));
    let opened: T;
    try {
      opened = await connect();
    } catch (error) {
      // The library opened nothing, or closed what it opened.
      this.own = undefined;
      throw error;
    }
    const handle = first ?? (await chosenHandle());
    this.own = async () => handle;
    // Given up while the library was still opening it.
    if (this.over) await this.release();
    return opened;
  }

  /** Keeps the paired device; one that arrives after the end is closed at once. */
  pair(device: P): P {
    this.device = device;
    if (this.over) this.closeDevice();
    this.requireOpen();
    return device;
  }

  /**
   * The library's close callback fired: the device was unplugged, or the library gave the connection up. Answers whether
   * that ended the connection. From here on no answer counts. The library fires it before it throws the reason of its
   * own (a refused pairing), so a pending call keeps one turn to end with that error.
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
    await this.release();
  }

  private async release(): Promise<void> {
    const own = this.own;
    this.own = undefined;
    try {
      await (await own?.())?.close();
    } catch {
      // Best effort: the device may be gone or closing already.
    }
  }

  private closeDevice(): void {
    try {
      this.device?.close();
    } catch {
      // The library refuses to close a device that is gone; its handle is released besides.
    }
  }

  private closedError(): HardwareWalletError {
    return new HardwareWalletError('hardware-device-error', 'The connection to the BitBox02 was closed', DEVICE);
  }
}
