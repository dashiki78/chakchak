import { defineConfig, devices } from '@playwright/test';

/**
 * 브라우저 E2E. 실제 API·DB·저장소가 떠 있어야 한다 (docker compose up, pnpm db:seed).
 * 개발 서버가 이미 떠 있으면 재사용하고, 없으면 `pnpm dev`를 띄운다.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: 'tests/e2e/.results',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'pnpm dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 60_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
