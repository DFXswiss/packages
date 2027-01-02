import type {
  WalletAddress,
  WalletApi,
  WalletAuthenticateBeginResponse,
  WalletChainId,
  WalletCredential,
  WalletEvmConfirmationBeginResponse,
  WalletFamilies,
  WalletNetworkAvailability,
  WalletRevokeFinishRequest,
  WalletRevokeFinishResponse,
  WalletBitcoinBlockchain,
  WalletSeedPasswordBeginResponse,
  WalletSessionResponse,
  WalletSparkSendConfirmationBeginResponse,
  WalletTransactionConfirmation,
  WalletUpsertAddressRequest,
  WalletWebAuthnResponseJSON,
} from '@dfx.swiss/core';
import {
  ApiException,
  hasWalletNetworks,
  isWalletFeatureDisabled,
  WALLET_EVM_NETWORK_IDS,
  walletNetworkAvailability,
} from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import type { BitcoinNetwork, SparkNetwork, WalletEnv } from '../config/environment';
import { checkSparkNetwork, sparkNetworkOfAddress } from '../config/spark-network';
import { WALLET_API_BITCOIN_BLOCKCHAINS, bitcoinNetworkOf, walletApiBitcoinNetwork } from '../config/wallet-api';
import { KeyRing, seedCheckBitcoinAddress } from '../derivation/keyring';
import { seedCheck } from '../derivation/seed-check';
import { encodeSparkAddress } from '../derivation/spark-keys';
import { mnemonicFromPrfV1 } from '../derivation/v1';
import { ConfirmableEvmPayment, evmConfirmationDigest, readConfirmablePayment } from '../evm/evm-confirmation';
import { isObject, reading } from '../evm/evm-fields';
import { CredentialCache } from '../passkey/credential-cache';
import type {
  CreatedPasswordPasskey,
  CreatedSeedPasskey,
  PasskeyCeremonies,
  PendingSeedPasskey,
  SeedAssertion,
} from '../passkey/ceremonies';
import { normalizeWalletName } from '../passkey/wallet-name';
import { SlotKey, deriveSlotKey } from '../encrypted-secret/encrypted-secret';
import {
  proveSparkIdentity,
  signSparkIdentityProof,
  withSparkIdentityProof,
} from '../spark/device/spark-identity-proof';
import {
  checkSparkSendConfirmationChallenge,
  PasskeyDeclinedError,
  SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS,
} from '../spark/device/spark-send-confirmation';
import type { SparkTransactionConfirmer } from '../spark/device/spark-send-confirmation';
import { base64UrlDecode, base64UrlEncode, bytesToHex, equalBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { confirmBeginAnswer } from './bitcoin-send-input';
import type { WalletState } from './passkey-auth';
import { PasskeyRefusedError } from './passkey-auth';

export interface WalletApiAuthDeps {
  /** `DfxApiClient.wallet`, or a `WalletApi` of its own. */
  api: WalletApi;
  ceremonies: PasskeyCeremonies;
  env: WalletEnv;
  cache?: CredentialCache;
  /**
   * Overrides the network, e.g. `walletApiBitcoinNetworkForMode(env, settings.networkMode)` (Mutinynet in testnet
   * mode); default {@link walletApiBitcoinNetwork} (mainnet in DEV, STG and PRD, regtest on a LOC build).
   */
  bitcoinNetwork?: BitcoinNetwork;
  /** Environments that may use regtest; default `DEFAULT_REGTEST_ENVS`. */
  regtestEnvs?: readonly WalletEnv[];
}

/**
 * Result of a wallet-api passkey flow. `token` is the wallet session (never a DFX customer session). `keys` is
 * set whenever the ceremony returned PRF output, including a seed mismatch; `state` is `unlocked` only when the
 * addresses stored on wallet-api belong to the derived seed.
 */
export interface WalletApiAuthResult extends WalletSessionResponse {
  /**
   * The passkey that opened this session (base64url credential id), as this device used it in the ceremony; wallet-api
   * does not name it. Every later ceremony of the session that must be this passkey (the confirmation of a
   * transaction) is pinned to it.
   */
  credentialId: string;
  families: WalletFamilies;
  /**
   * The availability of every wallet network that `GET /wallet/config` reports (`walletNetworkAvailability`); absent
   * when wallet-api sends no `networks` table (an older wallet-api).
   */
  networks?: WalletNetworkAvailability;
  keys?: KeyRing;
  state: WalletState;
  /** The addresses wallet-api holds for the account after the flow. */
  addresses: WalletAddress[];
  /** Registering this seed's addresses failed; the session is valid, call `syncAddresses` again. */
  addressSyncError?: unknown;
  /**
   * The key of this passkey's slots of the imported seeds (M-03 part B), from the second PRF output; absent when the
   * authenticator gave none (imports are unavailable then). Memory only; `ImportedWallets.wipe()` drops it.
   */
  slotKey?: SlotKey;
}

/** Result of {@link WalletApiAuth.exportRecovery}. */
export interface RecoveryExport {
  /** The 12 recovery words in order. */
  words: string[];
  /**
   * Bitcoin receive index 0 (BIP84) of this seed on the wallet's network: `bc1q…` on mainnet, `tb1q…` on Mutinynet,
   * `bcrt1q…` on a LOC build's regtest.
   */
  firstAddress: string;
  /**
   * True when this device cached a seed check address for the passkey that was used (it opened a wallet here before)
   * and that address belongs to this seed. False when the cache holds no seed check address for that passkey; then
   * nothing was checked and the caller shows `firstAddress` to compare. It says nothing about other passkeys.
   */
  seedChecked: boolean;
}

/**
 * The passkey flows against wallet-api (`/v1/wallet/*`): register, login, unlock, revoke, credentials and the
 * address registration. The WebAuthn options come from the server, the credential goes back to it with PRF
 * results stripped; the seed is derived from the PRF output on this device only and never leaves it. Only the
 * families `GET /wallet/config` turns on are registered: with Bitcoin only, neither an EVM nor a Spark address or
 * proof is sent. A disabled family is derived only to check a stored address of it against the seed: on login,
 * on a recovered registration and in `syncAddresses`, and only when wallet-api holds an address of that family.
 *
 * When `GET /wallet/config` carries a `networks` table, an address is registered only while the network it belongs to
 * is exactly `true` there, besides its family: the Bitcoin address of a ring only on the wallet-api network of that
 * ring's own `bitcoinNetwork` (`Bitcoin`, `BitcoinMutinynet`, `BitcoinTestnet4` or `BitcoinRegtest`; another network of
 * the family being on does not count), the EVM address while any EVM network is on (`WALLET_EVM_NETWORK_IDS`: the wallet
 * has the same address on all of them), the Spark identity on `Spark` or `Lightning` (the Lightning address of the
 * wallet lives on that identity). Nothing falls back to another network. With
 * only `Waystone` on, no address is written and the sign-in still opens the wallet. Without the table (an older
 * wallet-api) the families alone decide, as before.
 */
export class WalletApiAuth {
  private configRequest?: Promise<LoadedConfig>;
  /** `sparkNetwork` of the config loaded last, as wallet-api sent it; checked where a Spark address is derived. */
  private configuredSparkNetwork: unknown;

  constructor(private readonly deps: WalletApiAuthDeps) {}

  /** Bitcoin network of this wallet's key rings. */
  get bitcoinNetwork(): BitcoinNetwork {
    return this.deps.bitcoinNetwork ?? walletApiBitcoinNetwork(this.deps.env, this.deps.regtestEnvs);
  }

  /** The families of `GET /wallet/config`, loaded once; a failed load is retried on the next call. */
  families(refresh = false): Promise<WalletFamilies> {
    return this.config(refresh).then(({ families }) => families);
  }

  /**
   * The availability of every wallet network of `GET /wallet/config` (`walletNetworkAvailability` of
   * `@dfx.swiss/core`), loaded once with {@link families}; undefined when wallet-api sends no `networks` table.
   */
  networks(refresh = false): Promise<WalletNetworkAvailability | undefined> {
    return this.config(refresh).then(({ networks }) => networks);
  }

  /**
   * The Spark network of `GET /wallet/config` (loaded once, with the families), checked for this environment: the
   * `network` of a `SparkDeviceSession`, and the network of the Spark address this wallet registers. A wallet-api
   * that does not send `sparkNetwork` yet is mainnet. Rejects with `invalid-network` for an unknown value and with
   * `network-not-allowed` for `regtest` where the environment does not allow it (never on PRD).
   */
  sparkNetwork(refresh = false): Promise<SparkNetwork> {
    return this.config(refresh).then(({ sparkNetwork }) => this.checkedSparkNetwork(sparkNetwork));
  }

  private config(refresh: boolean): Promise<LoadedConfig> {
    if (refresh || !this.configRequest) {
      const request = this.deps.api.config().then((config): LoadedConfig => {
        this.configuredSparkNetwork = config?.sparkNetwork;
        return {
          families: normalizeFamilies(config?.families),
          sparkNetwork: config?.sparkNetwork,
          ...(hasWalletNetworks(config) ? { networks: walletNetworkAvailability(config) } : {}),
        };
      });
      request.catch(() => {
        if (this.configRequest === request) this.configRequest = undefined;
      });
      this.configRequest = request;
    }
    return this.configRequest;
  }

  /**
   * The config of a sign-in: the families, the networks and the Spark network, checked. A sign-in fails closed on a
   * Spark network this device refuses (`invalid-network` for an unknown value, `network-not-allowed` for regtest where
   * the environment does not allow it), also while the spark family is off: it never goes on without Spark instead.
   */
  private async signInConfig(): Promise<{
    families: WalletFamilies;
    networks?: WalletNetworkAvailability;
    sparkNetwork: SparkNetwork;
  }> {
    const { families, networks, sparkNetwork } = await this.config(false);
    return { families, ...(networks ? { networks } : {}), sparkNetwork: this.checkedSparkNetwork(sparkNetwork) };
  }

  private checkedSparkNetwork(network: unknown): SparkNetwork {
    return checkSparkNetwork(network, { env: this.deps.env, regtestEnvs: this.deps.regtestEnvs });
  }

  /**
   * The Spark address of this seed on the network of the loaded config: `spark1…` on mainnet, `sparkrt1…` on regtest.
   * Throws when the config names a network this environment may not use; nothing is derived for it.
   */
  private sparkAddress(keys: KeyRing): string {
    const network = this.checkedSparkNetwork(this.configuredSparkNetwork);
    return encodeSparkAddress(keys.sparkIdentity().publicKey, network);
  }

  /**
   * The Spark address of this seed on `network` (the identity key is the same on every network). Undefined when the
   * network cannot be used here (`network-not-allowed` for regtest where the environment does not admit it: always
   * on PRD, on DEV and STG unless `regtestEnvs` names them), as {@link bitcoinReceive0}.
   */
  private sparkAddressOn(keys: KeyRing, network: SparkNetwork): string | undefined {
    try {
      return encodeSparkAddress(keys.sparkIdentity().publicKey, this.checkedSparkNetwork(network));
    } catch {
      return undefined;
    }
  }

  /**
   * Registers a new passkey wallet: options from wallet-api, the 2-tap ceremony, finish, then the addresses. When
   * the finish is recovered by a login, the account's stored addresses are read first; an address of another seed
   * is a `seed-mismatch` and nothing is registered.
   *
   * `params.walletName` names the passkey (`user.name` / `user.displayName`); it is trimmed and validated first,
   * an invalid name throws `InvalidWalletNameError` before wallet-api or the authenticator is called. Without it the
   * passkey is named `DFX Wallet <yyyy-mm-dd hh:mm>`. The user handle stays the one wallet-api chooses.
   *
   * With `params.allowPassword` (wallet-api switch `passwordWallet`) a passkey whose authenticator gives no PRF output
   * registers a password account instead of failing with `prf-unavailable`: the finish carries
   * `seedProtection: 'password'` and the result is `locked`, without keys and addresses; the caller then sets the
   * password with `PasswordWallet.create`. Nothing about the password or a seed is sent here. While the switch is off,
   * wallet-api refuses such a finish with 403 `WalletFeatureDisabled`; the new passkey is dropped and the error stands.
   * A passkey with PRF output registers a `prf` account as without the flag.
   */
  async register(params?: { walletName?: string; allowPassword?: boolean }): Promise<WalletApiAuthResult> {
    const walletName = params?.walletName === undefined ? undefined : normalizeWalletName(params.walletName);
    // In parallel: the WebAuthn call must still run inside the user gesture's activation window.
    const [{ families, networks, sparkNetwork }, options] = await Promise.all([
      this.signInConfig(),
      this.deps.api.registerBegin(),
    ]);
    const reported = networks ? { networks } : {};
    this.checkRpId(options.rpId);
    if (options.rp?.id !== undefined) this.checkRpId(options.rp.id);

    const exclude = new Set<string>([
      ...(options.excludeCredentials ?? []).map((credential) => credential.id),
      ...(this.deps.cache?.activeIds() ?? []),
    ]);
    const userHandle = options.user?.id || options.userHandle;
    const pending = await this.deps.ceremonies.createCredential({
      challenge: base64UrlDecode(options.challenge),
      userId: userHandle ? base64UrlDecode(userHandle) : undefined,
      excludeCredentialIds: [...exclude].map((id) => base64UrlDecode(id)),
      authenticatorAttachment: options.authenticatorSelection?.authenticatorAttachment,
      ...(walletName !== undefined ? { userName: walletName } : {}),
    });
    const created = await this.confirmOrAbort(pending, params?.allowPassword === true);

    let session: WalletSessionResponse;
    let recovered = false;
    try {
      session = await this.deps.api.registerFinish({
        challengeId: options.challengeId,
        response: created.attestation,
        ...(created.prfOutput === undefined ? { seedProtection: 'password' as const } : {}),
      });
    } catch (error) {
      try {
        session = await this.recoverRegistration(error, created, pending);
      } catch (refused) {
        // The registration failed for good: its PRF outputs are of no use any more.
        wipeBytes(created.prfOutput, created.prfSecond);
        throw refused;
      }
      recovered = true;
    }

    const credentialId = base64UrlEncode(created.credentialId);
    // A password account: no seed on this device yet; the caller sets it up with PasswordWallet.create.
    if (created.prfOutput === undefined) {
      return { ...session, credentialId, families, ...reported, state: 'locked', addresses: [] };
    }

    const keys = this.keysFromPrf(created.prfOutput, sparkNetwork);
    const slotKey = await this.slotKeyOf(created.prfSecond, session.accountId, created.credentialId);
    // A recovered registration may be a session of an existing account: read what it holds first and, as in
    // login(), refuse to register anything when it holds an address of another seed.
    let stored: WalletAddress[] = [];
    if (recovered) {
      stored = await this.deps.api.addresses(session.token);
      if (this.foreignAddress(stored, keys)) {
        return { ...session, credentialId, families, ...reported, keys, state: 'seed-mismatch', addresses: stored };
      }
    }
    const registrable = registrableFamilies(families, networks, keys.bitcoinNetwork);
    const sync = await this.trySync(session.token, keys, registrable, stored, session.accountId);
    this.cacheCredential(created.credentialId, keys, families);
    return {
      ...session,
      credentialId,
      families,
      ...reported,
      keys,
      state: 'unlocked',
      ...sync,
      ...(slotKey ? { slotKey } : {}),
    };
  }

  /**
   * Logs in: the assertion authenticates, the PRF output unlocks the seed. Without PRF the session stays
   * locked. A stored address of another seed is a hard mismatch, whatever its family and whether or not that
   * family is enabled: nothing is registered then, so an account never holds the addresses of two seeds. A
   * stored Bitcoin address is compared on the network its prefix names, also another network than this wallet's;
   * an unknown prefix or a network that cannot be derived here is a mismatch too. A disabled family is derived
   * only to compare a stored address of it. Missing addresses of enabled families are registered.
   *
   * With PRF output the account's seed protection is read first (`GET wallet/seed`): a `password` account stays
   * `locked` (its seed opens with `PasswordWallet.unlock`), the PRF output is wiped and nothing is derived, registered
   * or cached. 403 `WalletFeatureDisabled` or 404 from that route means a `prf` account.
   *
   * The prompt needs a user activation of the page (`user-activation-missing` without one) unless the caller sets
   * `options.withoutUserActivation`: a sign-in the page starts by itself, without a click. The browser then decides
   * alone; one that wants a click rejects with `NotAllowedError`, exactly as for a prompt the user dismissed. Only this
   * sign-in has the option: {@link register} and the confirmations of a payment take none.
   */
  async login(
    credentialId?: Uint8Array,
    options: { withoutUserActivation?: boolean } = {},
  ): Promise<WalletApiAuthResult> {
    const configRequest = this.signInConfig();
    configRequest.catch(() => undefined);
    const { session: answer, assertion } = await this.authenticate(credentialId, {
      withSlotKey: true,
      ...(options.withoutUserActivation === true ? { withoutUserActivation: true } : {}),
    });
    let config: Awaited<typeof configRequest>;
    try {
      config = await configRequest;
    } catch (error) {
      wipeBytes(assertion.prfOutput, assertion.prfSecond);
      throw error;
    }
    const { families, networks, sparkNetwork } = config;
    const session = {
      ...answer,
      credentialId: base64UrlEncode(assertion.credentialId),
      families,
      ...(networks ? { networks } : {}),
    };
    if (!assertion.prfOutput) {
      wipeBytes(assertion.prfSecond);
      return { ...session, state: 'locked', addresses: [] };
    }
    // A passkey may give PRF output in one browser and none in another: a password account stays locked whatever
    // this assertion gave, so no seed of the PRF output is derived, registered or cached for it.
    let password: boolean;
    try {
      password = await this.passwordAccount(session.token);
    } catch (error) {
      wipeBytes(assertion.prfOutput, assertion.prfSecond);
      throw error;
    }
    if (password) {
      wipeBytes(assertion.prfOutput, assertion.prfSecond);
      return { ...session, state: 'locked', addresses: [] };
    }

    const keys = this.keysFromPrf(assertion.prfOutput, sparkNetwork);
    const slotKey = await this.slotKeyOf(assertion.prfSecond, session.accountId, assertion.credentialId);
    const stored = await this.deps.api.addresses(session.token);
    if (this.foreignAddress(stored, keys)) {
      return { ...session, keys, state: 'seed-mismatch', addresses: stored };
    }
    const registrable = registrableFamilies(families, networks, keys.bitcoinNetwork);
    const sync = await this.trySync(session.token, keys, registrable, stored, session.accountId);
    this.cacheCredential(assertion.credentialId, keys, families, assertion.backupEligible);
    return { ...session, keys, state: 'unlocked', ...sync, ...(slotKey ? { slotKey } : {}) };
  }

  /**
   * Unlocks an authenticated session with a fresh PRF assertion against the cached seed check address. With the
   * session's `walletAccountId` the slot key of the imported seeds comes back as well (when the passkey gives it).
   */
  async unlock(walletAccountId?: string): Promise<{ keys?: KeyRing; state: WalletState; slotKey?: SlotKey }> {
    const assertion = await this.deps.ceremonies.assert(walletAccountId ? { withSlotKey: true } : {});
    if (!assertion.prfOutput) {
      wipeBytes(assertion.prfSecond);
      return { state: 'locked' };
    }

    const id = base64UrlEncode(assertion.credentialId);
    const entry = this.deps.cache?.list().find((candidate) => candidate.credentialId === id);
    if (!entry || entry.state !== 'active' || !entry.seedCheckAddress) {
      wipeBytes(assertion.prfOutput, assertion.prfSecond);
      return { state: 'locked' };
    }

    // The ring carries the Spark network of wallet-api's config (loaded once per page load): without a network this
    // device accepts, nothing is derived.
    let sparkNetwork: SparkNetwork;
    try {
      sparkNetwork = await this.sparkNetwork();
    } catch (error) {
      wipeBytes(assertion.prfOutput, assertion.prfSecond);
      throw error;
    }
    const keys = this.keysFromPrf(assertion.prfOutput, sparkNetwork);
    const state = this.matchesSeedCheck(keys, entry.seedCheckAddress) ? 'unlocked' : 'seed-mismatch';
    const slotKey =
      state === 'unlocked' && walletAccountId
        ? await this.slotKeyOf(assertion.prfSecond, walletAccountId, assertion.credentialId)
        : (wipeBytes(assertion.prfSecond), undefined);
    return { keys, state, ...(slotKey ? { slotKey } : {}) };
  }

  /**
   * Registers the addresses of the enabled families that wallet-api does not hold yet: Bitcoin receive index 0
   * of {@link bitcoinNetwork}, EVM account 0 and the Spark identity. `families` can only narrow what
   * `GET /wallet/config` enables, never turn a family on. The account's addresses are always read from wallet-api
   * first and, as in {@link login}, a stored address of another seed (any family, any Bitcoin network) throws a
   * `seed-mismatch` `WalletError` before anything is registered. A disabled family is derived only for that check.
   * `accountId` is the wallet account of the session (`accountId` of the login or registration answer); a Spark
   * address is stored only with it, because the proof of the Spark identity names the account
   * (`spark-account-missing` otherwise). Without the spark family it is not used.
   *
   * With a `networks` table in `GET /wallet/config`, each address also needs its own network there (see the class): the
   * Bitcoin address is the one of `keys.bitcoinNetwork` (also a ring of `KeyRing.withBitcoinNetwork`) and is registered
   * only while exactly that network is `true`.
   */
  async syncAddresses(
    token: string,
    keys: KeyRing,
    families?: WalletFamilies,
    accountId?: string,
  ): Promise<WalletAddress[]> {
    const { families: configured, networks } = await this.config(false);
    const narrowed: WalletFamilies = families
      ? {
          bitcoin: configured.bitcoin && families.bitcoin === true,
          spark: configured.spark && families.spark === true,
          evm: configured.evm && families.evm === true,
        }
      : configured;
    const enabled = registrableFamilies(narrowed, networks, keys.bitcoinNetwork);
    const current = await this.deps.api.addresses(token);
    if (this.foreignAddress(current, keys)) {
      throw new WalletError('seed-mismatch', 'wallet-api holds an address of another seed for this account');
    }
    const result = [...current];
    await this.upsertMissing(token, keys, enabled, result, accountId);
    return result;
  }

  credentials(token: string): Promise<WalletCredential[]> {
    return this.deps.api.credentials(token);
  }

  /**
   * Revokes a passkey of the account by proving it one last time. wallet-api ends every session of the account
   * issued before `revokedAt`. With one active credential the ceremony is pinned to it.
   *
   * wallet-api revokes the last active passkey of the account only with `confirmLast: true`; pass it only after the
   * user saw that nothing opens this wallet afterwards. Without it, revoking the last passkey throws a `WalletError`
   * with code `last-credential`: the passkey stays active and the challenge is used up, so a new call is needed.
   */
  async revoke(
    token: string,
    credentialId?: Uint8Array,
    options: { confirmLast?: boolean } = {},
  ): Promise<WalletRevokeFinishResponse> {
    const begin = await this.deps.api.revokeBegin(token);
    if (begin.rpId !== undefined) this.checkRpId(begin.rpId);
    const allowed = (begin.allowCredentials ?? []).map((credential) => credential.id);
    const pinned = credentialId ?? (allowed.length === 1 ? base64UrlDecode(allowed[0]) : undefined);

    const assertion = await this.deps.ceremonies.assert({
      challenge: base64UrlDecode(begin.challenge),
      credentialId: pinned,
    });
    const usedId = base64UrlEncode(assertion.credentialId);
    if ((pinned && !equalBytes(assertion.credentialId, pinned)) || (allowed.length > 0 && !allowed.includes(usedId))) {
      throw new WalletError('credential-mismatch', 'The authenticator returned a passkey this account cannot revoke');
    }

    const request: WalletRevokeFinishRequest = { challengeId: begin.challengeId, response: assertion.assertion };
    if (options.confirmLast === true) request.confirmLast = true;
    let result: WalletRevokeFinishResponse;
    try {
      result = await this.deps.api.revokeFinish(request, token);
    } catch (error) {
      if (
        error instanceof ApiException &&
        error.statusCode === 409 &&
        (error.code ?? error.message) === 'LastCredential'
      ) {
        throw new WalletError('last-credential', 'This is the last active passkey of the account', { cause: error });
      }
      throw error;
    }
    this.deps.cache?.update(usedId, { state: 'revoked' });
    return result;
  }

  /**
   * The step-up of a password change (`PasswordWallet.changePassword`'s `assert`): one passkey assertion on the options
   * of `POST wallet/seed/password/begin`. It returns the `AuthenticationResponseJSON` without PRF results; any PRF
   * output the authenticator gives is wiped at once, and nothing about the password, a key or the seed is in it. With
   * one allowed credential (or `credentialId`) the ceremony is pinned to it; a passkey the options do not allow is a
   * `credential-mismatch` and nothing is returned.
   *
   * It needs no fresh user activation: the change derives Argon2id keys before it asks the passkey, which can outlast
   * the activation of the user's tap; the browser decides whether its prompt needs one.
   */
  async seedPasswordAssertion(
    options: WalletSeedPasswordBeginResponse,
    credentialId?: Uint8Array,
  ): Promise<WalletWebAuthnResponseJSON> {
    return this.stepUpAssertion(options, credentialId, false);
  }

  /**
   * The assertion of {@link seedPasswordAssertion}; `withoutPrf` (the passkey confirmation of a payment) sends no PRF
   * extension at all, so the authenticator evaluates nothing ({@link PasskeyCeremonies.assert}).
   */
  private async stepUpAssertion(
    options: WalletSeedPasswordBeginResponse,
    credentialId: Uint8Array | undefined,
    withoutPrf: boolean,
  ): Promise<WalletWebAuthnResponseJSON> {
    if (options.rpId !== undefined) this.checkRpId(options.rpId);
    const allowed = (options.allowCredentials ?? []).map((credential) => credential.id);
    const pinned = credentialId ?? (allowed.length === 1 ? base64UrlDecode(allowed[0]) : undefined);

    const assertion = await this.deps.ceremonies.assert({
      challenge: base64UrlDecode(options.challenge),
      // A copy: the answer is compared with `pinned` afterwards.
      credentialId: pinned && new Uint8Array(pinned),
      continueCeremony: true,
      ...(withoutPrf ? { withoutPrf: true } : {}),
    });
    wipeBytes(assertion.prfOutput, assertion.prfSecond);
    const usedId = base64UrlEncode(assertion.credentialId);
    if ((pinned && !equalBytes(assertion.credentialId, pinned)) || (allowed.length > 0 && !allowed.includes(usedId))) {
      throw new WalletError('credential-mismatch', 'The authenticator returned a passkey this account cannot use');
    }
    return assertion.assertion;
  }

  /**
   * The passkey confirmation of one prepared payment (wallet-api feature `transactionPasskeyConfirmation`), for
   * `BitcoinSend`'s `confirmTransaction`: `POST prepare/:prepareId/confirm/begin` of the session, then one assertion of
   * the session's passkey as {@link seedPasswordAssertion} makes it (user verification, pinned to `credentialId`, no PRF
   * results in the answer), but without the PRF extension: the authenticator evaluates no PRF, so no seed output exists,
   * and a passkey without PRF confirms exactly like one with it. The same ceremony for a PRF account and a password
   * account: it asks no password and opens no secret.
   *
   * `payment.txid` is the txid of the transaction this device signs, computed by the device from the PSBT it checked
   * (`bitcoinPsbtTxid`; `BitcoinSend.transactionConfirmation` passes it). Before the ceremony the begin's answer must
   * be of `kind` `passkey` (or name none, an older wallet-api), name this `prepareId` and this txid, and its challenge
   * must be 64 bytes whose last 32 bytes are
   * {@link transactionConfirmationDigest} of the payment; otherwise `confirmation-mismatch` and no ceremony. Without a
   * `credentialId` it is `credential-required` before anything is sent. wallet-api's switch
   * `transactionPasskeyConfirmation` is the only switch of this confirmation: while it is off the begin answers 403
   * `WalletFeatureDisabled`, which fails closed as `confirmation-unavailable` (the refusal as `cause`), no ceremony runs,
   * and a `BitcoinSend` gate releases the payment and signs nothing. Any other refusal of the begin is wallet-api's
   * `ApiException`; a cancelled ceremony is the ceremony's error.
   */
  async transactionConfirmation(
    token: string,
    payment: { blockchain: WalletBitcoinBlockchain; prepareId: string; txid: string },
    credentialId: Uint8Array,
  ): Promise<WalletTransactionConfirmation> {
    requireCredential(credentialId);
    // Taken before anything is asked: what is begun is what is checked, for the passkey that was named.
    const pinned = new Uint8Array(credentialId);
    const { blockchain, prepareId, txid } = payment;
    const begin = () => this.deps.api.bitcoinConfirmBegin(blockchain, prepareId, token);
    const options = confirmBeginAnswer(await begunConfirmation(begin));
    checkConfirmationChallenge(options, { blockchain, prepareId, txid });
    return this.paymentAssertion(options, pinned);
  }

  /**
   * The passkey confirmation of one prepared EVM payment, for `EvmSend`'s `confirmTransaction`: the same feature, the
   * same ceremony and the same refusals as {@link transactionConfirmation}, for a PRF and a password session alike.
   * `payment.signingHash` is the one this device computed from the transaction it checked (`EvmSend` passes it); the
   * challenge must end with `evmConfirmationDigest` of the payment, `confirmation-mismatch` otherwise. The begin's answer
   * must name the `kind` `passkey`: one without a `kind` is refused like one of another. A payment that cannot be read
   * is `evm-unreadable-input`, one with a field that is no text `evm-invalid-intent`, before anything is sent.
   */
  async evmTransactionConfirmation(
    token: string,
    payment: ConfirmableEvmPayment,
    credentialId: Uint8Array,
  ): Promise<WalletTransactionConfirmation> {
    requireCredential(credentialId);
    const pinned = new Uint8Array(credentialId);
    const { network, prepareId, signingHash } = readConfirmablePayment(payment);
    const begin = () => this.deps.api.evmConfirmBegin(network, prepareId, token);
    const options = evmConfirmBeginAnswer(await begunConfirmation(begin));
    if (options.kind !== 'passkey') throw otherConfirmationKind('passkey');
    checkEvmConfirmationChallenge(options, { network, prepareId, signingHash });
    return this.paymentAssertion(options, pinned);
  }

  /** The ceremony of a payment confirmation whose begin was checked. */
  private async paymentAssertion(
    options: WalletAuthenticateBeginResponse,
    pinned: Uint8Array,
  ): Promise<WalletTransactionConfirmation> {
    const response = await this.stepUpAssertion(options, pinned, true);
    // wallet-api's answer names no end, so none is handed on: whether the confirmation still counts is its answer to the
    // submit.
    return { challengeId: options.challengeId, response };
  }

  /**
   * The passkey confirmation of Spark sends (wallet-api feature `transactionPasskeyConfirmation`), for
   * `SparkDeviceSession`'s `confirmTransaction`: the same ceremony as {@link transactionConfirmation} (the session's
   * passkey, pinned to `credentialId`, user verification, no PRF extension; the same for a PRF and a password session),
   * split in two so the prompt opens inside the confirming click. The gate fetches
   * `POST spark/send/:id/confirm/begin` before the user is asked and checks it before any ceremony
   * ({@link checkSparkSendConfirmationChallenge}): the answer must be of `kind` `passkey` (or name none), name this
   * send, and its challenge must be bound to exactly the send the device shows. 403 `WalletFeatureDisabled` answers
   * `undefined` (no passkey asked; wallet-api decides at the confirmation). The answer's `confirm()` contains no `await`
   * before `navigator.credentials.get` and checks the page's user activation (`PasskeyCeremonies.assert`). Without a
   * `credentialId` it is `credential-required` before anything is sent.
   */
  sparkSendConfirmer(token: string, credentialId: Uint8Array, now: () => number = Date.now): SparkTransactionConfirmer {
    requireCredential(credentialId);
    const pinned = new Uint8Array(credentialId);
    return async (send) => {
      const fetchedAt = now();
      let options: WalletSparkSendConfirmationBeginResponse;
      try {
        options = await this.deps.api.sparkConfirmSendBegin(send.id, token);
      } catch (error) {
        if (isWalletFeatureDisabled(error)) return undefined;
        throw error;
      }
      if (options.rpId !== undefined) this.checkRpId(options.rpId);
      const challenge = checkSparkSendConfirmationChallenge(options, send);
      const allowed = (options.allowCredentials ?? []).map((credential) => credential.id);
      if (allowed.length > 0 && !allowed.includes(base64UrlEncode(pinned))) {
        throw new WalletError('credential-mismatch', 'The passkey of this session cannot confirm for this account');
      }
      const expiresAt = fetchedAt + SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS;
      let used = false;
      return {
        expiresAt,
        confirm: (): Promise<WalletTransactionConfirmation> => {
          if (used) {
            return Promise.reject(new WalletError('passkey-challenge-used', 'A challenge opens one passkey prompt'));
          }
          used = true;
          if (now() >= expiresAt) {
            return Promise.reject(
              new WalletError('passkey-challenge-expired', 'The challenge of the passkey prompt has run out'),
            );
          }
          let ceremony: ReturnType<PasskeyCeremonies['assert']>;
          try {
            // No `await` before this call: it opens the prompt inside the click.
            ceremony = this.deps.ceremonies.assert({ challenge, credentialId: pinned, withoutPrf: true });
          } catch (error) {
            return Promise.reject(new PasskeyDeclinedError(error));
          }
          return ceremony.then(
            (assertion) => {
              wipeBytes(assertion.prfOutput, assertion.prfSecond);
              if (!equalBytes(assertion.credentialId, pinned)) {
                throw new PasskeyDeclinedError(
                  new WalletError(
                    'credential-mismatch',
                    'The authenticator returned a passkey this account cannot use',
                  ),
                );
              }
              return { challengeId: options.challengeId, response: assertion.assertion };
            },
            (error: unknown) => {
              throw new PasskeyDeclinedError(error);
            },
          );
        },
      };
    };
  }

  /** The 12 words behind a fresh local ceremony; wallet-api is not involved. */
  async exportMnemonic(credentialId?: Uint8Array): Promise<string[]> {
    const active = this.deps.cache?.list().filter((entry) => entry.state === 'active') ?? [];
    if (!credentialId && active.length > 1) {
      throw new WalletError('credential-ambiguous', 'Pass the passkey to export when several are stored');
    }
    const pinned = credentialId ?? (active.length === 1 ? base64UrlDecode(active[0].credentialId) : undefined);
    return (await this.exportLocally(pinned)).words;
  }

  /**
   * The emergency export of M-03 part A: the 12 words and this seed's first receive address, behind a fresh local
   * ceremony with a random challenge. Nothing here calls wallet-api, so it works without a wallet session and while
   * wallet-api is unreachable. Without `credentialId` the authenticator offers every passkey of this RP ID (the
   * cache may be empty or stale on this device).
   *
   * The seed check is the one of {@link exportMnemonic}: only the cache entry of the passkey that was used counts.
   * When that entry holds a seed check address and it does not belong to the derived seed, the export is a
   * `seed-mismatch` and no words are returned. Every passkey derives its own seed, so another passkey than the one a
   * wallet was opened with has no entry of its own: it is not refused (refusing it would lock the user out of the
   * words of a wallet never opened on this device), `seedChecked` is false and the caller shows `firstAddress`
   * (Bitcoin receive index 0 on {@link bitcoinNetwork}, `bc1q…` on PRD) so the user can compare it with the wallet's
   * receive address.
   */
  async exportRecovery(credentialId?: Uint8Array): Promise<RecoveryExport> {
    return this.exportLocally(credentialId);
  }

  // ----------------------------------------------------------------------------------------------------------

  /** One local export ceremony, optionally pinned to a passkey; the key ring is wiped before it returns. */
  private async exportLocally(pinned: Uint8Array | undefined): Promise<RecoveryExport> {
    const assertion = await this.deps.ceremonies.assert(pinned ? { credentialId: pinned } : {});
    if (!assertion.prfOutput) throw new WalletError('prf-unavailable', 'The passkey cannot derive the seed');
    if (pinned && !equalBytes(assertion.credentialId, pinned)) {
      wipeBytes(assertion.prfOutput, assertion.prfSecond);
      throw new WalletError('credential-mismatch', 'The authenticator returned a different passkey');
    }

    const keys = this.keysFromPrf(assertion.prfOutput);
    try {
      const id = base64UrlEncode(assertion.credentialId);
      const expected = this.deps.cache?.list().find((entry) => entry.credentialId === id)?.seedCheckAddress;
      if (expected && !this.matchesSeedCheck(keys, expected)) {
        throw new WalletError('seed-mismatch', 'The passkey does not match the stored wallet');
      }
      return {
        words: keys.mnemonic().split(' '),
        firstAddress: keys.bitcoinAddress(0, 0).address,
        seedChecked: Boolean(expected),
      };
    } finally {
      keys.wipe();
    }
  }

  /**
   * Whether the session's account keeps its seed under a password (`GET wallet/seed`). While wallet-api has the switch
   * `passwordWallet` off (403 `WalletFeatureDisabled`) or does not know the route yet (404), no account is a password
   * account. Every other failure stands.
   */
  private async passwordAccount(token: string): Promise<boolean> {
    try {
      return (await this.deps.api.walletSeed(token)).seedProtection === 'password';
    } catch (error) {
      if (isWalletFeatureDisabled(error) || (error instanceof ApiException && error.statusCode === 404)) return false;
      throw error;
    }
  }

  /**
   * `prompt` goes to {@link PasskeyCeremonies.assert} as it is. `withSlotKey`: ask for the second PRF output too (a
   * login that opens imported seeds).
   */
  private async authenticate(
    credentialId: Uint8Array | undefined,
    prompt: { continueCeremony?: true; withSlotKey?: true; withoutUserActivation?: true },
  ): Promise<{ session: WalletSessionResponse; assertion: SeedAssertion }> {
    const options = await this.deps.api.authenticateBegin(credentialId ? base64UrlEncode(credentialId) : undefined);
    if (options.rpId !== undefined) this.checkRpId(options.rpId);
    const assertion = await this.deps.ceremonies.assert({
      challenge: base64UrlDecode(options.challenge),
      credentialId,
      ...prompt,
    });
    if (credentialId && !equalBytes(assertion.credentialId, credentialId)) {
      wipeBytes(assertion.prfOutput, assertion.prfSecond);
      throw new WalletError('credential-mismatch', 'The authenticator returned a different passkey');
    }
    try {
      const session = await this.deps.api.authenticateFinish({
        challengeId: options.challengeId,
        response: assertion.assertion,
      });
      return { session, assertion };
    } catch (error) {
      wipeBytes(assertion.prfOutput, assertion.prfSecond);
      throw this.refusal(error, assertion.credentialId);
    }
  }

  /**
   * register/finish failed. Only a lost answer (network error / status 0, timeout 408, 5xx) or a 409
   * `PasskeyCredentialAlreadyRegistered` may mean the finish was stored: then the new credential logs in once.
   * Every other answer is a definitive refusal (e.g. 409 `CrossDeviceRegistration`): the new credential is
   * dropped and the error stands. If the login retry finds the credential unknown, it is dropped as well and the
   * original error stands.
   */
  private async recoverRegistration(
    error: unknown,
    created: CreatedSeedPasskey | CreatedPasswordPasskey,
    pending: PendingSeedPasskey,
  ): Promise<WalletSessionResponse> {
    if (!mayHaveBeenStored(error)) {
      await pending.abort();
      throw error;
    }
    try {
      // The retry only proves the stored credential; the keys come from the registration's own tap.
      const { session, assertion } = await this.authenticate(created.credentialId, { continueCeremony: true });
      wipeBytes(assertion.prfOutput);
      return session;
    } catch (retryError) {
      const unknown =
        retryError instanceof PasskeyRefusedError && retryError.refusal.code === 'PasskeyCredentialNotFound';
      if (unknown) {
        await pending.abort();
        throw error;
      }
      throw retryError;
    }
  }

  private async trySync(
    token: string,
    keys: KeyRing,
    families: WalletFamilies,
    stored: WalletAddress[],
    accountId: string,
  ): Promise<{ addresses: WalletAddress[]; addressSyncError?: unknown }> {
    const progress = [...stored];
    try {
      await this.upsertMissing(token, keys, families, progress, accountId);
      return { addresses: progress };
    } catch (addressSyncError) {
      // A failed upsert may still have been stored (lost answer): re-read the server state. If that fails too,
      // the list holds every upsert that was confirmed before the failure.
      try {
        const current = await this.deps.api.addresses(token);
        return { addresses: Array.isArray(current) ? current : progress, addressSyncError };
      } catch {
        return { addresses: progress, addressSyncError };
      }
    }
  }

  /** Upserts the missing addresses into `result` one by one, so a failure leaves the progress made so far. */
  private async upsertMissing(
    token: string,
    keys: KeyRing,
    enabled: WalletFamilies,
    result: WalletAddress[],
    accountId: string | undefined,
  ): Promise<void> {
    for (const wanted of this.localAddresses(keys, enabled)) {
      if (result.some((entry) => sameAddress(entry, wanted))) continue;
      const saved =
        wanted.chain === 'spark'
          ? await this.upsertSparkAddress(wanted, token, keys, accountId)
          : await this.deps.api.upsertAddress(wanted, token);
      const index = result.findIndex((entry) => entry.chain === wanted.chain);
      const record: WalletAddress =
        saved && typeof saved === 'object' && typeof saved.address === 'string'
          ? saved
          : { chain: wanted.chain, address: wanted.address };
      if (index >= 0) result[index] = record;
      else result.push(record);
    }
  }

  /**
   * Stores the Spark address with the proof that this device holds its identity key (wallet-api docs/spark-spike.md,
   * section 9): a challenge for this account and the purpose `address`, signed with the identity key of the key ring
   * (`signSparkIdentityProof`). Nothing of the Breez SDK is loaded for it and nothing but wallet-api is called. A
   * proof wallet-api refuses as invalid is repeated once with a fresh challenge. Every failure, also a missing
   * account id (`spark-account-missing`) or a challenge that is not this device's
   * (`spark-identity-challenge-invalid`), is the `addressSyncError` of the flow; the session stays valid.
   */
  private async upsertSparkAddress(
    wanted: WalletUpsertAddressRequest,
    token: string,
    keys: KeyRing,
    accountId: string | undefined,
  ): Promise<WalletAddress> {
    const { api } = this.deps;
    const identityPublicKey = bytesToHex(keys.sparkIdentity().publicKey);
    return withSparkIdentityProof(
      () =>
        proveSparkIdentity({
          api,
          token,
          accountId,
          identityPublicKey,
          purpose: 'address',
          sign: (message) => signSparkIdentityProof(keys, message),
        }),
      (proof) => api.upsertAddress({ ...wanted, ...proof }, token),
    );
  }

  private localAddresses(keys: KeyRing, families: WalletFamilies): WalletUpsertAddressRequest[] {
    const addresses: WalletUpsertAddressRequest[] = [];
    if (families.bitcoin) addresses.push({ chain: 'bitcoin', address: keys.bitcoinAddress(0, 0).address });
    if (families.evm) addresses.push({ chain: 'ethereum', address: keys.evm(0).address });
    if (families.spark) addresses.push({ chain: 'spark', address: this.sparkAddress(keys) });
    return addresses;
  }

  /**
   * A stored address that does not belong to this seed: a Bitcoin address that is not receive index 0 of the
   * network its prefix names (`bc1`/`tb1`/`bcrt1`, on any network, not only this wallet's), a Bitcoin address with
   * an unknown prefix or of a network this environment may not derive (both a hard mismatch), or another EVM
   * account 0 / Spark identity (a Spark address is compared on the network its prefix names, `spark1`/`sparkrt1`,
   * with the same two hard mismatches). Every family is checked, whether or not `wallet/config` enables it: a disabled
   * family's key is derived only for this comparison (and only when wallet-api holds an address of it), never
   * registered. Each key is derived at most once; a ring derived for another network is wiped afterwards.
   */
  private foreignAddress(stored: WalletAddress[], keys: KeyRing): WalletAddress | undefined {
    const bitcoin = new Map<BitcoinNetwork, string | undefined>();
    let evm: string | undefined;
    const spark = new Map<SparkNetwork, string | undefined>();
    return stored.find((entry) => {
      switch (entry.chain) {
        case 'bitcoin': {
          const network = bitcoinNetworkOf(entry.address);
          if (!network) return true;
          if (!bitcoin.has(network)) bitcoin.set(network, this.bitcoinReceive0(keys, network));
          const own = bitcoin.get(network);
          return own === undefined || entry.address !== own;
        }
        case 'ethereum':
          evm ??= keys.evm(0).address;
          return !seedCheck(evm, entry.address);
        case 'spark': {
          const network = sparkNetworkOfAddress(entry.address);
          if (!network) return true;
          if (!spark.has(network)) spark.set(network, this.sparkAddressOn(keys, network));
          const own = spark.get(network);
          return own === undefined || entry.address !== own;
        }
        default:
          return false;
      }
    });
  }

  /**
   * Bitcoin receive index 0 of this seed on `network` (`seedCheckBitcoinAddress`): a regtest address is compared in
   * every environment but PRD, so the regtest addresses DEV and STG accounts registered stay the seed's own. Undefined
   * when the network cannot be compared here (regtest on PRD).
   */
  private bitcoinReceive0(keys: KeyRing, network: BitcoinNetwork): string | undefined {
    return seedCheckBitcoinAddress(keys, network, this.deps.env);
  }

  /**
   * The seed check address of an enabled family, preferring Bitcoin receive index 0, then EVM account 0, then the
   * Spark identity on the network of the config. Undefined when no family is enabled.
   */
  private seedCheckAddress(keys: KeyRing, families: WalletFamilies): string | undefined {
    if (families.bitcoin) return keys.bitcoinAddress(0, 0).address;
    if (families.evm) return keys.evm(0).address;
    return families.spark ? this.sparkAddress(keys) : undefined;
  }

  /**
   * The cache holds Bitcoin receive index 0, EVM account 0 (`0x…`, also older entries) or the Spark identity
   * (`spark1…`, on regtest `sparkrt1…`), whichever family was enabled first; only that family is derived. A cached
   * Bitcoin or Spark address is compared on the network its prefix names (as in {@link foreignAddress}), also when
   * that is not the wallet's own network; an unknown prefix or a network that cannot be derived here does not match.
   */
  private matchesSeedCheck(keys: KeyRing, expected: string): boolean {
    if (/^0x/i.test(expected)) return seedCheck(keys.evm(0).address, expected);
    const sparkNetwork = sparkNetworkOfAddress(expected);
    if (sparkNetwork) {
      const own = this.sparkAddressOn(keys, sparkNetwork);
      return own !== undefined && expected === own;
    }
    const network = bitcoinNetworkOf(expected);
    if (!network) return false;
    const own = this.bitcoinReceive0(keys, network);
    return own !== undefined && expected === own;
  }

  private refusal(error: unknown, credentialId: Uint8Array): unknown {
    if (!(error instanceof ApiException)) return error;
    const code = error.code ?? error.message;
    if (error.statusCode === 401 && code === 'PasskeyCredentialRevoked') {
      this.deps.cache?.update(base64UrlEncode(credentialId), { state: 'revoked' });
    }
    if (
      (error.statusCode === 401 && code === 'PasskeyCredentialRevoked') ||
      (error.statusCode === 404 && code === 'PasskeyCredentialNotFound')
    ) {
      return new PasskeyRefusedError({ statusCode: error.statusCode, code, message: error.message });
    }
    return error;
  }

  /**
   * The slot key of the imported seeds from the second PRF output (wiped by the derivation); none without it. A second
   * output this device cannot use (not 32 bytes) leaves imports unavailable and never blocks the sign-in itself.
   */
  private async slotKeyOf(
    prfSecond: Uint8Array | undefined,
    walletAccountId: string,
    credentialId: Uint8Array,
  ): Promise<SlotKey | undefined> {
    if (!prfSecond) return undefined;
    try {
      return await deriveSlotKey({
        prfOutput: prfSecond,
        walletAccountId,
        credentialId: base64UrlEncode(credentialId),
      });
    } catch {
      wipeBytes(prfSecond);
      return undefined;
    }
  }

  /** The ring of a PRF output, on the wallet's Bitcoin network and `sparkNetwork` (already checked; default mainnet). */
  private keysFromPrf(prfOutput: Uint8Array, sparkNetwork?: SparkNetwork): KeyRing {
    return KeyRing.fromMnemonic(mnemonicFromPrfV1(prfOutput), {
      bitcoinNetwork: this.bitcoinNetwork,
      sparkNetwork,
      env: this.deps.env,
      regtestEnvs: this.deps.regtestEnvs,
    });
  }

  private cacheCredential(
    credentialId: Uint8Array,
    keys: KeyRing,
    families: WalletFamilies,
    backupEligible?: boolean,
  ): void {
    if (!this.deps.cache) return;
    const id = base64UrlEncode(credentialId);
    const existing = this.deps.cache.list().find((entry) => entry.credentialId === id);
    this.deps.cache.put({
      credentialId: id,
      rpId: this.deps.ceremonies.rpId,
      state: 'active',
      seedCheckAddress: this.seedCheckAddress(keys, families) ?? existing?.seedCheckAddress,
      backupEligible: backupEligible ?? existing?.backupEligible,
      createdAt: existing?.createdAt ?? Date.now(),
    });
  }

  private checkRpId(rpId: string): void {
    if (rpId !== this.deps.ceremonies.rpId) {
      throw new WalletError(
        'wrong-origin',
        `The server expects RP ID ${rpId}, this wallet uses ${this.deps.ceremonies.rpId}`,
      );
    }
  }

  private async confirmOrAbort(
    pending: PendingSeedPasskey,
    allowPassword: boolean,
  ): Promise<CreatedSeedPasskey | CreatedPasswordPasskey> {
    try {
      return allowPassword ? await pending.confirm({ allowPassword: true }) : await pending.confirm();
    } catch (error) {
      await pending.abort();
      throw error;
    }
  }
}

/** The families, the Spark network and, from a wallet-api that sends the table, the networks of one config load. */
interface LoadedConfig {
  families: WalletFamilies;
  /** As wallet-api sent it; absent on a server before the field. */
  sparkNetwork: unknown;
  networks?: WalletNetworkAvailability;
}

function normalizeFamilies(families: Partial<WalletFamilies> | undefined): WalletFamilies {
  return { bitcoin: families?.bitcoin === true, spark: families?.spark === true, evm: families?.evm === true };
}

/**
 * The families whose address of a ring on `bitcoinNetwork` may be registered: `families` as they are without a networks
 * table; with one, each family also needs the network of its address to be on (Bitcoin: the wallet-api network of
 * exactly `bitcoinNetwork`; EVM: any EVM network, the address is the same on all of them; Spark: `Spark` or
 * `Lightning`, which both use the Spark identity).
 */
function registrableFamilies(
  families: WalletFamilies,
  networks: WalletNetworkAvailability | undefined,
  bitcoinNetwork: BitcoinNetwork,
): WalletFamilies {
  if (!networks) return families;
  return {
    bitcoin: families.bitcoin && networks[WALLET_API_BITCOIN_BLOCKCHAINS[bitcoinNetwork]] === true,
    spark: families.spark && (networks.Spark === true || networks.Lightning === true),
    evm: families.evm && WALLET_EVM_NETWORK_IDS.some((id) => networks[id] === true),
  };
}

/**
 * Whether a failed register/finish may still have been stored: no answer at all (network error, status 0), a
 * timeout (408), a server error (5xx), or 409 `PasskeyCredentialAlreadyRegistered`. Any other answer, including
 * 409 `CrossDeviceRegistration`, is a definitive refusal.
 */
function mayHaveBeenStored(error: unknown): boolean {
  if (!(error instanceof ApiException)) return true;
  const status = error.statusCode;
  if (status === 0 || status === 408 || status >= 500) return true;
  return status === 409 && error.code === 'PasskeyCredentialAlreadyRegistered';
}

/** The domain of wallet-api's confirmation digest (`src/passkey/transaction-confirmation.ts` of DFXswiss/wallet-api). */
export const TRANSACTION_CONFIRMATION_DOMAIN = 'dfx-wallet-transaction-confirmation:v1';

/**
 * The last 32 bytes of the challenge of a transaction confirmation: SHA-256 of the UTF-8 text of the domain
 * `dfx-wallet-transaction-confirmation:v1`, the blockchain, the lower-case `prepareId` and the lower-case txid, joined
 * by `\n` (no trailing newline). The first 32 bytes of the challenge are random.
 */
export function transactionConfirmationDigest(payment: {
  blockchain: string;
  prepareId: string;
  txid: string;
}): Uint8Array {
  const text = [
    TRANSACTION_CONFIRMATION_DOMAIN,
    payment.blockchain,
    payment.prepareId.toLowerCase(),
    payment.txid.toLowerCase(),
  ].join('\n');
  return sha256(new TextEncoder().encode(text));
}

/** A passkey of the session is required to confirm: an unpinned ceremony would accept any passkey of the RP ID. */
function requireCredential(credentialId: Uint8Array | undefined): asserts credentialId is Uint8Array {
  if (!(credentialId instanceof Uint8Array) || credentialId.length === 0) {
    throw new WalletError('credential-required', 'A transaction is confirmed only with the passkey of the session');
  }
}

/**
 * Refuses a begin answer of another `kind` than `passkey` (absent counts as `passkey`), and one that does not bind its
 * challenge to exactly `payment`: the answer must name the same
 * `prepareId` and txid, and the challenge must be 32 random bytes followed by {@link transactionConfirmationDigest}.
 * Answers the 64 challenge bytes. Shared by the passkey confirmation (`expectedKind` `passkey`, the default) and the
 * one of an e-mail account (`password`): a begin answer of another `kind` is refused before a ceremony or a password
 * prompt; an answer without `kind` (a wallet-api before wallet-api#176) passes, and the e-mail confirmation then still
 * requires its `keyParameters`.
 */
export function checkConfirmationChallenge(
  options: { challenge: string; prepareId?: unknown; txid?: unknown; kind?: unknown },
  payment: { blockchain: string; prepareId: string; txid: string },
  expectedKind: 'passkey' | 'password' = 'passkey',
): Uint8Array {
  checkBegunPayment(options, payment.prepareId, expectedKind);
  if (typeof options.txid !== 'string' || options.txid.toLowerCase() !== payment.txid.toLowerCase()) {
    throw confirmationMismatch('The confirmation was begun for another transaction');
  }
  return boundChallenge(options.challenge, transactionConfirmationDigest(payment));
}

/**
 * {@link checkConfirmationChallenge} of an EVM payment, whose begin answer the caller has narrowed on its `kind`. The
 * answer names no transaction id (there is none before the signature), so the digest in the challenge alone binds it to
 * what is signed.
 */
export function checkEvmConfirmationChallenge(
  options: WalletEvmConfirmationBeginResponse,
  payment: ConfirmableEvmPayment,
): Uint8Array {
  checkBegunPrepareId(options.prepareId, payment.prepareId);
  return boundChallenge(options.challenge, evmConfirmationDigest(payment));
}

/** The answer to `confirm/begin` of a prepared EVM payment, read once. */
export function evmConfirmBeginAnswer(answer: WalletEvmConfirmationBeginResponse): WalletEvmConfirmationBeginResponse {
  if (!isObject(answer)) throw confirmationMismatch('The answer begins no confirmation');
  return reading(() => confirmBeginAnswer(answer));
}

/** The begin of a passkey confirmation; while wallet-api has the feature off, nothing is confirmed and nothing signed. */
async function begunConfirmation<T>(begin: () => Promise<T>): Promise<T> {
  try {
    return await begin();
  } catch (error) {
    if (!isWalletFeatureDisabled(error)) throw error;
    const message = "wallet-api's transaction confirmation is off: nothing is signed";
    throw new WalletError('confirmation-unavailable', message, { cause: error });
  }
}

function confirmationMismatch(message: string): WalletError {
  return new WalletError('confirmation-mismatch', message);
}

/** The refusal of a begin answer that is not of the kind this session confirms with. */
export function otherConfirmationKind(expected: 'passkey' | 'password'): WalletError {
  return confirmationMismatch(`The confirmation was begun for another kind than the ${expected}`);
}

/** The kind of a Bitcoin confirmation and the prepared payment it was begun for. */
function checkBegunPayment(
  options: { prepareId?: unknown; kind?: unknown },
  prepareId: string,
  expectedKind: 'passkey' | 'password',
): void {
  // The passkey confirmation (owner decision of 2026-12-15) confirms only kind `passkey`, the e-mail confirmation only
  // kind `password`; an answer without `kind` is an older wallet-api. Any other kind is refused before a ceremony.
  if (options.kind !== undefined && options.kind !== expectedKind) throw otherConfirmationKind(expectedKind);
  checkBegunPrepareId(options.prepareId, prepareId);
}

function checkBegunPrepareId(begun: unknown, prepareId: string): void {
  if (typeof begun !== 'string' || begun.toLowerCase() !== prepareId.toLowerCase()) {
    throw confirmationMismatch('The confirmation was begun for another prepared payment');
  }
}

/** The 64 bytes of a challenge: 32 random ones, then `digest`, which names the payment. */
function boundChallenge(text: string, digest: Uint8Array): Uint8Array {
  let challenge: Uint8Array;
  try {
    challenge = base64UrlDecode(text);
  } catch {
    throw confirmationMismatch('The confirmation challenge cannot be read');
  }
  if (challenge.length !== 64) throw confirmationMismatch('The confirmation challenge has not 64 bytes');
  if (!equalBytes(challenge.subarray(-32), digest)) {
    throw confirmationMismatch('The confirmation challenge is not bound to this payment');
  }
  return challenge;
}

function sameAddress(stored: WalletAddress, wanted: { chain: WalletChainId; address: string }): boolean {
  if (stored.chain !== wanted.chain || typeof stored.address !== 'string') return false;
  return wanted.chain === 'ethereum'
    ? stored.address.toLowerCase() === wanted.address.toLowerCase()
    : stored.address === wanted.address;
}
