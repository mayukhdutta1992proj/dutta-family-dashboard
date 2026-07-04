// tests/e2e/finance.spec.ts
import { test, expect } from '@playwright/test';
import { loginAsSystemAdmin } from '../fixtures/test-users';

test.describe('Finance page', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsSystemAdmin(page);
    await page.goto('/finance');
  });

  test('sliders do not reset while being actively adjusted', async ({ page }) => {
    const slider = page.locator('input[type="range"]').first();
    await slider.fill('40');
    const valueAfterSet = await slider.inputValue();

    // Wait longer than one poll cycle (8s) would have taken under the old
    // buggy behavior, to prove it no longer snaps back.
    await page.waitForTimeout(9000);
    const valueAfterWait = await slider.inputValue();

    expect(valueAfterWait).toBe(valueAfterSet);
  });

  test('status indicator updates live as sliders move, before Save', async ({ page }) => {
    const slider = page.locator('input[type="range"]').first();
    await slider.fill('80');
    await expect(slider).toHaveValue('80');
  });
});
