import { DfxHttpClient, WalletApi } from '@dfx.swiss/core';

/** One request the package sent, as it went out: URL, method, headers and body text. */
export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Json = Record<string, unknown>;

/**
 * An in-memory stand-in of the wallet-api routes of the password wallet, the imported seeds and wallet management,
 * behind the real `DfxHttpClient` and `WalletApi`: every request the package builds is recorded exactly as it would go
 * out. It keeps what it is sent and answers the shapes of the contracts; it checks nothing a test does not ask for.
 */
export class FakeWalletServer {
  readonly requests: RecordedRequest[] = [];
  seedProtection: 'prf' | 'password' = 'password';
  walletSeed: Json | null = null;
  importedSeeds: Json[] = [];
  wallets: Json[] = [];
  addresses: { chain: string; address: string }[] = [];
  /** Routes answered with 403 `WalletFeatureDisabled`. */
  readonly disabled = new Set<string>();
  /** wallet-api's switch `passwordWallet`: while off, a private key under a passphrase slot is refused. */
  passwordWallet = true;
  /** The answer of `POST wallets/xpub/candidates`. */
  candidates: Json = { candidates: [], complete: true };
  /** The last password change wallet-api took. */
  passwordChange?: Json;
  /** `features` of `GET config`; undefined answers the config of an older wallet-api, without `features`. */
  features?: Record<string, boolean>;

  readonly api: WalletApi;

  constructor() {
    const http = new DfxHttpClient({
      apiUrl: 'https://api.example/v1',
      fetchFn: ((url: string, init: RequestInit) => this.handle(url, init)) as unknown as typeof fetch,
    });
    this.api = new WalletApi(http);
  }

  private answer(status: number, body?: unknown): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      headers: new Map(),
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  }

  private stored(body: Json): Json {
    const now = '2026-12-08T00:00:00.000Z';
    return {
      id: body.id,
      createdAt: now,
      updatedAt: now,
      payload: body.payload,
      slots: (body.slots as Json[]).map((slot) => ({
        ...slot,
        credentialId: slot.credentialId ?? null,
        kdf: slot.kdf ?? null,
        createdAt: now,
      })),
    };
  }

  private async handle(url: string, init: RequestInit): Promise<Response> {
    const headers = { ...(init.headers as Record<string, string>) };
    const body = init.body === undefined ? undefined : String(init.body);
    this.requests.push({ url, method: String(init.method), headers, body });
    const path = new URL(url).pathname.replace(/^\/v1\/wallet\//, '');
    const route = `${init.method} ${path}`;
    if ([...this.disabled].some((prefix) => path.startsWith(prefix))) {
      return this.answer(403, { statusCode: 403, code: 'WalletFeatureDisabled', message: 'Feature disabled' });
    }
    const data = body ? (JSON.parse(body) as Json) : {};

    if (route === 'GET config') {
      const families = { bitcoin: true, spark: false, evm: false };
      return this.answer(200, this.features ? { families, features: this.features } : { families });
    }
    if (route === 'GET seed')
      return this.answer(200, { seedProtection: this.seedProtection, walletSeed: this.walletSeed });
    if (route === 'POST seed') {
      this.walletSeed = this.stored(data);
      return this.answer(201, this.walletSeed);
    }
    if (route === 'POST seed/password/begin') {
      return this.answer(200, { challenge: 'Y2hhbGxlbmdl', challengeId: 'challenge-1', userVerification: 'required' });
    }
    if (route === 'POST seed/password') {
      this.passwordChange = data;
      const replace = (secretId: unknown, slots: Json[]) => {
        const change = (data.slots as Json[]).find((entry) => entry.secretId === secretId);
        if (!change) return slots;
        return [
          ...slots.filter((slot) => slot.kind !== 'passphrase'),
          { ...(change.slot as Json), credentialId: null, createdAt: 'now' },
        ];
      };
      if (this.walletSeed) this.walletSeed.slots = replace(this.walletSeed.id, this.walletSeed.slots as Json[]);
      for (const seed of this.importedSeeds) seed.slots = replace(seed.id, seed.slots as Json[]);
      for (const wallet of this.wallets) {
        const secret = wallet.secret as Json | null;
        if (secret) secret.slots = replace(wallet.id, secret.slots as Json[]);
      }
      return this.answer(200, { slots: data.slots });
    }
    if (route === 'GET imported-seeds') return this.answer(200, { items: this.importedSeeds });
    if (route === 'POST imported-seeds') {
      const seed = this.stored(data);
      this.importedSeeds.push(seed);
      return this.answer(201, seed);
    }
    if (route === 'GET addresses') return this.answer(200, this.addresses);
    if (/^POST bitcoin\/[^/]+\/descriptor$/.test(route)) {
      return this.answer(201, { descriptorId: 'd', descriptor: data.descriptor, scannedAt: null });
    }
    if (route === 'GET wallets') return this.answer(200, { items: this.wallets });
    if (route === 'POST wallets/private-key') {
      // As wallet-api: passphrase slots only while its switch `passwordWallet` is on.
      if (!this.passwordWallet && (data.slots as Json[]).some((slot) => slot.kind !== 'passkey-prf')) {
        return this.answer(400, { statusCode: 400, code: 'SlotKindNotSupported', message: 'Slot kind not supported' });
      }
      const { payload, slots } = this.stored(data);
      const wallet = { id: data.id, kind: 'private-key', secret: { payload, slots }, publicKey: data.publicKey };
      this.wallets.push(wallet);
      return this.answer(201, wallet);
    }
    if (route === 'POST wallets/xpub/candidates') return this.answer(200, this.candidates);
    if (route === 'POST wallets/xpub' || route === 'POST wallets/addresses' || route === 'POST wallets/descriptor') {
      const wallet = {
        id: `w-${this.wallets.length}`,
        kind: route.endsWith('addresses') ? 'address' : 'xpub',
        secret: null,
        ...(route.endsWith('descriptor') ? { descriptor: data.descriptor } : {}),
        // As wallet-api#145 with `walletNames` on: the name of the request, trimmed, or null.
        ...(data.name !== undefined ? { name: typeof data.name === 'string' ? data.name.trim() : null } : {}),
      };
      this.wallets.push(wallet);
      return this.answer(201, wallet);
    }
    const rename = /^POST wallets\/([^/]+)\/name$/.exec(route);
    if (rename) {
      // As wallet-api#145: a watch-only wallet takes the name, another kind keeps its name in its ciphertext.
      const wallet = this.wallets.find((entry) => entry.id === decodeURIComponent(rename[1]));
      const name = data.name === null ? null : String(data.name).trim();
      if (name !== null && (name.length < 1 || name.length > 64)) {
        return this.answer(400, { statusCode: 400, code: 'WalletNameInvalid', message: 'Wallet name invalid' });
      }
      if (!wallet) return this.answer(404, { statusCode: 404, code: 'WalletNotFound', message: 'Wallet not found' });
      if (wallet.kind !== 'xpub' && wallet.kind !== 'address') {
        return this.answer(409, { statusCode: 409, code: 'WalletNameNotSupported', message: 'Name not supported' });
      }
      wallet.name = name;
      return this.answer(200, wallet);
    }
    return this.answer(404, { statusCode: 404, code: 'NotFound', message: route });
  }
}
