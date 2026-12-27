import { readFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { defineConfig, devices } from '@playwright/test';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from './packages/shared/src/protocol.ts';

/**
 * Whether the stack runs a production build (`./scripts/dev.sh e2e-production`, and CI). Tests
 * tagged @development need the development server and are left out there.
 */
const production = process.env.THROW_STACK === 'production';
const developmentTests = /@development/;

/**
 * Targets this worktree's running stack (`./scripts/dev.sh up`). Set
 * E2E_BASE_URL to test another deployment; production deployments need
 * AUTH_RATE_LIMIT=false because the tests sign up many users quickly.
 */
function worktreeUrl() {
  try {
    const port = readFileSync('.env.worktree', 'utf8').match(/^THROW_PORT=(\d+)$/m)?.[1];
    return port ? `http://localhost:${port}` : undefined;
  } catch {
    return undefined;
  }
}

const baseURL = process.env.E2E_BASE_URL ?? worktreeUrl();
if (!baseURL) {
  throw new Error('No stack to test. Run ./scripts/dev.sh up, or set E2E_BASE_URL.');
}

// Tests tagged @api only call the server and never open a page, so one run covers every
// layout.
const apiTests = /@api/;

const desktop = devices['Desktop Chrome'];
const android = devices['Pixel 7'];
const grepInvert = production ? [apiTests, developmentTests] : apiTests;

export function workerCount(env: NodeJS.ProcessEnv, logicalCpus: number, memoryBytes: number) {
  if (env.CI) return 2;
  if (env.E2E_WORKERS !== undefined) {
    const workers = Number(env.E2E_WORKERS);
    if (!/^[1-9]\d*$/.test(env.E2E_WORKERS) || !Number.isSafeInteger(workers)) {
      throw new Error('E2E_WORKERS must be a positive integer.');
    }
    return workers;
  }
  return logicalCpus >= 12 && memoryBytes >= 24 * 1024 ** 3 ? 4 : 2;
}

export default defineConfig({
  testDir: './e2e',
  workers: workerCount(process.env, cpus().length, totalmem()),
  // A busy machine stretches a passing test well past its usual time. The limit only has
  // to catch a test that hangs.
  timeout: 60_000,
  // Recording a trace slows every test by about a fifth, so only the rerun of a failed
  // test records one. A test that passes the second time is reported as flaky, and fails
  // the run in CI, where no other work competes for the machine.
  retries: 1,
  failOnFlakyTests: !!process.env.CI,
  // Include each test's duration in CI logs even when a shard is interrupted.
  reporter: process.env.CI ? 'list' : undefined,
  use: {
    baseURL,
    // A click on something that never appears should fail well before the test's own limit.
    actionTimeout: 20_000,
    trace: 'on-first-retry',
    // The first failure has no trace, so keep a picture of where it stopped.
    screenshot: 'only-on-failure',
    extraHTTPHeaders: { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) },
    ...(production && {
      // The stack makes its own certificate. A service worker also needs one that the browser takes.
      ignoreHTTPSErrors: true,
      launchOptions: { args: ['--ignore-certificate-errors'] },
      // Each test would install it, and download the whole app a second time.
      serviceWorkers: 'block' as const,
    }),
  },
  projects: [
    { name: 'desktop', grepInvert, use: desktop },
    { name: 'android', grepInvert, use: android },
    { name: 'api', grep: apiTests },
    // In CI, a development stack beside the production one runs the tests that need it. They have
    // names of their own, so that a failed one is repeated on the stack it failed on.
    ...(production && process.env.E2E_DEVELOPMENT_URL
      ? Object.entries({ desktop, android }).map(([name, device]) => ({
          name: `${name}-development`,
          grep: developmentTests,
          use: { ...device, baseURL: process.env.E2E_DEVELOPMENT_URL },
        }))
      : []),
    // Opt in for affected cases without adding another browser to every local or CI run.
    ...(process.env.E2E_FIREFOX === '1'
      ? [
          {
            name: 'firefox',
            grepInvert,
            use: {
              ...devices['Desktop Firefox'],
              launchOptions: {
                // The local store asks for persistent storage on load. Chromium answers that
                // silently; Firefox opens a permission panel over the top of the page, which
                // takes the mouse there, so a hover under it leaves the page at once.
                firefoxUserPrefs: {
                  'dom.storageManager.prompt.testing': true,
                  'dom.storageManager.prompt.testing.allow': false,
                },
              },
            },
          },
        ]
      : []),
  ],
});
