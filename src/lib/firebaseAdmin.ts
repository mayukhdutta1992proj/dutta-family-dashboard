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

let adminDb: Firestore;

/**
 * Retries a Firestore operation on transient failure. Added 2026-08-28 after
 * observing INTERMITTENT "unable to verify the first certificate" errors in
 * this dev sandbox — the first call in a session succeeded, the next two
 * failed with the identical error, over REST (not gRPC), ruling out a
 * transport-specific bug. That inconsistency is the signature of a flaky
 * network path (sandbox TLS-inspecting proxy, DNS round-robin to an edge
 * node with a different cert chain) rather than a deterministic code fault —
 * so the honest fix is tolerating the occasional failure, not chasing a
 * "root cause" further in application code. A short, bounded retry is a
 * no-op in a healthy network (prod) and papers over exactly this kind of
 * transient sandbox flakiness in dev.
 */
export async function withFirestoreRetry<T>(fn: () => Promise<T>, retries = 2, delayMs = 500): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

export function getAdminDb(): Firestore {
  if (adminDb) return adminDb;
  adminDb = getFirestore(getAdminApp());
  // Force REST transport instead of the SDK's default gRPC. Found
  // 2026-08-28: in this dev sandbox, gRPC's TLS handshake fails with
  // "unable to verify the first certificate" against Firestore, and the
  // client retries for ~40-45s before giving up (surfaced as a 500, or as
  // a route that appeared merely "slow" before an explicit timeout guard
  // was added elsewhere). Plain HTTPS fetch() calls in this same process
  // (Yahoo Finance, INDmoney) never hit this — only gRPC's separate TLS
  // stack does, consistent with a sandbox TLS-inspecting proxy whose CA
  // isn't in gRPC's trust store. REST uses the same HTTPS path as fetch()
  // and is unaffected. Safe to force everywhere: this app only ever does
  // one-shot get()/set() calls (no realtime onSnapshot listeners), so REST
  // has no functional downside here — only startup transport differs.
  adminDb.settings({ preferRest: true });
  return adminDb;
}
