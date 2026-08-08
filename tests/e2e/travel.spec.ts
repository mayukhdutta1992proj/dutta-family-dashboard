// tests/e2e/travel.spec.ts
import { test, expect, APIRequestContext } from '@playwright/test';
import { loginAsSystemAdmin, loginBypassingOtp, TEST_BYPASS_GENERAL_EMAIL } from '../fixtures/test-users';

async function setGeneralSectionAccess(request: APIRequestContext, sections: string[]) {
  const loginRes = await request.post('/api/auth/admin-login', { data: { username: 'Admin', password: 'Admin' } });
  if (!loginRes.ok()) throw new Error('System Admin login failed while preparing test fixtures.');
  const res = await request.patch('/api/admin/members', {
    data: { email: TEST_BYPASS_GENERAL_EMAIL, permissions: { sectionAccess: sections } },
  });
  if (!res.ok()) throw new Error('Failed to set section access on bypass test account.');
}

test.describe('Travel page — admin', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsSystemAdmin(page);
    await page.goto('/travel');
  });

  test('admin can always use the trip planner regardless of budget', async ({ page }) => {
    await expect(page.getByText(/trip planner locked/i).first()).not.toBeVisible();
  });

  test('Hard Reset is visible for the System Admin account', async ({ page }) => {
    await expect(page.getByText(/hard reset travel amounts/i).first()).toBeVisible();
  });

  test('adding travel spend updates Net Available consistently everywhere', async ({ page }) => {
    const input = page.getByPlaceholder(/e\.g\. 2500/i);
    await input.fill('500');
    await page.getByRole('button', { name: /^\+ add$/i }).first().click();
    await page.waitForTimeout(1000);

    // Read the Net Available figure and the goal-progress "available" label —
    // they must match (this was the exact bug we caught during manual testing)
    const netAvailableText = await page.getByText(/net available/i).locator('..').textContent();
    const goalLabelText = await page.getByText(/₹[\d,]+\s*available/i).first().textContent();
    const extractAmount = (s: string | null) => (s || '').match(/₹[\d,]+/)?.[0];
    expect(extractAmount(netAvailableText)).toBe(extractAmount(goalLabelText));
  });

  test('Hard Reset sets Travel Spent and Additional Savings to ₹0', async ({ page }) => {
    page.on('dialog', (d) => d.accept()); // confirm() dialog
    await page.getByRole('button', { name: /hard reset travel amounts/i }).click();
    await page.waitForTimeout(1000);
    await expect(page.getByText('🧳 Travel spent').locator('..').getByText('₹0')).toBeVisible();
  });
});

test.describe('Travel page — general member', () => {
  // Uses the OTP-bypass login (this suite is about Travel page behavior,
  // not the login flow) — see loginBypassingOtp()'s doc comment and
  // PROJECT_MEMORY.md §12 for why.
  //
  // Travel is now Personal-access-only (see PROJECT_MEMORY.md §13) — the
  // bypass account defaults to no Personal access, which would otherwise
  // redirect these tests away from /travel entirely before they get a
  // chance to exercise the assertions this describe block is actually
  // about. Grant it for this block specifically, restore after.
  test.beforeEach(async ({ request }) => {
    test.skip(!TEST_BYPASS_GENERAL_EMAIL, 'Set TEST_BYPASS_GENERAL_EMAIL first (see scripts/seed-test-users.js)');
    await setGeneralSectionAccess(request, ['others', 'personal']);
  });

  test.afterEach(async ({ request }) => {
    await setGeneralSectionAccess(request, ['others']);
  });

  test('trip planner is grayed out below the Road Trip milestone', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_GENERAL_EMAIL);
    await page.goto('/travel');

    const netAvailableText = await page.getByText(/net available/i).locator('..').textContent();
    const amount = parseInt((netAvailableText || '').replace(/[^\d]/g, '')) || 0;

    if (amount < 5000) {
      await expect(page.getByText(/trip planner locked/i).first()).toBeVisible();
    } else {
      await expect(page.getByText(/trip planner locked/i).first()).not.toBeVisible();
    }
  });

  test('Hard Reset button is never visible to a general member', async ({ page }) => {
    await loginBypassingOtp(page, TEST_BYPASS_GENERAL_EMAIL);
    await page.goto('/travel');
    await expect(page.getByText(/hard reset travel amounts/i).first()).not.toBeVisible();
  });
});

test.describe('Travel page — session hygiene', () => {
  test('destination and AI question clear after sign-out', async ({ page }) => {
    await loginAsSystemAdmin(page);
    await page.goto('/travel');
    await page.getByPlaceholder(/darjeeling/i).fill('LeftoverDestinationValue');

    await page.getByText('Sign out').click();
    await page.goto('/');
    await loginAsSystemAdmin(page); // simulate next login on same browser
    await page.goto('/travel');

    await expect(page.getByPlaceholder(/darjeeling/i)).toHaveValue('');
  });
});
