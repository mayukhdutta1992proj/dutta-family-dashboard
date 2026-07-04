#!/usr/bin/env node
// scripts/seed-members.js
// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME SCRIPT — run this once after switching to Firestore-based member
// management. It copies your current 4 family members into Firestore so
// login keeps working. After this, manage members entirely from the
// Members page in the app — you never need to run this script again.
//
// Usage:
//   node scripts/seed-members.js
//
// Requires .env.local to already have FIREBASE_ADMIN_* variables set
// (the same ones used for Google Drive / OTP login).
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: '.env.local' });
const admin = require('firebase-admin');

const privateKey = (process.env.FIREBASE_ADMIN_PRIVATE_KEY || '').replace(/\\n/g, '\n');

if (!process.env.FIREBASE_ADMIN_PROJECT_ID || !process.env.FIREBASE_ADMIN_CLIENT_EMAIL || !privateKey) {
  console.log('\n❌  Missing FIREBASE_ADMIN_* variables in .env.local. Run the Drive/OTP setup first.\n');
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

// Your current family members — edit here ONLY if you need to reseed.
// Normal add/remove should happen from the Members page in the app instead.
const MEMBERS = [
  { email: 'mayukhdutta1992@gmail.com',      name: 'Mayukh', role: 'admin'   },
  { email: 'pronabduttad@gmail.com',          name: 'Pronab', role: 'general' },
  { email: 'jharna.dutta1964@gmail.com',      name: 'Jharna', role: 'general' },
  { email: 'labonimayukhdutta2022@gmail.com', name: 'Laboni', role: 'general' },
];

async function seed() {
  console.log('\n🌱  Seeding authorised_users collection...\n');

  for (const m of MEMBERS) {
    const ref = db.collection('authorised_users').doc(m.email);
    const existing = await ref.get();
    if (existing.exists) {
      console.log(`⏭️   ${m.name} (${m.email}) — already exists, skipped`);
      continue;
    }
    await ref.set({
      name: m.name,
      email: m.email,
      role: m.role,
      addedAt: new Date(),
      addedBy: 'seed-script',
    });
    console.log(`✅  ${m.name} (${m.email}) — added as ${m.role}`);
  }

  console.log('\n🎉  Done! All 4 members can now log in.');
  console.log('    From now on, manage members from the Members page in the app.\n');
  process.exit(0);
}

seed().catch((err) => {
  console.error('\n❌  Seeding failed:', err.message);
  process.exit(1);
});
