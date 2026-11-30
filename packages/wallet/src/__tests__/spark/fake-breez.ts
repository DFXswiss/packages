import fixture from '../fixtures/derivation-v1.json';
import { KeyRing } from '../../derivation/keyring';
import type {
  BreezSdkInstance,
  BreezSdkModule,
  SdkEvent,
  SdkEventListener,
  SdkPayment,
  SdkPrepareSendPaymentResponse,
} from '../../spark/sdk-types';

/** First known-answer vector: mnemonic and its Breez account-1 identity (generated with Breez SDK Spark 0.27.2). */
export const KAT = fixture.vectors[0];
export const KAT_MNEMONIC = KAT.mnemonic;
export const KAT_IDENTITY = KAT.spark.identityPublicKey;
/** A valid identity of another vector, i.e. a wallet that is not ours. */
export const OTHER_IDENTITY = fixture.vectors[1].spark.identityPublicKey;

export function katKeys(): KeyRing {
  return KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' });
}

/** Keys of the second vector, whose Spark identity is {@link OTHER_IDENTITY}. */
export function otherKeys(): KeyRing {
  return KeyRing.fromMnemonic(fixture.vectors[1].mnemonic, { bitcoinNetwork: 'mainnet' });
}

export type FakeSdkInstance = { [K in keyof BreezSdkInstance]: jest.Mock } & {
  listeners: Map<string, SdkEventListener>;
  emit(event: SdkEvent): void;
};

/** A connected SDK instance whose every method is a jest mock with harmless defaults. */
export function fakeInstance(
  identityPubkey: string = KAT_IDENTITY,
  balanceSats: number | bigint = 1000,
): FakeSdkInstance {
  const listeners = new Map<string, SdkEventListener>();
  let next = 0;
  return {
    listeners,
    emit(event: SdkEvent) {
      for (const listener of Array.from(listeners.values())) listener.onEvent(event);
    },
    getInfo: jest.fn(async () => ({ identityPubkey, balanceSats })),
    addEventListener: jest.fn(async (listener: SdkEventListener) => {
      const id = `listener-${++next}`;
      listeners.set(id, listener);
      return id;
    }),
    removeEventListener: jest.fn(async (id: string) => listeners.delete(id)),
    disconnect: jest.fn(async () => undefined),
    listPayments: jest.fn(async () => ({ payments: [] as SdkPayment[] })),
    getPayment: jest.fn(),
    parse: jest.fn(),
    prepareSendPayment: jest.fn(),
    sendPayment: jest.fn(),
    prepareLnurlPay: jest.fn(),
    lnurlPay: jest.fn(),
    receivePayment: jest.fn(),
    registerLightningAddress: jest.fn(),
    getLightningAddress: jest.fn(),
    listUnclaimedDeposits: jest.fn(),
    claimDeposit: jest.fn(),
    signMessage: jest.fn(),
    updateUserSettings: jest.fn(async () => undefined),
  };
}

export type FakeSdkModule = BreezSdkModule & { default: jest.Mock; defaultConfig: jest.Mock; connect: jest.Mock };

/** The SDK's `web` module: `connect` hands out the given instances in order (the last one repeatedly). */
export function fakeModule(...instances: FakeSdkInstance[]): FakeSdkModule {
  let index = 0;
  return {
    default: jest.fn(async () => undefined),
    defaultConfig: jest.fn((network: string) => ({ network, apiKey: undefined })),
    connect: jest.fn(async () => instances[Math.min(index++, instances.length - 1)]),
  };
}

export function fakeLoader(module: BreezSdkModule): { load: jest.Mock } {
  return { load: jest.fn(async () => module) };
}

export function sdkPayment(overrides: Partial<SdkPayment> = {}): SdkPayment {
  return {
    id: 'payment-1',
    paymentType: 'receive',
    status: 'completed',
    amount: BigInt(1000),
    fees: BigInt(0),
    timestamp: 1_700_000_000,
    method: 'lightning',
    details: {
      type: 'lightning',
      description: 'coffee',
      invoice: 'lnbc10u1pfake',
      destinationPubkey: '02' + 'cc'.repeat(32),
      htlcDetails: {
        paymentHash: 'bb'.repeat(32),
        preimage: 'aa'.repeat(32),
        expiryTime: 1_700_003_600,
        status: 'preimageShared',
      },
    },
    ...overrides,
  };
}

export function sparkPrepareResponse(fee: number | bigint = 0, amount: number | bigint = BigInt(500)) {
  return {
    paymentMethod: { type: 'sparkAddress', address: 'spark1fake', fee },
    amount,
  } as SdkPrepareSendPaymentResponse;
}

export function bolt11PrepareResponse(lightningFeeSats: number | bigint = 3, amount: number | bigint = 1000) {
  return {
    paymentMethod: { type: 'bolt11Invoice', invoiceDetails: {}, sparkTransferFeeSats: 1, lightningFeeSats },
    amount,
  } as SdkPrepareSendPaymentResponse;
}

export function onchainPrepareResponse(amount: number | bigint = 20_000) {
  return {
    paymentMethod: {
      type: 'bitcoinAddress',
      address: {},
      feeQuote: {
        id: 'quote-1',
        expiresAt: 1_700_000_600,
        speedFast: { userFeeSat: 300, l1BroadcastFeeSat: 200 },
        speedMedium: { userFeeSat: BigInt(200), l1BroadcastFeeSat: BigInt(150) },
        speedSlow: { userFeeSat: 100, l1BroadcastFeeSat: 100 },
      },
    },
    amount,
  } as SdkPrepareSendPaymentResponse;
}

/** A promise with external resolve/reject. */
export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
