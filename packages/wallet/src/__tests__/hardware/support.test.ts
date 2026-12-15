import { browserHardwareEnvironment, hardwareSupport } from '../../hardware/index';
import type { HardwareSupport, HardwareSupportEnvironment } from '../../hardware/index';

const CHROME_DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const CHROME_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1';
const SAFARI_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';

const devices = (support: HardwareSupport) =>
  Object.fromEntries(Object.entries(support.devices).map(([device, entry]) => [device, entry.transports]));

describe('hardwareSupport', () => {
  it('offers all three devices in Chromium on the desktop', () => {
    const support = hardwareSupport({
      userAgent: CHROME_DESKTOP,
      platform: 'Win32',
      isSecureContext: true,
      hid: true,
      usb: true,
      bluetooth: true,
    });
    expect(support.platform).toBe('desktop');
    expect(support.apis).toEqual({ webhid: true, webusb: true, webbluetooth: true });
    expect(devices(support)).toEqual({ ledger: ['webhid', 'webbluetooth'], trezor: ['webusb'], bitbox02: ['webhid'] });
    expect(support.devices.bitbox02.supported).toBe(true);
    expect(support.any).toBe(true);
  });

  it('offers Ledger over Bluetooth and Trezor over USB in Chrome on Android', () => {
    const support = hardwareSupport({ userAgent: CHROME_ANDROID, isSecureContext: true, usb: true, bluetooth: true });
    expect(support.platform).toBe('android');
    expect(devices(support)).toEqual({ ledger: ['webbluetooth'], trezor: ['webusb'], bitbox02: [] });
    expect(support.devices.bitbox02.supported).toBe(false);
  });

  it('offers nothing on iOS, also on an iPad that reports a Mac, and nothing in Firefox or Safari', () => {
    const all = { isSecureContext: true, hid: true, usb: true, bluetooth: true };
    const cases: HardwareSupportEnvironment[] = [
      { ...all, userAgent: CHROME_IOS },
      { ...all, userAgent: SAFARI_MAC, platform: 'MacIntel', maxTouchPoints: 5 },
      { userAgent: SAFARI_MAC, platform: 'MacIntel', isSecureContext: true },
      { userAgent: FIREFOX, isSecureContext: true },
    ];
    for (const environment of cases) {
      const support = hardwareSupport(environment);
      expect(support.any).toBe(false);
      expect(support.apis).toEqual({ webhid: false, webusb: false, webbluetooth: false });
    }
    expect(hardwareSupport(cases[0]).platform).toBe('ios');
    expect(hardwareSupport(cases[1]).platform).toBe('ios');
    expect(hardwareSupport(cases[2]).platform).toBe('desktop');
  });

  it('offers nothing outside a secure context', () => {
    const support = hardwareSupport({ userAgent: CHROME_DESKTOP, isSecureContext: false, hid: true, usb: true });
    expect(support.secureContext).toBe(false);
    expect(support.any).toBe(false);
    expect(hardwareSupport({}).platform).toBe('desktop');
  });

  it('reads the environment of the page', () => {
    const scope = globalThis as { navigator?: unknown; isSecureContext?: boolean };
    const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const secure = scope.isSecureContext;
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: CHROME_ANDROID,
          platform: 'Linux armv8l',
          maxTouchPoints: 5,
          usb: {},
          bluetooth: {},
          hid: null,
        },
      });
      scope.isSecureContext = true;
      expect(browserHardwareEnvironment()).toEqual({
        userAgent: CHROME_ANDROID,
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
        isSecureContext: true,
        hid: false,
        usb: true,
        bluetooth: true,
      });
      expect(devices(hardwareSupport())).toEqual({ ledger: ['webbluetooth'], trezor: ['webusb'], bitbox02: [] });
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: undefined });
      expect(browserHardwareEnvironment()).toMatchObject({ hid: false, usb: false, bluetooth: false });
    } finally {
      if (navigator) Object.defineProperty(globalThis, 'navigator', navigator);
      else delete (globalThis as { navigator?: unknown }).navigator;
      scope.isSecureContext = secure;
    }
  });
});
