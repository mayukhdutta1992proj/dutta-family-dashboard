// src/lib/firebaseAdmin.ts
// ─────────────────────────────────────────────────────────────────────────────
// Firebase Admin SDK — SERVER-ONLY. Never import this in a 'use client' file.
// Used by API routes to write/read the otp_codes collection with full
// privileges, bypassing Firestore security rules (which block client access
// to otp_codes entirely — see firebase/firestore.rules).
//
// Setup: Firebase Console → Project Settings → Service Accounts →
//        Generate new private key → copy client_email + private_key into
//        .env.local (FIREBASE_ADMIN_CLIENT_EMAIL / FIREBASE_ADMIN_PRIVATE_KEY)
// ─────────────────────────────────────────────────────────────────────────────

import { initializeApp, getApps, cert, App } from 'firebase-admin/app';
import { getFirestore, Firestore } from 'firebase-admin/firestore';

let adminApp: App;

function getAdminApp(): App {
  if (getApps().length > 0) return getApps()[0];

  const privateKey = (process.env.FIREBASE_ADMIN_PRIVATE_KEY || '').replace(/\\n/g, '\n');

  adminApp = initializeApp({
    credential: cert({
      projectId:   process.env.FIREBASE_ADMIN_PROJECT_ID,
      clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
      privateKey,
    }),
  });
  return adminApp;
}

export function getAdminDb(): Firestore {
  return getFirestore(getAdminApp());
}
