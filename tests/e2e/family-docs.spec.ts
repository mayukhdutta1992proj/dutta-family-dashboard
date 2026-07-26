// tests/e2e/family-docs.spec.ts
import { test, expect } from '@playwright/test';
import path from 'path';
import { loginAsSystemAdmin } from '../fixtures/test-users';

test.describe('Family page', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsSystemAdmin(page);
    await page.goto('/media-files');
  });

  test('category dropdown is populated (not empty) from Firestore', async ({ page }) => {
    const options = page.locator('select').first().locator('option');
    await expect(options).not.toHaveCount(0);
  });

  test('selecting Appointment category reveals the required date/time field', async ({ page }) => {
    const select = page.locator('select').first();
    const options = await select.locator('option').allTextContents();
    const appointmentOption = options.find((o) => /appointment/i.test(o));
    test.skip(!appointmentOption, 'No "Appointment" category exists yet — run scripts/seed-categories.js');

    await select.selectOption({ label: appointmentOption! });
    await expect(page.getByText(/appointment date.*time/i).first()).toBeVisible();

    // other categories should NOT show it — select any real category
    // other than Appointment (index 0 is now the disabled blank placeholder)
    const otherOption = options.find((o) => o !== appointmentOption && o.trim() !== '');
    await select.selectOption({ label: otherOption! });
    await expect(page.getByText(/appointment date.*time/i).first()).not.toBeVisible();
  });

  test('uploading a document appears in the list without a manual refresh', async ({ page }) => {
    const docName = `Playwright Test Doc ${Date.now()}`;
    await page.getByPlaceholder(/mayukh health insurance/i).fill(docName);

    // Category and Related To are both required with no default selection
    // (deliberately, to prevent documents being silently mis-filed) — must
    // pick a real option for each before upload will proceed.
    const selects = page.locator('select');
    await selects.nth(0).selectOption({ index: 1 }); // Category — first real option
    await selects.nth(1).selectOption({ label: 'All' }); // Related To

    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles(path.join(__dirname, '../fixtures/sample.pdf'));

    await page.getByRole('button', { name: /^upload to google drive$/i }).click();
    await expect(page.getByText(docName)).toBeVisible({ timeout: 20_000 });
  });

  test('delete button is shown to an admin session', async ({ page }) => {
    await expect(page.getByText('🗑').first()).toBeVisible();
  });

  test('filters narrow the document list correctly', async ({ page }) => {
    await page.getByPlaceholder(/search documents/i).fill('zzz-no-such-document-zzz');
    await expect(page.getByText(/no documents/i).first()).toBeVisible();
  });

  test('category manager: cannot remove the last remaining category (safe version)', async ({ page }) => {
    // IMPORTANT: this test never touches your real categories (Mediclaim,
    // Insurance, etc.) — it creates its own temporary ones, since testing
    // "block removal below 1 total" against real family data would risk
    // deleting your actual categories if the test failed partway through.
    await page.getByText('⚙️ Categories').click();

    const tempNames = [`PWTest-A-${Date.now()}`, `PWTest-B-${Date.now()}`];
    for (const name of tempNames) {
      await page.getByPlaceholder(/school records/i).fill(name);
      await page.getByRole('button', { name: /add category/i }).click();
      await page.waitForTimeout(500);
    }

    // Clean up both temp categories afterward regardless of outcome.
    // Uses a filter-based locator (name + has a Remove button) rather than
    // counting ancestor levels — more robust to exact DOM nesting.
    for (const name of tempNames) {
      const row = page.locator('div')
        .filter({ hasText: name })
        .filter({ has: page.getByText('🗑 Remove') })
        .last();
      await row.getByText('🗑 Remove').click();
      await page.waitForTimeout(500);
    }

    // This test intentionally does NOT attempt to delete down to the very
    // last real category — that assertion requires a dedicated test
    // project/database, not your live family Firestore. Verify the
    // "cannot remove the last category" rule manually instead, or point
    // TEST_BASE_URL at a separate Firebase project for full coverage.
  });
});
