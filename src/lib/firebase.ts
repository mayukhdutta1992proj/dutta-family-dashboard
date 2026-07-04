// src/lib/firebase.ts
// ─────────────────────────────────────────────────────────────────────────────
// Firebase Spark plan (free, no credit card):
//   • Firebase Auth      — email magic-link sign-in (free: 10K/month)
//   • Cloud Firestore    — metadata + finance data  (free: 50K reads/day)
//
// File storage → Google Drive (15 GB free, no card)
//   Handled by /api/drive/* server routes + storageService.ts
// ─────────────────────────────────────────────────────────────────────────────

import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { getAuth, Auth } from 'firebase/auth';
import { getFirestore, Firestore } from 'firebase/firestore';

const firebaseConfig = {
  apiKey:            process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain:        process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId:         process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket:     process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId:             process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

let app: FirebaseApp;
let auth: Auth;
let db: Firestore;

// Only initialise on the client — prevents SSR crashes
if (typeof window !== 'undefined') {
  app  = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
  auth = getAuth(app);
  db   = getFirestore(app);
}

export { auth, db };
export default app!;
