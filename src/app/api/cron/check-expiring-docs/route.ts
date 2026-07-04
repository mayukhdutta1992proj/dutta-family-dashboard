// src/app/api/cron/check-expiring-docs/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Runs once daily (via Vercel Cron — see vercel.json) and checks every
// family document that has an expiryDate set. Sends a reminder email to
// ALL family members at three milestones:
//   1st Notice   — 30 days or fewer left (and more than 15)
//   2nd Notice   — 15 days or fewer left (and more than 5)
//   Final Notice — 5 days or fewer left (including already expired)
//
// Each milestone is tracked with a boolean flag on the document
// (notified30 / notified15 / notified5) so it's only ever sent once per
// document, even if the cron runs more than once or misses a day.
//
// PROTECTION: this route is not meant to be called by logged-in users —
// it's called by Vercel's cron scheduler, which doesn't have a session
// cookie. It's protected by a shared secret instead (CRON_SECRET).
//
// ⚠️ Vercel Cron only runs once this app is deployed — it does NOT fire
// automatically while running locally with `npm run dev`. To test locally,
// visit the URL below in your browser with the correct secret:
//   http://localhost:3000/api/cron/check-expiring-docs?secret=YOUR_CRON_SECRET
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { sendEmail, emailWrapper } from '@/lib/email';

type Milestone = { days: number; flag: 'notified30' | 'notified15' | 'notified5'; label: string; urgency: string };

const MILESTONES: Milestone[] = [
  { days: 30, flag: 'notified30', label: '1st Notice', urgency: '📋' },
  { days: 15, flag: 'notified15', label: '2nd Notice', urgency: '⚠️' },
  { days: 5,  flag: 'notified5',  label: 'Final Notice', urgency: '🚨' },
];

function isAuthorisedCronCall(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false; // never allow if not configured
  const headerAuth = request.headers.get('authorization');
  if (headerAuth === `Bearer ${secret}`) return true; // Vercel Cron's own auth header
  const querySecret = request.nextUrl.searchParams.get('secret');
  return querySecret === secret; // manual/browser testing
}

async function notifyAllMembers(docName: string, category: string, expiryDate: string, daysLeft: number, milestone: Milestone) {
  const db = getAdminDb();
  const snap = await db.collection('authorised_users').get();
  const recipients = snap.docs.map((d) => d.data() as { email: string });
  if (recipients.length === 0) return;

  const formatted = new Date(expiryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  const daysText = daysLeft < 0 ? 'has already expired' : `expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;

  const html = emailWrapper(`${milestone.urgency} ${milestone.label}: Document Expiring`, `
    <p style="color:#444; font-size:15px; text-align:center;">
      Your <strong>${category}</strong> document <strong>${daysText}</strong>.
    </p>
    <div style="background:#F5F7FA; border-radius:12px; padding:16px; margin:16px 0; text-align:center;">
      <p style="margin:0; font-size:16px; font-weight:bold; color:#1A2B4A;">📄 ${docName}</p>
      <p style="margin:4px 0 0; font-size:13px; color:#777;">Expiry date: ${formatted}</p>
    </div>
    <p style="color:#777; font-size:13px; text-align:center;">
      Log in to the dashboard to view, renew, or replace this document.
    </p>
  `);

  await Promise.all(
    recipients.map((m) =>
      sendEmail({
        to: m.email,
        subject: `${milestone.urgency} ${milestone.label}: "${docName}" ${daysText}`,
        html,
      })
    )
  );
}

export async function GET(request: NextRequest) {
  if (!isAuthorisedCronCall(request)) {
    return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
  }

  try {
    const db = getAdminDb();
    const snap = await db.collection('family_docs').where('expiryDate', '!=', null).get();

    let checked = 0;
    let sent = 0;

    for (const docSnap of snap.docs) {
      const data = docSnap.data();
      if (!data.expiryDate) continue;
      checked++;

      const daysLeft = Math.ceil((new Date(data.expiryDate).getTime() - Date.now()) / 86400000);

      // Find the most urgent milestone that applies and hasn't been sent yet.
      // Checked in order from least → most urgent so a document that's
      // jumped straight to "5 days left" (e.g. cron was down for a while)
      // still gets whichever notices it missed, each exactly once.
      for (const milestone of MILESTONES) {
        if (daysLeft <= milestone.days && !data[milestone.flag]) {
          await notifyAllMembers(data.docName, data.category, data.expiryDate, daysLeft, milestone);
          await docSnap.ref.update({ [milestone.flag]: true });
          sent++;
        }
      }
    }

    return NextResponse.json({ ok: true, checked, notificationsSent: sent });
  } catch (err: any) {
    console.error('[check-expiring-docs Error]', err);
    return NextResponse.json({ error: 'Failed to check expiring documents.' }, { status: 500 });
  }
}
