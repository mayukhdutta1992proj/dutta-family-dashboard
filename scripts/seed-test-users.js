#!/usr/bin/env node
// scripts/seed-test-users.js
// ─────────────────────────────────────────────────────────────────────────────
// Creates dedicated TEST accounts for automated Playwright testing.
// These must be separate from your real family members' emails — every
// test run requests OTP codes and can trigger real notification emails.
//
// You'll need TWO real, free Gmail addresses you control (Brevo needs to
// successfully accept the send — tests read the OTP code directly from
// Firestore, so you never actually need to open these inboxes).
//
// Also seeds two BYPASS accounts (no real email needed — they never go
// through the OTP flow at all, only the secret-gated /api/auth/test-login
// route, see that file's header comment). These exist specifically so
// permission/authorization/page-behavior specs don't have to touch the
// real OTP flow — and therefore can't get cascade-failed by another
// spec's deliberate OTP-lockout test (see PROJECT_MEMORY.md §12).
// Fake-looking addresses are fine for these two since no email is ever
// actually sent to them.
//
// Usage:
//   node scripts/seed-test-users.js your-test-general@gmail.com your-test-admin@gmail.com
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: '.env.local' });
const admin = require('firebase-admin');

const GENERAL_EMAIL = process.argv[2];
const ADMIN_EMAIL = process.argv[3];
const BYPASS_GENERAL_EMAIL = 'bypass.general.test@dutta-dashboard.invalid';
const BYPASS_ADMIN_EMAIL = 'bypass.admin.test@dutta-dashboard.invalid';

if (!GENERAL_EMAIL || !ADMIN_EMAIL) {
  console.log('\n❌  Usage: node scripts/seed-test-users.js GENERAL_TEST_EMAIL ADMIN_TEST_EMAIL\n');
  console.log('   Example: node scripts/seed-test-users.js dutta.test.general@gmail.com dutta.test.admin@gmail.com\n');
  process.exit(1);
}

const privateKey = (process.env.FIREBASE_ADMIN_PRIVATE_KEY || '').replace(/\\n/g, '\n');

if (!process.env.FIREBASE_ADMIN_PROJECT_ID || !process.env.FIREBASE_ADMIN_CLIENT_EMAIL || !privateKey) {
  console.log('\n❌  Missing FIREBASE_ADMIN_* variables in .env.local.\n');
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
    clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
    privateKey,
  }),
});

const db = admin.firestore();

const TEST_USERS = [
  { email: GENERAL_EMAIL.toLowerCase(), name: 'TestGeneral', role: 'general' },
  { email: ADMIN_EMAIL.toLowerCase(), name: 'TestAdmin', role: 'admin' },
  { email: BYPASS_GENERAL_EMAIL, name: 'BypassTestGeneral', role: 'general' },
  { email: BYPASS_ADMIN_EMAIL, name: 'BypassTestAdmin', role: 'admin' },
];

async function seed() {
  console.log('\n🌱  Seeding Playwright test accounts...\n');

  for (const u of TEST_USERS) {
    const ref = db.collection('authorised_users').doc(u.email);
    await ref.set({
      name: u.name,
      email: u.email,
      role: u.role,
      addedAt: new Date(),
      addedBy: 'playwright-seed-script',
      isTestAccount: true, // flag so it's easy to spot/clean up later
    });
    console.log(`✅  ${u.name} (${u.email}) — role: ${u.role}`);
  }

  console.log('\n🎉  Done! Add these to a .env.test file (never commit it):\n');
  console.log(`TEST_GENERAL_EMAIL=${GENERAL_EMAIL.toLowerCase()}`);
  console.log(`TEST_ADMIN_EMAIL=${ADMIN_EMAIL.toLowerCase()}`);
  console.log(`TEST_BYPASS_GENERAL_EMAIL=${BYPASS_GENERAL_EMAIL}`);
  console.log(`TEST_BYPASS_ADMIN_EMAIL=${BYPASS_ADMIN_EMAIL}`);
  console.log('TEST_LOGIN_SECRET=<any long random string — must ALSO be set for the dev server, e.g. in .env.test, never in .env.local or a real deployment>\n');
  process.exit(0);
}

seed().catch((err) => {
  console.error('\n❌  Seeding failed:', err.message);
  process.exit(1);
});
