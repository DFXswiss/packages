import { SPARK_NETWORKS } from '../../config/spark-network';

/**
 * Identity public key of the Spark service provider (SSP) on mainnet, pinned in the client. Lightning payments,
 * cooperative exits and leaf swaps are transfers to the SSP, so the device signs such a transfer only when its receiver
 * is exactly the SSP of the session's network (wallet-api docs/spark-spike.md, 6.1 and 6.2).
 *
 * The keys of every network are pinned in `SPARK_NETWORKS` (`config/spark-network.ts`); this is its mainnet entry.
 * Source: Breez SDK Spark 0.28.3, `defaultConfig('mainnet').sparkConfig.sspConfig.identityPublicKey` (read by running
 * the SDK; `spark-real-sdk.test.ts` compares it with the SDK installed in the test environment).
 */
export const SPARK_SSP_IDENTITY_PUBLIC_KEY: string = SPARK_NETWORKS.mainnet.sspIdentityPublicKey;
