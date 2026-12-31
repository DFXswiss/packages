import type { WalletEvmPayment } from '@dfx.swiss/core';
import { createHash } from 'node:crypto';
import type { EvmAddress } from '../../derivation/evm-keys';
import { evmSigningHash, EvmTransactionFields, evmTransactionHash } from '../../evm/evm-transaction';
import { EVM_NETWORKS, EVM_TOKENS } from '../../index';
import { base64UrlEncode, bytesToHex, hexToBytes } from '../../util/bytes';
import { FakeWalletServer } from './fake-wallet-server';

type Json = Record<string, unknown>;
export type EvmRoute = 'account' | 'prepare' | 'release' | 'begin' | 'submit' | 'payment' | 'speedUp' | 'cancel';
/** `offline`: the request never arrives. `lost`: it is carried out, but its answer never comes back. */
export type EvmFailure = 'offline' | 'lost' | { status: number; code: string; [field: string]: unknown };

const GWEI = 10n ** 9n;
const ROUTES: [EvmRoute, RegExp][] = [
  ['account', /^GET account$/],
  ['prepare', /^POST prepare$/],
  ['release', /^POST prepare\/([^/]+)\/cancel$/],
  ['begin', /^POST prepare\/([^/]+)\/confirm\/begin$/],
  ['submit', /^POST submit$/],
  ['payment', /^GET payments\/([^/]+)$/],
  ['speedUp', /^POST payments\/([^/]+)\/speed-up$/],
  ['cancel', /^POST payments\/([^/]+)\/cancel$/],
];

/**
 * The EVM routes of wallet-api behind a `FakeWalletServer`, as `docs/evm-foundation.md` describes them, honest unless a
 * test says otherwise: `change` alters the answer of a route, `failures` lets its next requests fail.
 */
export class FakeEvm {
  readonly payments = new Map<string, WalletEvmPayment>();
  readonly released: string[] = [];
  /** Every request, as `route` or `route:prepareId`. */
  readonly log: string[] = [];
  readonly submitted: Json[] = [];
  readonly failures: Partial<Record<EvmRoute, (EvmFailure | undefined)[]>> = {};
  change: Partial<Record<EvmRoute, (answer: any) => unknown>> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** How often a payment is read before its estimate is there. */
  estimating = 0;
  nonce = 9;
  l1DataFee = 0n;
  balance = 10n ** 19n;
  /** What the prepared payment turns into instead of `prepared`. */
  refusal?: Json;
  expiresAt = new Date(Date.now() + 600_000).toISOString();
  /** What `confirm/begin` answers besides the challenge, for an e-mail account its `kind` and its key parameters. */
  beginExtra: Json = {};
  challenge = '';

  /** `offset` is added to the chain ids of the mainnets, as outside Production. */
  constructor(
    readonly server: FakeWalletServer,
    readonly address: string,
    readonly offset = 900_000_000,
  ) {
    server.evm = this;
  }

  private readonly waiting: (() => void)[] = [];

  /** Resolves once the request `entry` of the log was carried out, also when it was before the call. */
  arrived(entry: string): Promise<void> {
    return new Promise((resolve) => {
      const look = () => {
        if (this.log.includes(entry)) resolve();
      };
      this.waiting.push(look);
      look();
    });
  }

  async handle(method: string, path: string, data: Json): Promise<{ status: number; body?: unknown }> {
    const [, network, ...rest] = path.split('/');
    const line = `${method} ${rest.join('/')}`;
    const [route, pattern] = ROUTES.find(([, known]) => known.test(line)) ?? [undefined, /$/];
    if (!route) return { status: 404, body: { statusCode: 404, code: 'NotFound', message: line } };
    const prepareId = (pattern.exec(line) as RegExpExecArray)[1];
    this.log.push(prepareId ? `${route}:${prepareId}` : route);
    this.waiting.forEach((look) => look());
    const failure = this.failures[route]?.shift();
    if (failure === 'offline') throw new TypeError('Failed to fetch');
    if (failure && failure !== 'lost') {
      const { status, code, ...more } = failure;
      return { status, body: { statusCode: status, code, message: code, ...more } };
    }
    const answer = this.answer(route, network, prepareId, data);
    if (failure === 'lost') throw new TypeError('Failed to fetch');
    if (route === 'release') return { status: 204 };
    const change = this.change[route];
    const copy = structuredClone(answer);
    return { status: 200, body: change ? change(copy) : copy };
  }

  private answer(route: EvmRoute, network: string, prepareId: string, data: Json): unknown {
    const mainnet = EVM_NETWORKS.find(({ blockchain }) => blockchain === network) as (typeof EVM_NETWORKS)[number];
    switch (route) {
      case 'account':
        return { network, address: this.address, chainId: mainnet.chainId + this.offset, balances: [], outgoing: [] };
      case 'prepare':
        return this.prepared(network, 'payment', data);
      case 'speedUp':
      case 'cancel':
        return this.replacing(network, route, this.payments.get(prepareId) as WalletEvmPayment);
      case 'release':
        this.released.push(prepareId);
        return undefined;
      case 'begin':
        return this.begin(network, this.payments.get(prepareId) as WalletEvmPayment);
      case 'submit':
        return this.submit(data);
      default: {
        const payment = this.payments.get(prepareId) as WalletEvmPayment;
        if (payment.state === 'estimating' && --this.estimating <= 0) this.finish(payment);
        return this.shown(payment);
      }
    }
  }

  /** The transaction of a payment stays the server's own until its estimate is there. */
  private readonly unsigned = new Map<string, EvmTransactionFields>();

  private prepared(network: string, kind: WalletEvmPayment['kind'], request: Json): WalletEvmPayment {
    const mainnet = EVM_NETWORKS.find(({ blockchain }) => blockchain === network) as (typeof EVM_NETWORKS)[number];
    const chainId = mainnet.chainId + this.offset;
    const assetId = request.assetId as string;
    const token = EVM_TOKENS.find((t) => t.chainId === mainnet.chainId && `${network}:${t.symbol}` === assetId);
    const recipient = request.recipient as EvmAddress;
    const fees = network === 'BinanceSmartChain' ? { gasPrice: 3n * GWEI } : undefined;
    const gasLimit = token ? (fees ? 60_000n : 65_000n) : 21_000n;
    const ceiling = gasLimit * (fees?.gasPrice ?? 30n * GWEI) + this.l1DataFee;
    const amount = request.max ? this.balance - ceiling : BigInt(request.amount as string);
    const word = (value: string) => value.padStart(64, '0');
    const data = token
      ? hexToBytes(`a9059cbb${word(recipient.slice(2).toLowerCase())}${word(amount.toString(16))}`)
      : new Uint8Array();
    const to = token?.address ?? recipient;
    const common = { chainId, nonce: BigInt(this.nonce), gasLimit, to, value: token ? 0n : amount, data };
    return this.store(
      network,
      kind,
      { type: 'transfer', assetId, recipient, amount: amount.toString() },
      fees
        ? { type: 'legacy', ...common, ...fees }
        : { type: 'eip1559', ...common, maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: GWEI },
    );
  }

  private replacing(network: string, kind: 'speedUp' | 'cancel', old: WalletEvmPayment): WalletEvmPayment {
    const first = this.unsigned.get(old.prepareId) as EvmTransactionFields;
    const base = kind === 'speedUp' ? first : { ...first, gasLimit: 21_000n, value: 0n, data: new Uint8Array() };
    const to = kind === 'speedUp' ? first.to : (this.address as EvmAddress);
    // As the vectors: 40 and 2 gwei, or 4 for a legacy transaction, and one more for every further version.
    const versions = [...(this.versions.get(old.prepareId) ?? []), this.raw.get(old.prepareId) as string];
    const step = BigInt(versions.length);
    const next: EvmTransactionFields =
      base.type === 'legacy'
        ? { ...base, to, gasPrice: (3n + step) * GWEI }
        : { ...base, to, maxFeePerGas: (39n + step) * GWEI, maxPriorityFeePerGas: (1n + step) * GWEI };
    const payment = this.store(network, kind, old.action, next);
    this.versions.set(payment.prepareId, versions);
    return this.shown(payment);
  }

  /** The signed bytes of a payment, and the versions a replacement replaces. */
  readonly raw = new Map<string, string>();
  private readonly versions = new Map<string, string[]>();

  private store(
    network: string,
    kind: WalletEvmPayment['kind'],
    action: WalletEvmPayment['action'],
    transaction: EvmTransactionFields,
  ): WalletEvmPayment {
    const prepareId = `00000000-0000-4000-8000-${String(this.payments.size + 1).padStart(12, '0')}`;
    const payment = {
      prepareId,
      network,
      from: this.address,
      state: 'estimating',
      kind,
      replaces: kind === 'payment' ? null : '00000000-0000-4000-8000-000000000001',
      versionTransactions: [],
      action,
      signing: null,
      fee: null,
      speedUp: { possible: false, reason: 'PaymentNotBroadcast' },
      cancel: { possible: false, reason: 'PaymentNotBroadcast' },
      refusal: null,
      expiresAt: this.expiresAt,
      hash: null,
      confirmations: 0,
    } as unknown as WalletEvmPayment;
    this.payments.set(prepareId, payment);
    this.unsigned.set(prepareId, transaction);
    if (this.estimating <= 0) this.finish(payment);
    return this.shown(payment);
  }

  private finish(payment: WalletEvmPayment): void {
    if (this.refusal) {
      Object.assign(payment, { state: 'refused', refusal: this.refusal });
      return;
    }
    const { network, prepareId } = payment;
    const transaction = this.unsigned.get(prepareId) as EvmTransactionFields;
    const { type, chainId, nonce, gasLimit, to, value, data } = transaction;
    const price = transaction.type === 'legacy' ? transaction.gasPrice : transaction.maxFeePerGas;
    const fees =
      transaction.type === 'legacy'
        ? { gasPrice: String(transaction.gasPrice) }
        : { maxFeePerGas: String(price), maxPriorityFeePerGas: String(transaction.maxPriorityFeePerGas) };
    const native = EVM_NETWORKS.find(({ blockchain }) => blockchain === network)?.nativeSymbol;
    Object.assign(payment, {
      state: 'prepared',
      signing: {
        transaction: {
          type,
          chainId,
          nonce: Number(nonce),
          to,
          value: String(value),
          data: `0x${bytesToHex(data)}`,
          gasLimit: String(gasLimit),
          ...fees,
        },
        signingHash: `0x${bytesToHex(evmSigningHash(transaction))}`,
      },
      fee: {
        assetId: `${network}:${native}`,
        ceiling: String(gasLimit * price + this.l1DataFee),
        l1DataFee: String(this.l1DataFee),
      },
    });
  }

  private shown(payment: WalletEvmPayment): WalletEvmPayment {
    return payment.state === 'prepared'
      ? { ...payment, versionTransactions: (this.versions.get(payment.prepareId) ?? []) as `0x${string}`[] }
      : payment;
  }

  private begin(network: string, payment: WalletEvmPayment): Json {
    const signingHash = payment.signing?.signingHash as string;
    const text = `dfx-wallet-evm-confirmation:v1\n${network}\n${payment.prepareId}\n${signingHash}`;
    const digest = createHash('sha256').update(text, 'utf8').digest();
    this.challenge = base64UrlEncode(new Uint8Array([...new Uint8Array(32).fill(5), ...digest]));
    const { prepareId } = payment;
    return {
      kind: 'passkey',
      challenge: this.challenge,
      challengeId: 'evm-challenge',
      prepareId,
      ...this.beginExtra,
    };
  }

  private submit(data: Json): WalletEvmPayment {
    const payment = this.payments.get(data.prepareId as string) as WalletEvmPayment;
    if (data.transaction) {
      this.submitted.push(data);
      const raw = data.transaction as string;
      if (payment.state === 'prepared') {
        this.raw.set(payment.prepareId, raw);
        const hash = `0x${bytesToHex(evmTransactionHash(hexToBytes(raw.slice(2))))}`;
        Object.assign(payment, { state: 'queued', signing: null, fee: payment.fee, hash });
      }
    }
    return payment;
  }
}
