#!/usr/bin/env node
// scripts/seed-categories.js
// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME SCRIPT — run once after switching to Firestore-based category
// management. Copies your current 4 document categories into Firestore,
// matching their existing Google Drive folder names exactly so old
// documents keep filtering correctly. After this, manage categories
// entirely from the Family page (Admin only) — never run this again.
//
// Usage:
//   node scripts/seed-categories.js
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

// Matches the existing hardcoded categories + their current Drive folder names.
const CATEGORIES = [
  { name: 'Mediclaim',     icon: '🏥', color: 'blue',   driveFolder: 'Mediclaim'      },
  { name: 'Prescription',  icon: '💊', color: 'green',  driveFolder: 'Prescriptions'  },
  { name: 'Appointment',   icon: '📅', color: 'purple', driveFolder: 'Appointments'   },
  { name: 'Insurance',     icon: '🛡️', color: 'teal',   driveFolder: 'Insurance'      },
  // excludeDefaultDrive: true — these never go to Drive A (the original
  // account), always routed to the next available connected drive instead.
  // Keeps the original account free of large media files.
  { name: 'Photos/Videos', icon: '🖼️', color: 'pink',   driveFolder: 'PhotosVideos', excludeDefaultDrive: true },
  { name: 'Other',         icon: '📄', color: 'gray',   driveFolder: 'Other'          },
];

async function seed() {
  console.log('\n🌱  Seeding doc_categories collection...\n');

  const existing = await db.collection('doc_categories').get();
  const existingNames = existing.docs.map((d) => d.data().name.toLowerCase());

  for (const c of CATEGORIES) {
    if (existingNames.includes(c.name.toLowerCase())) {
      console.log(`⏭️   ${c.name} — already exists, skipped`);
      continue;
    }
    await db.collection('doc_categories').add({ ...c, createdAt: new Date() });
    console.log(`✅  ${c.icon} ${c.name} — added`);
  }

  console.log('\n🎉  Done! Manage categories from the Family page (Admin only) from now on.\n');
  process.exit(0);
}

seed().catch((err) => {
  console.error('\n❌  Seeding failed:', err.message);
  process.exit(1);
});
