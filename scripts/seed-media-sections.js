#!/usr/bin/env node
// scripts/seed-media-sections.js
// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME SCRIPT — run once after switching Media/Files sections to
// Firestore-based management. Creates the two existing sections
// (Personal, Others) in Firestore, matching their current hardcoded Drive
// folder names exactly, so existing documents keep filtering correctly.
// After this, manage sections entirely from Access Control (Admin only)
// — never run this again.
//
// Usage:
//   node scripts/seed-media-sections.js
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: '.env.local' });
const admin = require('firebase-admin');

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

const SECTIONS = [
  { name: 'personal', icon: '🔒', driveFolder: 'Personal' },
  { name: 'others',   icon: '👥', driveFolder: 'Others'   },
];

async function main() {
  const existing = await db.collection('media_sections').get();
  if (!existing.empty) {
    console.log('\n✅  media_sections already has entries — nothing to seed.\n');
    process.exit(0);
  }

  for (const section of SECTIONS) {
    await db.collection('media_sections').add({ ...section, createdAt: new Date() });
    console.log(`  ✓ Added section: ${section.name}`);
  }

  console.log('\n✅  Done. Personal and Others are now managed from Firestore.\n');
  process.exit(0);
}

main().catch((err) => {
  console.error('\n❌  Seeding failed:', err);
  process.exit(1);
});
