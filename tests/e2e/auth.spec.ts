// tests/e2e/auth.spec.ts
import { test, expect } from '@playwright/test';
import { loginAsTestUser, loginAsSystemAdmin, signOut, TEST_GENERAL_EMAIL } from '../fixtures/test-users';

test.describe('Authentication', () => {
  test('unauthenticated visit to a protected route redirects to login', async ({ page }) => {
    await page.goto('/controller');
    await expect(page).toHaveURL(/reason=unauthenticated/);
  });

  test('Admin login with correct credentials reaches the dashboard', async ({ page }) => {
    await loginAsSystemAdmin(page);
    await expect(page.getByText(/welcome/i).first()).toBeVisible();
  });

  test('Admin login with wrong password shows an error, no session created', async ({ page }) => {
    await page.goto('/');
    await page.getByText('Admin Login').click();
    await page.getByPlaceholder('Admin').first().fill('Admin');
    await page.locator('input[type="password"]').fill('wrong-password');
    await page.getByRole('button', { name: /login as admin/i }).click();
    await expect(page.getByText(/invalid username or password/i).first()).toBeVisible();
    await expect(page).toHaveURL('/');
  });

  test('unregistered email is rejected without confirming its status', async ({ page }) => {
    await page.goto('/');
    await page.getByText('Login with Email Code').click();
    await page.getByPlaceholder(/gmail|email/i).fill('definitely-not-a-real-family-member@example.com');
    await page.getByRole('button', { name: /send code/i }).click();
    await expect(page.getByText(/not authorised/i).first()).toBeVisible();
  });

  test('OTP login with a correct code reaches the dashboard', async ({ page }) => {
    test.skip(!TEST_GENERAL_EMAIL, 'Set TEST_GENERAL_EMAIL — run scripts/seed-test-users.js first');
    await loginAsTestUser(page, TEST_GENERAL_EMAIL);
    await expect(page.getByText(/welcome/i).first()).toBeVisible();
  });

  test('3 wrong OTP codes locks further attempts', async ({ page }) => {
    test.skip(!TEST_GENERAL_EMAIL, 'Set TEST_GENERAL_EMAIL — run scripts/seed-test-users.js first');
    await page.goto('/');
    await page.getByText('Login with Email Code').click();
    await page.getByPlaceholder(/gmail|email/i).fill(TEST_GENERAL_EMAIL);
    await page.getByRole('button', { name: /send code/i }).click();
    await page.getByPlaceholder('123456').waitFor();

    for (let i = 0; i < 3; i++) {
      await page.getByPlaceholder('123456').fill('000000');
      await page.getByRole('button', { name: /verify.*login/i }).click();
      await page.waitForTimeout(500);
    }
    await expect(page.getByText(/too many attempts/i).first()).toBeVisible();
  });

  test('already-logged-in session shows Welcome back, not a silent redirect', async ({ page }) => {
    await loginAsSystemAdmin(page);
    await page.goto('/');
    await expect(page.getByText(/welcome back/i).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /continue as/i })).toBeVisible();
    await expect(page.getByText(/sign out.*switch account/i).first()).toBeVisible();
  });

  test('sign out fully clears the session — protected route becomes inaccessible again', async ({ page }) => {
    await loginAsSystemAdmin(page);
    await signOut(page);
    await page.goto('/controller');
    await expect(page).toHaveURL(/reason=unauthenticated/);
  });
});
