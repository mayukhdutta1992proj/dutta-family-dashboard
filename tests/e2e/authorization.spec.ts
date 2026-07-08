// tests/e2e/authorization.spec.ts
import { test, expect } from '@playwright/test';
import { loginAsTestUser, loginAsSystemAdmin, TEST_GENERAL_EMAIL } from '../fixtures/test-users';

test.describe('Role-based access', () => {
  test('general member cannot reach /finance directly', async ({ page }) => {
    test.skip(!TEST_GENERAL_EMAIL, 'Set TEST_GENERAL_EMAIL first');
    await loginAsTestUser(page, TEST_GENERAL_EMAIL);
    await page.goto('/finance');
    await expect(page).not.toHaveURL(/\/finance/);
  });

  test('general member cannot reach /members directly', async ({ page }) => {
    test.skip(!TEST_GENERAL_EMAIL, 'Set TEST_GENERAL_EMAIL first');
    await loginAsTestUser(page, TEST_GENERAL_EMAIL);
    await page.goto('/members');
    await expect(page).not.toHaveURL(/\/members/);
  });

  test('Finance tab and Budget Rule are entirely absent from the UI for a general member', async ({ page }) => {
    test.skip(!TEST_GENERAL_EMAIL, 'Set TEST_GENERAL_EMAIL first');
    await loginAsTestUser(page, TEST_GENERAL_EMAIL);
    await page.goto('/controller');
    await expect(page.getByText('Finance', { exact: true })).not.toBeVisible();
    await expect(page.getByText(/budget rule/i)).not.toBeVisible();
  });

  test('admin can reach /finance and /members', async ({ page }) => {
    await loginAsSystemAdmin(page);
    await page.goto('/finance');
    await expect(page).toHaveURL(/\/finance/);
    await page.goto('/members');
    await expect(page).toHaveURL(/\/members/);
  });

  test('direct API call to delete a document without a session is rejected', async ({ request }) => {
    const res = await request.delete('/api/family-docs', {
      data: { docId: 'irrelevant-id-should-never-reach-firestore' },
    });
    // Now correctly distinguishes "not authenticated at all" (401) from
    // "authenticated but lacks permission" (403) — previously both cases
    // returned 403 uniformly via isAdminRequest.
    expect(res.status()).toBe(401);
  });

  test('direct API call to remove a member without admin role is rejected', async ({ page }) => {
    test.skip(!TEST_GENERAL_EMAIL, 'Set TEST_GENERAL_EMAIL first');
    await loginAsTestUser(page, TEST_GENERAL_EMAIL);
    const res = await page.request.delete('/api/admin/members', {
      data: { email: 'someone@example.com' },
    });
    expect(res.status()).toBe(403);
  });
});
