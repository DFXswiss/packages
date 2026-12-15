/**
 * Identity public key of the Spark service provider (SSP) on mainnet, pinned in the client. Lightning payments,
 * cooperative exits and leaf swaps are transfers to the SSP, so the device signs such a transfer only when its receiver
 * is exactly this key (wallet-api docs/spark-spike.md, 6.1 and 6.2).
 *
 * Source: Breez SDK Spark 0.27.2, `defaultConfig('mainnet').sparkConfig.sspConfig.identityPublicKey` (read by running
 * the SDK; `spark-real-sdk.test.ts` compares it with the SDK installed in the test environment).
 */
export const SPARK_SSP_IDENTITY_PUBLIC_KEY = '023e33e2920326f64ea31058d44777442d97d7d5cbfcf54e3060bc1695e5261c93';
