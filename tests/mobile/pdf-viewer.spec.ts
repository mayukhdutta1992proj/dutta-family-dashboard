// tests/mobile/pdf-viewer.spec.ts
// ─────────────────────────────────────────────────────────────────────────────
// Runs under both the mobile-webkit (real WebKit engine, iPhone viewport —
// the closest free approximation to iOS Safari) and mobile-chromium
// (Android viewport) Playwright projects (see playwright.config.ts).
//
// Asserts the PDF viewer canvas (src/components/media/DocumentViewerModal.tsx)
// actually renders visible page content, not just that it exists — a blank
// canvas with correct dimensions would otherwise pass a naive visibility
// check. See PROJECT_MEMORY.md §7/§12 for the iOS canvas-memory history this
// guards against.
// ─────────────────────────────────────────────────────────────────────────────
import { test, expect } from '@playwright/test';
import { loginAsTestUser, TEST_ADMIN_EMAIL } from '../fixtures/test-users';

test('PDF canvas renders actual content, not blank', async ({ page }, testInfo) => {
  const consoleErrors: string[] = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (err) => consoleErrors.push('pageerror: ' + err.message));

  await loginAsTestUser(page, TEST_ADMIN_EMAIL);
  await page.goto('/media-files');

  // View an existing PDF already in the library rather than uploading a
  // fresh one — sidesteps an unrelated Google Drive upload hang in this
  // environment and gets straight to testing the viewer itself.
  const pdfCard = page.locator('div', { hasText: 'PDF' }).filter({ has: page.getByText(/view/i) }).first();
  await pdfCard.getByText(/view/i).first().click();

  const canvas = page.locator('canvas');
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1500); // let the render finish

  const pixelData = await canvas.evaluate((el: HTMLCanvasElement) => {
    const ctx = el.getContext('2d');
    if (!ctx || el.width === 0 || el.height === 0) return { width: el.width, height: el.height, nonWhitePixels: -1 };
    const data = ctx.getImageData(0, 0, el.width, el.height).data;
    let nonWhitePixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (!(data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255) && data[i + 3] !== 0) nonWhitePixels++;
    }
    return { width: el.width, height: el.height, nonWhitePixels };
  });

  console.log(`[${testInfo.project.name}] canvas ${pixelData.width}x${pixelData.height}, non-white pixels: ${pixelData.nonWhitePixels}`);
  if (consoleErrors.length) console.log(`[${testInfo.project.name}] console errors:`, consoleErrors);

  expect(pixelData.width).toBeGreaterThan(0);
  expect(pixelData.height).toBeGreaterThan(0);
  expect(pixelData.nonWhitePixels, `Canvas appears blank. Console errors: ${JSON.stringify(consoleErrors)}`).toBeGreaterThan(100);
});
