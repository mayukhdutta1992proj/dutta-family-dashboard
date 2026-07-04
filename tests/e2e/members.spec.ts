// tests/e2e/members.spec.ts
import { test, expect } from '@playwright/test';
import { loginAsSystemAdmin } from '../fixtures/test-users';

test.describe('Members page', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsSystemAdmin(page);
    await page.goto('/members');
  });

  const testEmail = `playwright.member.${Date.now()}@example.com`;

  test('adding a member with valid details succeeds', async ({ page }) => {
    await page.getByText('+ Add New Member').click();
    await page.getByPlaceholder(/e\.g\. rina/i).fill('PlaywrightTemp');
    await page.getByPlaceholder(/rina@gmail\.com/i).fill(testEmail);
    await page.getByRole('button', { name: /^add member$/i }).click();
    await expect(page.getByText(testEmail)).toBeVisible({ timeout: 10_000 });
  });

  test('adding a duplicate email is rejected', async ({ page }) => {
    await page.getByText('+ Add New Member').click();
    await page.getByPlaceholder(/e\.g\. rina/i).fill('PlaywrightTemp2');
    await page.getByPlaceholder(/rina@gmail\.com/i).fill(testEmail); // same as above
    await page.getByRole('button', { name: /^add member$/i }).click();
    await expect(page.getByText(/already a member/i).first()).toBeVisible();
  });

  test('removing a member succeeds and disappears from the list', async ({ page }) => {
    page.on('dialog', (d) => d.accept());
    const row = page.getByText(testEmail).locator('../../..');
    await row.getByTitle(/remove member/i).click();
    await expect(page.getByText(testEmail)).not.toBeVisible({ timeout: 10_000 });
  });

  test('cannot remove the last remaining admin', async ({ page }) => {
    page.on('dialog', (d) => d.accept());
    const adminRows = page.locator('text=🛡️').locator('..');
    const adminCount = await adminRows.count();
    if (adminCount === 1) {
      const removeBtn = adminRows.first().locator('..').getByTitle(/remove member/i);
      await removeBtn.click();
      await expect(page.getByText(/cannot remove the last admin/i).first()).toBeVisible();
    } else {
      test.skip(true, 'More than one admin exists — this specific guard is not exercised');
    }
  });
});
