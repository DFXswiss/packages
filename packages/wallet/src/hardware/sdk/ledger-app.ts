/** The client of the Ledger Bitcoin app (optional peer dependency); only the Ledger signers import this module. */
export const importLedgerBitcoin = (): Promise<unknown> => import('ledger-bitcoin');
