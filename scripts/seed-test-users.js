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
// Usage:
//   node scripts/seed-test-users.js your-test-general@gmail.com your-test-admin@gmail.com
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: '.env.local' });
const admin = require('firebase-admin');

const GENERAL_EMAIL = process.argv[2];
const ADMIN_EMAIL = process.argv[3];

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
  console.log(`TEST_ADMIN_EMAIL=${ADMIN_EMAIL.toLowerCase()}\n`);
  process.exit(0);
}

seed().catch((err) => {
  console.error('\n❌  Seeding failed:', err.message);
  process.exit(1);
});
