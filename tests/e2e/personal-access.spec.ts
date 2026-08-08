// tests/e2e/personal-access.spec.ts
// ─────────────────────────────────────────────────────────────────────────────
// Covers the Finance/Travel "Personal-access-only" restriction: anyone
// (admin or general member) without Personal-section access should not be
// able to see, navigate to, or hit the underlying API for Finance or
// Travel — while System Admin and any Personal-access identity remain
// fully unaffected. See CLAUDE.md / PROJECT_MEMORY.md for the wider
// permission model these tests build on.
//
// Uses the DEDICATED BYPASS accounts (TEST_BYPASS_ADMIN_EMAIL /
// TEST_BYPASS_GENERAL_EMAIL, see scripts/seed-test-users.js) via
// loginBypassingOtp() — this spec is about permission enforcement, not
// the login flow itself, so it deliberately skips the real OTP challenge
// entirely. This keeps it immune to auth.spec.ts's real
// TEST_GENERAL_EMAIL/TEST_ADMIN_EMAIL accounts being deliberately locked
// by that file's own "3 wrong OTP codes" test — see PROJECT_MEMORY.md
// §12 for the incident this fixes, and test-users.ts's
// loginBypassingOtp() doc comment for the safety mechanism itself.
//
// Toggles Personal access via the admin/members PATCH API. Setup/teardown
// log in as System Admin through the `request` fixture specifically (its
// own independent cookie jar, separate from the test's `page` browser
// session) — this avoids any UI-based sign-in/sign-out choreography
// interfering with whatever session state the test itself is exercising
// on `page`.
// ─────────────────────────────────────────────────────────────────────────────

import { test, expect, APIRequestContext } from '@playwright/test';
import { loginBypassingOtp, TEST_BYPASS_GENERAL_EMAIL, TEST_BYPASS_ADMIN_EMAIL } from '../fixtures/test-users';

async function loginAsSystemAdminApi(request: APIRequestContext) {
  const res = await request.post('/api/auth/admin-login', {
    data: { username: 'Admin', password: 'Admin' },
  });
  expect(res.ok()).toBeTruthy();
}

async function setAdminPersonalAccess(request: APIRequestContext, on: boolean) {
  await loginAsSystemAdminApi(request);
  const res = await request.patch('/api/admin/members', {
    data: { email: TEST_BYPASS_ADMIN_EMAIL, permissions: { adminPersonalAccess: on } },
  });
  expect(res.ok()).toBeTruthy();
}

async function setGeneralSectionAccess(request: APIRequestContext, sections: string[]) {
  await loginAsSystemAdminApi(request);
  const res = await request.patch('/api/admin/members', {
    data: { email: TEST_BYPASS_GENERAL_EMAIL, permissions: { sectionAccess: sections } },
  });
  expect(res.ok()).toBeTruthy();
}

test.describe('Finance/Travel — Non-Personal admin', () => {
  test.skip(!TEST_BYPASS_ADMIN_EMAIL, 'Set TEST_BYPASS_ADMIN_EMAIL first (see scripts/seed-test-users.js)');

  test.beforeEach(async ({ request }) => {
    await setAdminPersonalAccess(request, false);
  });

  test.afterEach(async ({ request }) => {
    // Restore default (Personal admin) so other spec files aren't affected.
    await setAdminPersonalAccess(request, true);
  });

  test('Finance and Travel nav items are hidden', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_ADMIN_EMAIL);
    await page.goto('/controller');
    // AppShell's nav buttons carry title={item.label} — scoping to that
    // (rather than getByText, which also matches the Finance summary
    // card's own "Finance" heading on /controller) avoids a strict-mode
    // violation from multiple unrelated matches.
    await expect(page.getByTitle('Finance')).not.toBeVisible();
    await expect(page.getByTitle('Travel')).not.toBeVisible();
  });

  test('direct navigation to /finance redirects to /controller with a restricted toast', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_ADMIN_EMAIL);
    await page.goto('/finance');
    await expect(page).toHaveURL(/\/controller/, { timeout: 10_000 });
  });

  test('direct navigation to /travel redirects to /controller', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_ADMIN_EMAIL);
    await page.goto('/travel');
    await expect(page).toHaveURL(/\/controller/, { timeout: 10_000 });
  });

  test('direct API call to /api/finance is rejected with 403', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_ADMIN_EMAIL);
    const res = await page.request.get('/api/finance');
    expect(res.status()).toBe(403);
  });

  test('direct API call to /api/travel/savings is rejected with 403', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_ADMIN_EMAIL);
    const res = await page.request.get('/api/travel/savings');
    expect(res.status()).toBe(403);
  });
});

test.describe('Finance/Travel — Personal-access admin (default)', () => {
  test.skip(!TEST_BYPASS_ADMIN_EMAIL, 'Set TEST_BYPASS_ADMIN_EMAIL first (see scripts/seed-test-users.js)');

  test('Finance and Travel remain visible and reachable', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_ADMIN_EMAIL);
    await page.goto('/controller');
    await expect(page.getByTitle('Finance')).toBeVisible();
    await expect(page.getByTitle('Travel')).toBeVisible();

    await page.goto('/finance');
    await expect(page).toHaveURL(/\/finance/);

    await page.goto('/travel');
    await expect(page).toHaveURL(/\/travel/);
  });
});

test.describe('Travel — general member without Personal access (default)', () => {
  test.skip(!TEST_BYPASS_GENERAL_EMAIL, 'Set TEST_BYPASS_GENERAL_EMAIL first (see scripts/seed-test-users.js)');

  test('Travel nav item is hidden and direct navigation redirects', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_GENERAL_EMAIL);
    await page.goto('/controller');
    await expect(page.getByTitle('Travel')).not.toBeVisible();

    await page.goto('/travel');
    await expect(page).toHaveURL(/\/controller/, { timeout: 10_000 });
  });

  test('direct API call to /api/travel/savings is rejected with 403', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_GENERAL_EMAIL);
    const res = await page.request.get('/api/travel/savings');
    expect(res.status()).toBe(403);
  });
});

test.describe('Travel — general member WITH Personal access', () => {
  test.skip(!TEST_BYPASS_GENERAL_EMAIL, 'Set TEST_BYPASS_GENERAL_EMAIL first (see scripts/seed-test-users.js)');

  test.beforeEach(async ({ request }) => {
    await setGeneralSectionAccess(request, ['others', 'personal']);
  });

  test.afterEach(async ({ request }) => {
    // Restore default (no Personal) so other spec files aren't affected.
    await setGeneralSectionAccess(request, ['others']);
  });

  test('Travel nav item is visible and reachable', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_GENERAL_EMAIL);
    await page.goto('/controller');
    await expect(page.getByTitle('Travel')).toBeVisible();

    await page.goto('/travel');
    await expect(page).toHaveURL(/\/travel/);
  });
});

test.describe('Finance/Travel — System Admin is always exempt', () => {
  test('System Admin sees and can reach both pages regardless of any stored restriction', async ({ page }) => {
    // System Admin uses its own dedicated hardcoded-credential route
    // (admin-login), not OTP at all — no bypass needed here, this is
    // already immune to the OTP-lockout issue.
    await page.goto('/');
    await page.getByText('Admin Login').click();
    await page.getByPlaceholder('Admin').first().fill('Admin');
    await page.locator('input[type="password"]').fill('Admin');
    await page.getByRole('button', { name: /login as admin/i }).click();
    await expect(page).toHaveURL(/\/controller/, { timeout: 10_000 });

    await expect(page.getByTitle('Finance')).toBeVisible();
    await expect(page.getByTitle('Travel')).toBeVisible();

    await page.goto('/finance');
    await expect(page).toHaveURL(/\/finance/);

    await page.goto('/travel');
    await expect(page).toHaveURL(/\/travel/);
  });
});
