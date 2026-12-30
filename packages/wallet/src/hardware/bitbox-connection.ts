import type { RequireLive } from '../signing/multisig-psbt';
import { BitBoxHid } from './bitbox-hid';
import { deviceCall, errorMessage, HardwareWalletError } from './common';

/** The part of a paired device a connection closes. */
interface Closable {
  close(): void;
}

const DEVICE = 'bitbox02' as const;

/** The library's code of an error (`{ code, message }`). */
function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null | undefined)?.code;
}

/** The lowest firmware the signer works with; an older one is refused before anything is read. */
export const BITBOX_MIN_FIRMWARE = '9.29.0';

export function firmwareOutdated(cause?: unknown): HardwareWalletError {
  const message = `The BitBox02 needs firmware ${BITBOX_MIN_FIRMWARE} or newer`;
  return new HardwareWalletError('hardware-firmware-outdated', message, DEVICE, { cause });
}

/**
 * The user refused on the device: `pairing-rejected` the comparison of the pairing code, `bitbox-user-abort` every other
 * prompt (a payment, a message, an address).
 */
function refused(error: unknown): boolean {
  const code = codeOf(error);
  return code === 'bitbox-user-abort' || code === 'pairing-rejected';
}

/**
 * Names the two library errors that are neither a refusal nor a failure of the device: `user-abort` (the browser's device
 * chooser was closed, or no BitBox02 was there to choose) and `version` (the firmware is too old for the library, which it
 * can say while it connects, before the signer can read the version).
 */
async function translated<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const code = codeOf(error);
    if (code === 'version') throw firmwareOutdated(error);
    if (code !== 'user-abort') throw error;
    throw new HardwareWalletError('hardware-not-selected', errorMessage(error), DEVICE, { cause: error });
  }
}

/**
 * One connection to a BitBox02, from the chooser to its end. The library leaves a call without an answer when the
 * device is unplugged or closed while the call waits, so the connection ends every pending call itself with
 * `hardware-device-error`, and takes no new one. No answer that comes in after the end counts.
 */
export class BitBoxConnection<P extends Closable> {
  private over = false;
  private device?: P;
  private readonly hid: BitBoxHid;
  private endCalls!: (error: HardwareWalletError) => void;
  private readonly ended: Promise<never>;

  /** `lost`: the browser reports the device as gone, at any moment since the library found it. */
  constructor(lost: () => void) {
    this.hid = new BitBoxHid(lost);
    this.ended = new Promise((_, reject) => (this.endCalls = reject));
    // Without a pending call nobody waits for the end.
    this.ended.catch(() => undefined);
  }

  /**
   * Runs one library call; ends with its result, its error, or the end of the connection, whichever is first. A call that
   * belongs to a send is made only while `requireLive` lets it, asked in the same tick: whatever ended the send while an
   * earlier call waited, the device gets no new request.
   */
  async run<T>(call: () => Promise<T>, requireLive?: RequireLive): Promise<T> {
    requireLive?.();
    this.requireOpen();
    const answer = await Promise.race([deviceCall(DEVICE, () => translated(call), refused), this.ended]);
    // The device was unplugged before the answer got here: `closed` rejects a turn later, so it is dropped here.
    this.requireOpen();
    return answer;
  }

  /** Refuses with the device error once the connection is over. */
  requireOpen(): void {
    if (this.over) throw this.closedError();
  }

  /** Opens the device with the library's `connect`, which works on the handle of this connection ({@link BitBoxHid}). */
  open<T>(connect: () => Promise<T>): Promise<T> {
    return this.hid.connect(connect);
  }

  /** Keeps the paired device; one that arrives after the end is closed at once. */
  pair(device: P): P {
    this.device = device;
    if (this.over) this.closeDevice();
    this.requireOpen();
    return device;
  }

  /**
   * The device was unplugged, or the library gave the connection up. Answers whether that ended the connection. From here
   * on no answer counts. The library reports it before it throws the reason of its own (a refused pairing), so a pending
   * call keeps one turn to end with that error.
   */
  closed(): boolean {
    if (this.over) return false;
    this.over = true;
    setTimeout(() => this.endCalls(this.closedError()), 0);
    return true;
  }

  /** Settles when an ended connection holds the device no more ({@link BitBoxHid.closed}). */
  released(): Promise<void> {
    return this.hid.closed();
  }

  /**
   * Ends the connection, when it is not over yet, and closes what it opened. Pending calls end first. A device the browser
   * is still opening is closed later, without this waiting for it.
   */
  async close(): Promise<void> {
    if (!this.over) {
      this.over = true;
      this.endCalls(this.closedError());
    }
    this.closeDevice();
    await this.hid.release();
  }

  private closeDevice(): void {
    const device = this.device;
    this.device = undefined;
    try {
      device?.close();
    } catch {
      // The library refuses to close a device that is gone; its handle is released besides.
    }
  }

  private closedError(): HardwareWalletError {
    return new HardwareWalletError('hardware-device-error', 'The connection to the BitBox02 was closed', DEVICE);
  }
}
