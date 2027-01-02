/** The part of WebHID's `HIDDevice` the library and this module use. */
interface HidDeviceLike {
  readonly vendorId: number;
  readonly productId: number;
  readonly productName: string;
  readonly opened: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: unknown): Promise<void>;
  addEventListener(type: string, listener: (event: never) => void): void;
  removeEventListener(type: string, listener: (event: never) => void): void;
}

/** The part of `navigator.hid` the library uses. */
interface HidLike {
  getDevices(): Promise<HidDeviceLike[]>;
  requestDevice(options: unknown): Promise<HidDeviceLike[]>;
  addEventListener(type: string, listener: (event: { device: unknown }) => void): void;
  removeEventListener(type: string, listener: (event: { device: unknown }) => void): void;
}

/** What the library sees instead of the browser's own objects. */
type HidDeviceView = Omit<HidDeviceLike, 'vendorId' | 'productId'>;
type HidView = Omit<HidLike, 'getDevices' | 'requestDevice'> & {
  getDevices(): Promise<HidDeviceView[]>;
  requestDevice(options: unknown): Promise<HidDeviceView[]>;
};

/** USB ids of a BitBox02 in its firmware. */
const VENDOR_ID = 0x03eb;
const PRODUCT_ID = 0x2403;

/**
 * The browser's BitBox02 handle of one connection. The page has one handle per device, whoever uses it, and the library
 * neither tells which one it took nor lets go of it before a pairing ended. So the library gets a view of WebHID made for
 * this connection alone: what it opens through the view is what this connection owns, and nothing else is ever closed.
 * After {@link release} the view is dead: a call the library still has running sees a closed device, hears no report and
 * closes nothing, so it cannot touch the connection that uses the handle next.
 *
 * No import: the test with the installed library runs this file on its own.
 */
export class BitBoxHid {
  private ended = false;
  /** Undoes the listeners on the browser's objects. */
  private readonly listening: (() => void)[] = [];
  /** Closes the handle this connection opened. */
  private giveBack?: () => Promise<void>;
  private released?: Promise<void>;
  /** The browser has not answered yet whether it opened the handle. */
  private opening = false;
  private unplugged = false;

  /** `lost`: the device was unplugged or takes no more reports. */
  constructor(private readonly lost: () => void) {}

  /**
   * Runs the library's connect with this connection's view as `navigator.hid`. The library reads `navigator.hid` in the
   * call itself and keeps the object, so the view is in place only for that moment and no other code of the page sees
   * it. Without WebHID the call runs as it is.
   */
  connect<T>(call: () => Promise<T>): Promise<T> {
    const { navigator } = globalThis as { navigator?: { hid?: HidLike } };
    const hid = navigator?.hid;
    if (!hid) return call();
    const own = Object.getOwnPropertyDescriptor(navigator, 'hid');
    Object.defineProperty(navigator, 'hid', { configurable: true, value: this.view(hid) });
    try {
      return call();
    } finally {
      if (own) Object.defineProperty(navigator, 'hid', own);
      else Reflect.deleteProperty(navigator as object, 'hid');
    }
  }

  /**
   * Ends the view at once and closes the handle, when this connection opened it. Never fails. While the browser still
   * opens the handle this waits for nothing: the handle is closed as soon as it is open ({@link closed}).
   */
  release(): Promise<void> {
    this.released ??= this.end();
    return this.opening ? Promise.resolve() : this.released;
  }

  /**
   * Settles when nothing of this connection holds the handle any more, so that the next one can open it. The handle of an
   * unplugged device is no reason to wait: plugged in again, the device has another one.
   */
  async closed(): Promise<void> {
    if (!(this.opening && this.unplugged)) await this.released;
  }

  private async end(): Promise<void> {
    this.ended = true;
    this.listening.forEach((stop) => stop());
    try {
      await this.giveBack?.();
    } catch {
      // It never opened, or the device is gone.
    }
  }

  private requireHeld(): void {
    if (this.ended) throw new Error('The connection was closed');
  }

  private view(hid: HidLike): HidView {
    return {
      getDevices: async () => this.take(hid, await hid.getDevices()),
      requestDevice: async (options) => {
        // No device chooser for a connection that was given up.
        this.requireHeld();
        return this.take(hid, await hid.requestDevice(options));
      },
      // The library listens for the unplug only after it opened the device; `take` listens from the start instead.
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
  }

  /** The first BitBox02 of `devices` as the library's only device: browsers name every device the page may use. */
  private take(hid: HidLike, devices: HidDeviceLike[]): HidDeviceView[] {
    this.requireHeld();
    const device = devices.find(({ vendorId, productId }) => vendorId === VENDOR_ID && productId === PRODUCT_ID);
    if (!device) return [];
    const onDisconnect = (event: { device: unknown }) => {
      if (event.device !== device) return;
      this.unplugged = true;
      this.lost();
    };
    hid.addEventListener('disconnect', onDisconnect);
    this.listening.push(() => hid.removeEventListener('disconnect', onDisconnect));
    return [this.deviceView(device)];
  }

  private deviceView(device: HidDeviceLike): HidDeviceView {
    const usable = () => !this.ended && device.opened;
    return {
      productName: device.productName,
      get opened() {
        return usable();
      },
      open: async () => {
        this.requireHeld();
        const opening = device.open();
        // A device somebody else has open refuses, and is not closed then.
        this.giveBack = async () => {
          await opening;
          await device.close();
        };
        this.opening = true;
        try {
          await opening;
        } finally {
          this.opening = false;
        }
      },
      close: () => this.release(),
      // The library does not look at the answer, and would wait for a reply to a report that never left.
      sendReport: (reportId, data) => device.sendReport(reportId, data).catch(() => this.lost()),
      addEventListener: (type, listener) => {
        if (this.ended) return;
        device.addEventListener(type, listener);
        this.listening.push(() => device.removeEventListener(type, listener));
      },
      // `release` stops every listener.
      removeEventListener: () => undefined,
    };
  }
}
