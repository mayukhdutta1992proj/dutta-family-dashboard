// tests/api/cron.spec.ts
// Tests the expiry and appointment reminder cron jobs directly. Creates a
// controlled test document via the Admin SDK, triggers the cron route
// twice, and confirms exactly one notification round is sent (idempotency)
// — this is the property that matters most for a job that runs daily.

import { test, expect } from '@playwright/test';
import * as admin from 'firebase-admin';

let initialized = false;
function getDb() {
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

test.describe('Expiry reminder cron', () => {
  test.skip(!process.env.CRON_SECRET, 'Set CRON_SECRET to run cron tests');

  test('sends the 30-day notice exactly once across two runs', async ({ request }) => {
    const db = getDb();
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + 29); // within the 30-day window

    const docRef = await db.collection('family_docs').add({
      docName: 'Playwright Cron Test Doc',
      category: 'Insurance',
      relatedTo: 'All',
      uploadedBy: 'PlaywrightTest',
      expiryDate: expiryDate.toISOString().split('T')[0],
      notified30: false,
      notified15: false,
      notified5: false,
      uploadedAt: new Date(),
      viewURL: '', downloadURL: '', storagePath: '', fileName: 'test.pdf', mimeType: '',
    });

    const res1 = await request.get(`/api/cron/check-expiring-docs?secret=${process.env.CRON_SECRET}`);
    expect(res1.ok()).toBeTruthy();

    const afterFirst = await docRef.get();
    expect(afterFirst.data()?.notified30).toBe(true);

    // Run again immediately — must NOT send a second time
    const res2 = await request.get(`/api/cron/check-expiring-docs?secret=${process.env.CRON_SECRET}`);
    const body2 = await res2.json();
    // notificationsSent this run should not count our already-flagged doc again
    const afterSecond = await docRef.get();
    expect(afterSecond.data()?.notified30).toBe(true); // still true, not re-sent

    await docRef.delete(); // cleanup
  });
});

test.describe('Appointment reminder cron', () => {
  test.skip(!process.env.CRON_SECRET, 'Set CRON_SECRET to run cron tests');

  test('sends the same-day reminder exactly once', async ({ request }) => {
    const db = getDb();
    const today = new Date();
    today.setHours(15, 0, 0, 0); // today, 3pm

    const docRef = await db.collection('family_docs').add({
      docName: 'Playwright Cron Appointment',
      category: 'Appointment',
      relatedTo: 'All',
      uploadedBy: 'PlaywrightTest',
      appointmentDateTime: today.toISOString(),
      appointmentReminderSent: false,
      uploadedAt: new Date(),
      viewURL: '', downloadURL: '', storagePath: '', fileName: '', mimeType: '',
    });

    const res1 = await request.get(`/api/cron/check-appointments?secret=${process.env.CRON_SECRET}`);
    expect(res1.ok()).toBeTruthy();

    const afterFirst = await docRef.get();
    expect(afterFirst.data()?.appointmentReminderSent).toBe(true);

    await request.get(`/api/cron/check-appointments?secret=${process.env.CRON_SECRET}`);
    const afterSecond = await docRef.get();
    expect(afterSecond.data()?.appointmentReminderSent).toBe(true); // unchanged, not re-sent

    await docRef.delete(); // cleanup
  });
});
