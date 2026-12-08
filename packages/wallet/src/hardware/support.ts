import type { HardwareDevice } from './common';

/** The browser APIs the device SDKs use. */
export type HardwareTransport = 'webhid' | 'webusb' | 'webbluetooth';

export type HardwarePlatform = 'desktop' | 'android' | 'ios';

/** What `hardwareSupport` reads; `browserHardwareEnvironment()` takes it from the page. */
export interface HardwareSupportEnvironment {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  /** WebHID, WebUSB and Web Bluetooth exist only in a secure context (HTTPS or `localhost`). */
  isSecureContext?: boolean;
  /** `navigator.hid`, `navigator.usb`, `navigator.bluetooth` exist. */
  hid?: boolean;
  usb?: boolean;
  bluetooth?: boolean;
}

export interface HardwareDeviceSupport {
  supported: boolean;
  /** The transports that work here, in the order the app should offer them. */
  transports: HardwareTransport[];
}

export interface HardwareSupport {
  platform: HardwarePlatform;
  secureContext: boolean;
  /** The browser APIs present (false on iOS, where no browser has them). */
  apis: Record<HardwareTransport, boolean>;
  devices: Record<HardwareDevice, HardwareDeviceSupport>;
  /** Whether any device can sign in this browser. Where none can, QR air-gap signing is the later route. */
  any: boolean;
}

/**
 * Which hardware wallets can sign in this browser (README, "Hardware wallets"): Ledger over WebHID (USB) or Web
 * Bluetooth (Nano X, Stax, Flex), Trezor over WebUSB (through Trezor Connect), BitBox02 over WebHID. Chromium on the
 * desktop has all three APIs; Chrome on Android has WebUSB and Web Bluetooth but no WebHID, so Ledger over Bluetooth
 * and Trezor over USB; iOS (every browser there is WebKit), Firefox and Safari have none. Pure feature detection,
 * except that iOS is recognized by name, so no device is offered there even if a browser starts to expose an API.
 */
export function hardwareSupport(
  environment: HardwareSupportEnvironment = browserHardwareEnvironment(),
): HardwareSupport {
  const userAgent = environment.userAgent ?? '';
  // iPadOS reports a desktop Mac; only its touch points tell it apart.
  const ios =
    /\b(iPhone|iPad|iPod)\b/.test(userAgent) ||
    (environment.platform === 'MacIntel' && (environment.maxTouchPoints ?? 0) > 1);
  const platform: HardwarePlatform = ios ? 'ios' : /\bAndroid\b/.test(userAgent) ? 'android' : 'desktop';
  const secureContext = environment.isSecureContext === true;
  const usable = secureContext && !ios;
  const apis = {
    webhid: usable && environment.hid === true,
    webusb: usable && environment.usb === true,
    webbluetooth: usable && environment.bluetooth === true,
  };
  const device = (...transports: HardwareTransport[]): HardwareDeviceSupport => {
    const available = transports.filter((transport) => apis[transport]);
    return { supported: available.length > 0, transports: available };
  };
  const devices = {
    ledger: device('webhid', 'webbluetooth'),
    trezor: device('webusb'),
    bitbox02: device('webhid'),
  };
  return { platform, secureContext, apis, devices, any: Object.values(devices).some((entry) => entry.supported) };
}

interface NavigatorLike {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  hid?: unknown;
  usb?: unknown;
  bluetooth?: unknown;
}

/** The environment of this page; empty outside a browser. */
export function browserHardwareEnvironment(): HardwareSupportEnvironment {
  const scope = globalThis as { navigator?: NavigatorLike; isSecureContext?: boolean };
  const nav = scope.navigator;
  return {
    userAgent: nav?.userAgent,
    platform: nav?.platform,
    maxTouchPoints: nav?.maxTouchPoints,
    isSecureContext: scope.isSecureContext,
    hid: nav?.hid !== undefined && nav?.hid !== null,
    usb: nav?.usb !== undefined && nav?.usb !== null,
    bluetooth: nav?.bluetooth !== undefined && nav?.bluetooth !== null,
  };
}
