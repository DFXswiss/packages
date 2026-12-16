/** The Ledger Web Bluetooth transport (optional peer dependency); only `LedgerBleSigner` imports this module. */
export const importLedgerWebBle = (): Promise<unknown> => import('@ledgerhq/hw-transport-web-ble');
