import { LedgerBaseSigner } from './ledger-base';
import { importLedgerWebBle } from './sdk/ledger-webble';

export type {
  LedgerAppClientLike,
  LedgerPartialSignature,
  LedgerSignerOptions,
  LedgerTransportLike,
} from './ledger-base';
export { LedgerBaseSigner } from './ledger-base';

/**
 * Ledger over Web Bluetooth (Nano X, Stax, Flex; Chromium on the desktop and Chrome on Android), the subpath export
 * `@dfx.swiss/wallet/hardware/ledger-ble`. It needs `@ledgerhq/hw-transport-web-ble` and `ledger-bitcoin`, not the
 * WebHID transport. See `LedgerBaseSigner`.
 */
export class LedgerBleSigner extends LedgerBaseSigner {
  protected transportSdk(): { sdk: 'ledgerWebBle'; load: () => Promise<unknown> } {
    return { sdk: 'ledgerWebBle', load: importLedgerWebBle };
  }
}
