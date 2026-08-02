// tests/mobile/offline-relaunch.spec.ts
// ─────────────────────────────────────────────────────────────────────────────
// Verifies the app-shell service worker (public/sw.js) actually lets the app
// cold-launch with zero network — log in and browse once while online (so the
// shell + an offline-flagged document get cached), then go fully offline and
// reload, landing on the home page and navigating to Media/Files to view a
// document already marked available offline.
//
// Reloads the SAME page rather than opening a new one to go offline — in this
// environment, Playwright/Chromium's setOffline() reliably applies to an
// already-open page (confirmed via a raw fetch() sanity check), but does not
// reliably apply to a page created via context.newPage() AFTER setOffline()
// was called, which hangs indefinitely rather than failing fast. That's a
// tooling quirk in offline-emulation-for-freshly-created-targets, not
// something to work around in the app itself.
//
// Waits for real caching via the Cache Storage API directly, not the "Make
// available offline" button's label — that label's "not cached yet" state
// only ever renders when BOTH offline AND uncached, so checking it while
// still online (as any pre-offline wait must) never reflects real state.
// ─────────────────────────────────────────────────────────────────────────────
import { test, expect } from '@playwright/test';
import { loginAsTestUser, TEST_ADMIN_EMAIL } from '../fixtures/test-users';

const TARGET_DOC_NAME = 'Mayukh_Pan';

test('app relaunches offline and shows an offline-flagged document', async ({ page, context }) => {
  await loginAsTestUser(page, TEST_ADMIN_EMAIL);

  await page.goto('/controller');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.goto('/media-files');
  await page.evaluate(() => navigator.serviceWorker.ready);

  // Revisit once more now that the service worker is definitely active and
  // controlling fetches — its very first activation, on the page load that
  // registers it, cannot intercept that same page load's own requests.
  await page.goto('/controller');
  await page.goto('/media-files');

  await page.getByPlaceholder(/search documents/i).fill(TARGET_DOC_NAME);
  const docCard = page.locator('div', { hasText: TARGET_DOC_NAME }).last();
  await expect(docCard).toBeVisible({ timeout: 10_000 });

  if (!(await docCard.getByText(/^offline$/i).isVisible().catch(() => false))) {
    await docCard.getByText(/make available offline/i).click();
  }

  // Poll the actual Cache Storage entry, not the button label.
  await expect(async () => {
    const cached = await page.evaluate(async () => {
      const cache = await caches.open('dutta-offline-docs-v1');
      const keys = await cache.keys();
      return keys.length > 0;
    });
    expect(cached).toBe(true);
  }).toPass({ timeout: 30_000 });

  await context.setOffline(true);
  const rawFetchBlocked = await page.evaluate(async () => {
    try { await fetch('/controller', { cache: 'no-store' }); return false; }
    catch { return true; }
  });
  expect(rawFetchBlocked, 'setOffline() did not actually block network access').toBe(true);

  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  await page.goto('/controller', { waitUntil: 'load' });
  await expect(page.getByText(/good (morning|afternoon|evening)/i), `Home page failed to render offline. Console errors: ${JSON.stringify(consoleErrors)}`).toBeVisible({ timeout: 10_000 });

  await page.goto('/media-files', { waitUntil: 'load' });
  await expect(page.getByText('Media/Files'), `Media/Files failed to render offline. Console errors: ${JSON.stringify(consoleErrors)}`).toBeVisible({ timeout: 10_000 });

  await page.getByPlaceholder(/search documents/i).fill(TARGET_DOC_NAME);
  const offlineDocCard = page.locator('div', { hasText: TARGET_DOC_NAME }).last();
  await expect(offlineDocCard, `Target document not found offline. Console errors: ${JSON.stringify(consoleErrors)}`).toBeVisible({ timeout: 10_000 });

  await offlineDocCard.getByText(/view/i).first().click();

  const canvasOrImg = page.locator('canvas, img[alt]:not([alt=""])').first();
  await expect(canvasOrImg, `Offline document failed to render. Console errors: ${JSON.stringify(consoleErrors)}`).toBeVisible({ timeout: 10_000 });

  await context.setOffline(false);
});
