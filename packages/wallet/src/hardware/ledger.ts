import { LedgerBaseSigner } from './ledger-base';
import { importLedgerWebHid } from './sdk/ledger-webhid';

export type {
  LedgerAppClientLike,
  LedgerPartialSignature,
  LedgerSignerOptions,
  LedgerTransportLike,
} from './ledger-base';
export { LedgerBaseSigner } from './ledger-base';

/**
 * Ledger over WebHID (USB; Chromium on the desktop), the subpath export `@dfx.swiss/wallet/hardware/ledger`. It needs
 * `@ledgerhq/hw-transport-webhid` and `ledger-bitcoin`, not the Web Bluetooth transport. See `LedgerBaseSigner`.
 */
export class LedgerSigner extends LedgerBaseSigner {
  protected transportSdk(): { sdk: 'ledgerWebHid'; load: () => Promise<unknown> } {
    return { sdk: 'ledgerWebHid', load: importLedgerWebHid };
  }
}
