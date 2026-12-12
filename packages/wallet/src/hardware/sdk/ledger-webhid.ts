/** The Ledger WebHID transport (optional peer dependency); only `LedgerSigner` imports this module. */
export const importLedgerWebHid = (): Promise<unknown> => import('@ledgerhq/hw-transport-webhid');
