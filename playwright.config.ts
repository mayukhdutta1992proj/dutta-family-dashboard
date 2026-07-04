// playwright.config.ts
import { defineConfig, devices } from '@playwright/test';
import dotenv from 'dotenv';
import path from 'path';

// Load .env.test into process.env for the TEST RUNNER itself.
// Next.js automatically loads .env.local for the app, but Playwright is a
// separate process and needs this explicitly — without it, every test
// gated behind TEST_GENERAL_EMAIL / TEST_ADMIN_EMAIL / CRON_SECRET will
// silently skip even when .env.test is correctly filled in.
dotenv.config({ path: path.resolve(__dirname, '.env.test') });

export default defineConfig({
  testDir: './tests',
  fullyParallel: false, // many tests share Firestore state — safer sequential for now
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: [['html', { open: 'never' }], ['list']],

  use: {
    baseURL: process.env.TEST_BASE_URL || 'http://localhost:3000',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },

  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],

  // Automatically starts the Next.js dev server before tests, if not
  // already running (won't double-start if you already have `npm run dev`
  // open in another terminal — it detects the port).
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:3000',
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
