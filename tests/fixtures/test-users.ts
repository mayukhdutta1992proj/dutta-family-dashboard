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

// ─────────────────────────────────────────────────────────────────────────────
// OTP-BYPASS login — for any spec that is NOT testing the login flow
// itself (permission/authorization/page-behavior specs). Calls the
// secret-gated /api/auth/test-login route directly (see that file's
// header comment for why it's safe), skipping the real OTP challenge and
// its persistent 3-attempt lockout entirely. This is what keeps
// unrelated specs immune to another spec (auth.spec.ts's "3 wrong OTP
// codes locks further attempts" test) locking the real
// TEST_GENERAL_EMAIL/TEST_ADMIN_EMAIL accounts out from under them — see
// PROJECT_MEMORY.md §12 for the full incident this fixes.
//
// ONLY use loginAsTestUser (the real OTP flow) in auth.spec.ts itself,
// where testing that exact flow is the point. Every other spec that just
// needs "a logged-in general member" or "a logged-in non-Personal admin"
// etc. should prefer this instead — it's also meaningfully faster, since
// it skips the OTP round-trip and Firestore polling entirely.
// ─────────────────────────────────────────────────────────────────────────────
export async function loginBypassingOtp(page: Page, email: string) {
  const secret = process.env.TEST_LOGIN_SECRET;
  if (!secret) {
    throw new Error(
      'TEST_LOGIN_SECRET is not set — required for loginBypassingOtp(). Add it to .env.test (see .env.test.example).'
    );
  }
  const res = await page.request.post('/api/auth/test-login', {
    headers: { 'X-Test-Login-Secret': secret },
    data: { email },
  });
  if (!res.ok()) {
    throw new Error(`loginBypassingOtp() failed for ${email}: ${res.status()} ${await res.text()}`);
  }
  const { user } = await res.json();

  // The server-side httpOnly session cookie alone is NOT sufficient —
  // AuthContext.tsx's client-side `user` state is driven entirely by
  // localStorage['adminSession'], normally populated by setAdminSession()
  // right after a successful login API response (see app/page.tsx). This
  // route never goes through that client code path, so without writing
  // localStorage here too, AppShell's mount effect would see `user ===
  // null` and bounce straight back to the login page despite the cookie
  // being genuinely valid — this was a real bug caught while building
  // this helper, not a hypothetical. Land on the (always-accessible,
  // unauthenticated) login page FIRST to get a same-origin context for
  // localStorage — going straight to /controller risks AppShell's own
  // redirect firing before this write happens.
  await page.goto('/');
  await page.evaluate((u) => {
    localStorage.setItem('adminSession', JSON.stringify(u));
  }, user);
  await page.goto('/controller');
  await expect(page).toHaveURL(/\/controller/, { timeout: 10_000 });
}

export const TEST_GENERAL_EMAIL = process.env.TEST_GENERAL_EMAIL || '';
export const TEST_ADMIN_EMAIL = process.env.TEST_ADMIN_EMAIL || '';
export const TEST_BYPASS_GENERAL_EMAIL = process.env.TEST_BYPASS_GENERAL_EMAIL || '';
export const TEST_BYPASS_ADMIN_EMAIL = process.env.TEST_BYPASS_ADMIN_EMAIL || '';

if (!TEST_GENERAL_EMAIL || !TEST_ADMIN_EMAIL) {
  console.warn(
    '⚠️  TEST_GENERAL_EMAIL / TEST_ADMIN_EMAIL not set. ' +
    'Run scripts/seed-test-users.js and add both to .env.test (or your shell env) before running tests.'
  );
}
if (!TEST_BYPASS_GENERAL_EMAIL || !TEST_BYPASS_ADMIN_EMAIL || !process.env.TEST_LOGIN_SECRET) {
  console.warn(
    '⚠️  TEST_BYPASS_GENERAL_EMAIL / TEST_BYPASS_ADMIN_EMAIL / TEST_LOGIN_SECRET not set. ' +
    'loginBypassingOtp() will not work until scripts/seed-test-users.js has been run and .env.test updated.'
  );
}
