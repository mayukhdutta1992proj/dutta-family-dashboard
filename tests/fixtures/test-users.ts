// tests/fixtures/test-users.ts
// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers for logging in during tests. Since we can't read a real
// email inbox for free, OTP codes are read directly from Firestore via the
// Admin SDK — the same credentials the app itself uses.
// ─────────────────────────────────────────────────────────────────────────────

import { Page, expect } from '@playwright/test';
import * as admin from 'firebase-admin';

let initialized = false;

function getAdminDb() {
  if (!initialized) {
    const privateKey = (process.env.FIREBASE_ADMIN_PRIVATE_KEY || '').replace(/\\n/g, '\n');
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
        clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
        privateKey,
      }),
    });
    initialized = true;
  }
  return admin.firestore();
}

/**
 * Polls Firestore for the OTP code just sent to this email. Retries for
 * up to ~10s since there's a brief moment between "code sent" and the
 * Firestore write completing.
 */
export async function getOtpCodeForEmail(email: string): Promise<string> {
  const db = getAdminDb();
  const ref = db.collection('otp_codes').doc(email.toLowerCase());

  for (let attempt = 0; attempt < 20; attempt++) {
    const snap = await ref.get();
    if (snap.exists && snap.data()?.code) {
      return snap.data()!.code as string;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`No OTP code found for ${email} after 10s — was it actually sent?`);
}

/** Logs in via the OTP flow, reading the code from Firestore automatically. */
export async function loginAsTestUser(page: Page, email: string) {
  await page.goto('/');
  await page.getByText('Login with Email Code').click();
  await page.getByPlaceholder(/gmail|email/i).fill(email);
  await page.getByRole('button', { name: /send code/i }).click();

  const code = await getOtpCodeForEmail(email);

  await page.getByPlaceholder('123456').fill(code);
  await page.getByRole('button', { name: /verify.*login/i }).click();
  await expect(page).toHaveURL(/\/controller/, { timeout: 10_000 });
}

/** Logs in via the hardcoded Admin/Admin fallback account. */
export async function loginAsSystemAdmin(page: Page, username = 'Admin', password = 'Admin') {
  await page.goto('/');
  await page.getByText('Admin Login').click();
  await page.getByPlaceholder('Admin').first().fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: /login as admin/i }).click();
  await expect(page).toHaveURL(/\/controller/, { timeout: 10_000 });
}

/** Signs out via the AppShell header button, whatever page you're on. */
export async function signOut(page: Page) {
  await page.getByText('Sign out').click();
  await expect(page).toHaveURL('/', { timeout: 10_000 });
}

export const TEST_GENERAL_EMAIL = process.env.TEST_GENERAL_EMAIL || '';
export const TEST_ADMIN_EMAIL = process.env.TEST_ADMIN_EMAIL || '';

if (!TEST_GENERAL_EMAIL || !TEST_ADMIN_EMAIL) {
  console.warn(
    '⚠️  TEST_GENERAL_EMAIL / TEST_ADMIN_EMAIL not set. ' +
    'Run scripts/seed-test-users.js and add both to .env.test (or your shell env) before running tests.'
  );
}
