/** The BitBox02 library (optional peer dependency); only `BitBox02Signer` imports this module. */
export const importBitBoxApi = (): Promise<unknown> => import('@bitboxswiss/bitbox-api');
