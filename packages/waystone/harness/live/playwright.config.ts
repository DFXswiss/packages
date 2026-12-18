// EXPERIMENTAL Waystone live harness: the Playwright configuration of waystone-live.spec.ts. run-live.sh copies this
// directory into the harness's own checkout of DFXswiss/app (e2e-stack/waystone-live/) and runs it with the app's own
// Playwright install, so that the spec imports the app's passkey fixtures from the same checkout (one @playwright/test).
import { defineConfig, devices } from '@playwright/test';

const evidence = process.env.WAYSTONE_EVIDENCE_DIR ?? '/tmp/waystone-live-evidence';
// A Chromium already on the machine (run-live.sh names it), else the one of the app's Playwright.
const chromium = process.env.WAYSTONE_LIVE_CHROMIUM;

export default defineConfig({
  testDir: '.',
  testMatch: /waystone-live\.spec\.ts$/,
  // One serial chain of cases on one page; the node and wallet-api restarts of the negative cases take minutes.
  timeout: 15 * 60_000,
  expect: { timeout: 30_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: `${evidence}/playwright-report.json` }]],
  outputDir: `${evidence}/playwright-output`,
  use: {
    ...devices['Desktop Chrome'],
    // The full Chromium in the new headless mode: no separate headless shell is needed (--no-shell).
    ...(chromium ? { launchOptions: { executablePath: chromium, args: ['--headless=new'] } } : { channel: 'chromium' }),
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
