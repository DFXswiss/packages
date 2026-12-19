// EXPERIMENTAL Waystone live harness: the end-to-end spec on real services and a real browser (README.md). It runs
// only from run-live.sh, which copies this directory into its own checkout of DFXswiss/app as e2e-stack/waystone-live/,
// so that the app's passkey fixtures below are imported from that checkout, not copied.
//
// Path under test: the app's passkey wallet -> /wallet/waystone, live section (wallet-api switch waystoneRegtest) ->
// WaystoneLiveWallet (keys in the tab only) -> front-api -> wallet-api live routes -> sync service -> the patched node
// (generateblock) -> waystone.info. Every case writes its evidence (JSON and screenshots) to WAYSTONE_EVIDENCE_DIR.
import {
  expect,
  request as playwrightRequest,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
  type Route,
} from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { installPrfAuthenticator, loginWallet, openWallet, registerWallet } from '../specs/fixtures/passkey-wallet';
import {
  API_ORIGIN,
  APP_ORIGIN,
  EXPECT,
  EXPLORER_ORIGIN,
  heightOfStatus,
  KEY_TYPES,
  LIVE_BASE,
  LIVE_FEE_SATS,
  P2MR_REGTEST_ADDRESS,
  ROUTES,
  satsOfBalance,
  TXID,
  UI,
  WALLET_API_ORIGIN,
} from './lib/contract.mjs';
import { createEvidence } from './lib/evidence.mjs';
import { tamperSubmitBody } from './lib/tamper.mjs';

const CONTROL = process.env.WAYSTONE_LIVE_CONTROL ?? '';
const EVIDENCE_DIR = process.env.WAYSTONE_EVIDENCE_DIR ?? '';
const KEY_TYPE = process.env.WAYSTONE_LIVE_KEY_TYPE ?? 'secp521r1';
const NO_EXPLORER = process.env.WAYSTONE_LIVE_NO_EXPLORER === '1';
const AMOUNT_SATS = Number(process.env.WAYSTONE_LIVE_AMOUNT_SATS ?? '100000');
// @dfx.swiss/waystone as built by run-live.sh (dist), for the tampered signature only.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const waystone = require(process.env.WAYSTONE_DIST ?? '@dfx.swiss/waystone');

if (!CONTROL || !EVIDENCE_DIR) throw new Error('run this spec through run-live.sh test (WAYSTONE_LIVE_CONTROL)');
if (!KEY_TYPES.includes(KEY_TYPE)) throw new Error(`unknown key type ${KEY_TYPE}`);

const evidence = createEvidence(join(EVIDENCE_DIR, 'live.json'), {
  keyType: KEY_TYPE,
  amountSats: AMOUNT_SATS,
  commits: JSON.parse(process.env.WAYSTONE_LIVE_COMMITS ?? '{}'),
  origins: { app: APP_ORIGIN, api: API_ORIGIN, explorer: EXPLORER_ORIGIN },
});

/** run-live.sh control commands: node stop|start, sync stop|start, switch on|off, vanilla on|off. */
function control(...args: string[]): void {
  execFileSync('bash', [CONTROL, ...args], {
    env: { ...process.env, WAYSTONE_HARNESS: '1' },
    stdio: 'inherit',
    timeout: 10 * 60_000,
  });
}

type Answer = { status: number; body: { code?: string; retryAfter?: number } & Record<string, unknown> };
type Captured = { url: string; body: unknown };
const captured: Partial<Record<keyof typeof ROUTES, Captured>> = {};
let auth: Record<string, string> = {};

/**
 * Keeps the headers that carry wallet A's session (from any wallet-api request with a session) and the newest request
 * of each live route.
 */
async function capture(request: Request): Promise<void> {
  const path = new URL(request.url()).pathname;
  if (!path.startsWith('/v1/wallet/')) return;
  const headers = await request.allHeaders();
  if (headers.authorization) {
    auth = Object.fromEntries(
      Object.entries(headers).filter(
        ([name]) => name === 'authorization' || name === 'cookie' || name.startsWith('x-'),
      ),
    );
  }
  if (!path.startsWith(LIVE_BASE)) return;
  const route = (Object.keys(ROUTES) as (keyof typeof ROUTES)[]).find((name) => ROUTES[name] === path);
  if (route && request.method() === 'POST') captured[route] = { url: request.url(), body: request.postDataJSON() };
}

let contextA: BrowserContext;
let contextB: BrowserContext;
let a: Page; // wallet A: faucet, payments, negative cases
let b: Page; // wallet B: the second own P2MR address the payment goes to

async function shot(name: string, target: Page = a): Promise<string> {
  const path = join(EVIDENCE_DIR, `${name}.png`);
  await target.screenshot({ path, fullPage: true });
  return path;
}

/** One API call with the session of wallet A, as the app sends it, straight to front-api. */
async function api(
  route: string,
  body?: unknown,
  method = 'POST',
): Promise<Answer & { headers: Record<string, string> }> {
  const response = await a.request.fetch(`${API_ORIGIN}${route}`, {
    method,
    headers: { ...auth, 'content-type': 'application/json' },
    data: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  let parsed: Answer['body'] = { text };
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON: kept as text
  }
  return { status: response.status(), body: parsed, headers: response.headers() };
}

const section = (page: Page) => page.getByTestId(UI.section);
const part = (page: Page, testId: string) => section(page).getByTestId(testId);
const paymentRow = (page: Page, paymentId: string): Locator =>
  section(page).locator(`[data-testid="${UI.payment}"][data-id="${paymentId}"]`);

async function balance(page: Page): Promise<number> {
  return satsOfBalance(await part(page, UI.balance).textContent()) ?? 0;
}

/** Registers a new passkey wallet in the app; its desk is open. */
async function newWallet(page: Page, name: string): Promise<void> {
  await openWallet(page);
  await registerWallet(page, name);
}

/** Opens the live section of /wallet/waystone through Settings, chooses the key type and returns the address. */
async function openLiveWallet(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: UI.settingsEntry }).click();
  await expect(section(page)).toBeVisible({ timeout: 60_000 });
  await section(page).locator(UI.keyType(KEY_TYPE)).check();
  await expect(part(page, UI.address)).toHaveText(P2MR_REGTEST_ADDRESS, { timeout: 120_000 });
  return ((await part(page, UI.address).textContent()) ?? '').trim();
}

/** Sends from wallet A in the UI and returns the answer of its submit (paymentId, txid, status). */
async function send(
  destination: string,
  amountSats = AMOUNT_SATS,
): Promise<{ status: number; body: Record<string, string> }> {
  const answer = a.waitForResponse((response) => new URL(response.url()).pathname === ROUTES.submit, {
    timeout: 120_000,
  });
  await part(a, UI.destination).fill(destination);
  await part(a, UI.amount).fill(String(amountSats));
  await part(a, UI.send).click();
  const response = await answer;
  return { status: response.status(), body: await response.json() };
}

async function waitPayment(paymentId: string, status: string, timeout: number): Promise<Locator> {
  const row = paymentRow(a, paymentId);
  await expect(row).toHaveAttribute('data-status', status, { timeout });
  return row;
}

async function confirmedPayment(row: Locator): Promise<{ txid: string; blockHash: string; height: number }> {
  const payment = {
    txid: ((await row.getByTestId(UI.paymentTxid).textContent()) ?? '').trim(),
    blockHash: ((await row.getByTestId(UI.paymentBlockHash).textContent()) ?? '').trim(),
    height: heightOfStatus(await row.getByTestId(UI.paymentStatus).textContent()) ?? 0,
  };
  expect(payment.txid).toMatch(TXID);
  expect(payment.blockHash).toMatch(TXID);
  expect(payment.height).toBeGreaterThan(0);
  return payment;
}

/** Runs one case; its evidence is written whether it passes or fails. */
async function evidenceCase(name: string, body: (facts: Record<string, unknown>) => Promise<void>): Promise<void> {
  const facts: Record<string, unknown> = {};
  try {
    await body(facts);
    evidence.record(name, facts, true);
  } catch (error) {
    evidence.record(name, { ...facts, error: String(error) }, false);
    await shot(`${name}-failure`).catch(() => undefined);
    throw error;
  }
}

let ownAddress = '';
let secondAddress = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser }) => {
  contextA = await browser.newContext();
  contextB = await browser.newContext();
  a = await contextA.newPage();
  b = await contextB.newPage();
  await installPrfAuthenticator(a);
  await installPrfAuthenticator(b);
  a.on('request', (request) => void capture(request));
});

test.afterAll(async () => {
  evidence.finish();
  await contextA?.close();
  await contextB?.close();
});

test('no anonymous funding: the live faucet needs a session (401) and a registered address (409)', async () => {
  await evidenceCase('anonymous-funding-refused', async (facts) => {
    // No session at all, and a forged one: directly at wallet-api and through front-api, from a context without cookies.
    const anonymous = await playwrightRequest.newContext();
    try {
      const statuses: Record<string, number> = {};
      for (const origin of [WALLET_API_ORIGIN, API_ORIGIN]) {
        for (const [name, headers] of [
          ['no session', {}],
          ['forged bearer', { authorization: 'Bearer not-a-wallet-session' }],
        ] as [string, Record<string, string>][]) {
          const response = await anonymous.post(`${origin}${ROUTES.faucet}`, {
            headers: { 'content-type': 'application/json', ...headers },
            data: '{}',
          });
          statuses[`${origin} ${name}`] = response.status();
        }
      }
      facts.anonymous = statuses;
      expect(
        Object.values(statuses).every((status) => status === EXPECT.anonymous.status),
        JSON.stringify(statuses),
      ).toBe(true);
    } finally {
      await anonymous.dispose();
    }
    // A passkey session, but no live address registered yet: 409.
    await newWallet(a, 'Waystone live A');
    await expect.poll(() => auth.authorization ?? '', { timeout: 60_000 }).toMatch(/^Bearer /);
    const missing = await api(ROUTES.faucet);
    Object.assign(facts, { status: missing.status, code: missing.body.code });
    expect(missing.status).toBe(EXPECT.addressMissing.status);
    expect(missing.body.code).toBe(EXPECT.addressMissing.code);
  });
});

test('two passkey wallets, the live section, P2MR receive addresses, the faucet and a balance', async () => {
  await evidenceCase('receive-and-faucet', async (facts) => {
    ownAddress = await openLiveWallet(a);
    facts.screenshotAddress = await shot('01-receive-address');
    await newWallet(b, 'Waystone live B');
    secondAddress = await openLiveWallet(b);
    expect(secondAddress).not.toBe(ownAddress);
    Object.assign(facts, { keyType: KEY_TYPE, address: ownAddress, secondAddress });

    await part(a, UI.faucet).click();
    const request = section(a).getByTestId(UI.faucetRequest).first();
    await expect(request).toHaveAttribute('data-status', 'paid', { timeout: 180_000 });
    await expect.poll(() => balance(a), { timeout: 120_000 }).toBeGreaterThan(AMOUNT_SATS + LIVE_FEE_SATS);
    facts.faucet = {
      txid: (await request.getByTestId(`${UI.faucetRequest}-txid`).textContent())?.trim(),
      blockHash: (await request.getByTestId(`${UI.faucetRequest}-block-hash`).textContent())?.trim(),
    };
    facts.balanceSats = await balance(a);
    facts.screenshotFunded = await shot('02-funded');
  });
});

test('tampered signature: the patched node rejects the block by consensus', async () => {
  await evidenceCase('tampered-signature', async (facts) => {
    await a.route(
      `**${ROUTES.submit}`,
      async (route: Route) => {
        const tampered = tamperSubmitBody(route.request().postDataJSON(), waystone);
        facts.path = tampered.path;
        await route.continue({ postData: JSON.stringify(tampered.body) });
      },
      { times: 1 },
    );
    const submitted = await send(secondAddress);
    Object.assign(facts, {
      submitStatus: submitted.status,
      paymentId: submitted.body.paymentId,
      txid: submitted.body.txid,
    });
    expect(submitted.status).toBe(200);
    const row = await waitPayment(submitted.body.paymentId, 'rejected', 180_000);
    const reason = ((await row.getByTestId(UI.paymentReason).textContent()) ?? '').trim();
    facts.status = 'rejected';
    facts.reason = reason;
    expect(reason).toMatch(EXPECT.consensusReason);
    facts.screenshot = await shot('03-tampered-rejected');
  });
});

test('payment to the second own P2MR address is confirmed, and waystone.info shows the same tx and block', async () => {
  await evidenceCase('confirmed-payment', async (facts) => {
    const before = await balance(b);
    const submitted = await send(secondAddress);
    expect(submitted.status).toBe(200);
    const row = await waitPayment(submitted.body.paymentId, 'confirmed', 240_000);
    const payment = await confirmedPayment(row);
    expect(payment.txid).toBe(submitted.body.txid);
    Object.assign(facts, payment, {
      status: 'confirmed',
      from: ownAddress,
      to: secondAddress,
      paymentId: submitted.body.paymentId,
    });
    facts.screenshotWallet = await shot('04-confirmed');
    facts.validSubmit = captured.submit?.body;

    // The app's own explorer links, then the explorer's API and pages.
    const txLink = await row.getByTestId(UI.paymentTxLink).getAttribute('href');
    const blockLink = await row.getByTestId(UI.paymentBlockLink).getAttribute('href');
    expect(txLink).toBe(`${EXPLORER_ORIGIN}/tx/${payment.txid}`);
    expect(blockLink).toBe(`${EXPLORER_ORIGIN}/block/${payment.blockHash}`);
    const explorer = await contextA.newPage();
    try {
      if (NO_EXPLORER) {
        // `up --no-explorer`: the explorer does not run; its checks are not made, and the evidence says so.
        facts.explorer = 'not checked: up --no-explorer (the explorer did not run)';
      } else {
        const tx = await (await explorer.request.get(`${EXPLORER_ORIGIN}/api/tx/${payment.txid}`)).json();
        expect(tx.txid).toBe(payment.txid);
        expect(tx.status).toMatchObject({
          confirmed: true,
          block_hash: payment.blockHash,
          block_height: payment.height,
        });
        expect(
          tx.vout.some((out: { scriptpubkey_address?: string }) => out.scriptpubkey_address === secondAddress),
        ).toBe(true);
        // The pages may shorten long ids in the middle; the API above compares them in full.
        await explorer.goto(txLink as string);
        await expect(explorer.locator('body')).toContainText(payment.txid.slice(0, 8), { timeout: 60_000 });
        await expect(explorer.locator('body')).toContainText(/confirmation/i);
        facts.screenshotExplorerTx = await shot('05-explorer-tx', explorer);

        const block = await (await explorer.request.get(`${EXPLORER_ORIGIN}/api/block/${payment.blockHash}`)).json();
        expect(block).toMatchObject({ id: payment.blockHash, height: payment.height });
        const txids = await (
          await explorer.request.get(`${EXPLORER_ORIGIN}/api/block/${payment.blockHash}/txids`)
        ).json();
        expect(txids).toContain(payment.txid);
        const tip = Number(await (await explorer.request.get(`${EXPLORER_ORIGIN}/api/blocks/tip/height`)).text());
        facts.explorer = { confirmations: tip - payment.height + 1, blockTxCount: block.tx_count, tip };
        await explorer.goto(blockLink as string);
        // The block page shows "Block <height>", the hash shortened to its head and tail ("407085...06b8d22") and the
        // full txids of its transactions.
        const body = explorer.locator('body');
        await expect(body).toContainText(new RegExp(`Block\\s*${payment.height}`), { timeout: 60_000 });
        await expect(body).toContainText(payment.blockHash.slice(0, 6));
        await expect(body).toContainText(payment.blockHash.slice(-6));
        await expect(body).toContainText(payment.txid);
        facts.screenshotExplorerBlock = await shot('06-explorer-block', explorer);
      }
    } finally {
      await explorer.close();
    }

    // Wallet B sees the coins at its address.
    await expect.poll(() => balance(b), { timeout: 120_000 }).toBeGreaterThanOrEqual(before + AMOUNT_SATS);
    facts.secondWalletBalanceSats = await balance(b);
    facts.screenshotSecondWallet = await shot('07-second-wallet', b);
  });
});

test('replay of a submitted payment is refused with 409', async () => {
  await evidenceCase('replay-submit', async (facts) => {
    expect(captured.submit, 'the confirmed payment was submitted').toBeDefined();
    const replay = await api(ROUTES.submit, captured.submit?.body);
    Object.assign(facts, { status: replay.status, code: replay.body.code });
    expect(replay.status).toBe(EXPECT.replay.status);
    expect(replay.body.code).toBe(EXPECT.replay.code);
  });
});

test('double spend: a second payment over the coins of a prepared one is refused with 409', async () => {
  await evidenceCase('double-spend-lock', async (facts) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      void a.route(
        `**${ROUTES.submit}`,
        async (route: Route) => {
          resolve();
          await new Promise<void>((done) => (release = done));
          await route.continue();
        },
        { times: 1 },
      );
    });
    const sending = send(secondAddress);
    await held; // the payment is prepared (its coins are locked) and its submit is held
    let second: Answer;
    try {
      // Every coin of the account is needed for this amount, so it can only be paid with the locked ones.
      const account = await api(ROUTES.account, undefined, 'GET');
      const total = Number(account.body.balanceSats);
      facts.balanceSats = total;
      second = await api(ROUTES.prepare, { destination: ownAddress, amountSats: total - LIVE_FEE_SATS });
    } finally {
      release();
    }
    Object.assign(facts, { status: second.status, code: second.body.code });
    expect(second.status).toBe(EXPECT.doubleSpend.status);
    expect(second.body.code).toBe(EXPECT.doubleSpend.code);
    const submitted = await sending;
    const row = await waitPayment(submitted.body.paymentId, 'confirmed', 240_000);
    facts.firstPayment = await confirmedPayment(row);
  });
});

test('network failure: a payment stays queued while the node is down and confirms after its restart', async () => {
  await evidenceCase('node-outage', async (facts) => {
    // wallet-api takes a payment only while the sync service saw the node within the last minute; the sync service is
    // stopped for the moment of the submit, so the payment is queued before the node goes down.
    control('sync', 'stop');
    let nodeStopped = false;
    try {
      const submitted = await send(secondAddress);
      expect(submitted.status).toBe(200);
      facts.paymentId = submitted.body.paymentId;
      control('node', 'stop');
      nodeStopped = true;
      control('sync', 'start');
      await expect(part(a, UI.nodeUnavailable)).toBeVisible({ timeout: 90_000 });
      await a.waitForTimeout(20_000);
      await expect(paymentRow(a, submitted.body.paymentId)).toHaveAttribute('data-status', 'queued');
      facts.queuedWhileDown = '20s and more';
      facts.screenshotQueued = await shot('08-queued-node-down');
    } finally {
      if (nodeStopped) control('node', 'start');
      else control('sync', 'start');
    }
    const row = await waitPayment(facts.paymentId as string, 'confirmed', 300_000);
    Object.assign(facts, await confirmedPayment(row), { status: 'confirmed' });
    facts.screenshotConfirmed = await shot('09-confirmed-after-restart');
  });
});

test('not a patched node: wallet-api answers 503 while the sync service relays to a vanilla node', async () => {
  await evidenceCase('vanilla-node-503', async (facts) => {
    control('vanilla', 'on');
    try {
      await expect
        .poll(async () => (await api(ROUTES.address, captured.address?.body)).status, {
          timeout: 180_000,
          intervals: [5_000],
        })
        .toBe(EXPECT.notPatched.status);
      const answer = await api(ROUTES.address, captured.address?.body);
      Object.assign(facts, { status: answer.status, code: answer.body.code });
      expect(answer.body.code).toBe(EXPECT.notPatched.code);
      const node = (await api(ROUTES.account, undefined, 'GET')).body.node;
      facts.nodeState = node;
      await expect(part(a, UI.nodeUnavailable)).toBeVisible({ timeout: 60_000 });
      facts.screenshot = await shot('10-vanilla-node');
    } finally {
      control('vanilla', 'off');
    }
    await expect
      .poll(async () => (await api(ROUTES.address, captured.address?.body)).status, {
        timeout: 180_000,
        intervals: [5_000],
      })
      .toBe(200);
  });
});

test('switch off: the live routes answer 403 and the section is gone', async () => {
  await evidenceCase('switch-off', async (facts) => {
    control('switch', 'off');
    try {
      await expect
        .poll(async () => (await api(ROUTES.account, undefined, 'GET')).status, {
          timeout: 180_000,
          intervals: [5_000],
        })
        .toBe(EXPECT.switchOff.status);
      const answer = await api(ROUTES.address, captured.address?.body);
      Object.assign(facts, { status: answer.status, code: answer.body.code });
      expect(answer.status).toBe(EXPECT.switchOff.status);
      expect(answer.body.code).toBe(EXPECT.switchOff.code);
      await a.goto(`${APP_ORIGIN}/wallet?lang=en`);
      const login = a.getByText('Log in with your passkey');
      await expect(login.or(a.getByRole('button', { name: 'Settings' }))).toBeVisible({ timeout: 60_000 });
      if (await login.isVisible()) await loginWallet(a);
      await a.getByRole('button', { name: 'Settings' }).click();
      await expect(a.getByRole('dialog', { name: 'Settings' })).toBeVisible();
      await expect(a.getByRole('button', { name: UI.settingsEntry })).toHaveCount(0);
      facts.screenshotSettings = await shot('11-switch-off-settings');
      await a.goto(`${APP_ORIGIN}/wallet/waystone?lang=en`);
      await a.waitForLoadState('networkidle');
      await expect(section(a)).toHaveCount(0);
      facts.screenshotPage = await shot('12-switch-off-page');
    } finally {
      control('switch', 'on');
    }
  });
});

test('faucet limit: further faucet calls of the account end with 429', async () => {
  await evidenceCase('faucet-limit', async (facts) => {
    await expect
      .poll(async () => (await api(ROUTES.account, undefined, 'GET')).status, { timeout: 180_000, intervals: [5_000] })
      .toBe(200);
    const statuses: number[] = [];
    let last = await api(ROUTES.faucet);
    statuses.push(last.status);
    while (last.status !== EXPECT.faucetLimit.status && statuses.length < 5) {
      last = await api(ROUTES.faucet);
      statuses.push(last.status);
    }
    Object.assign(facts, {
      status: last.status,
      code: last.body.code,
      calls: statuses,
      retryAfter: last.body.retryAfter,
    });
    expect(last.status).toBe(EXPECT.faucetLimit.status);
    expect(last.body.code).toBe(EXPECT.faucetLimit.code);
  });
});
