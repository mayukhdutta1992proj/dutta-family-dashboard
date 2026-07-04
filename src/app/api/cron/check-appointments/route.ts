// src/app/api/cron/check-appointments/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Runs once daily (via Vercel Cron — see vercel.json) and sends a reminder
// email on the day of each upcoming appointment, to the uploader + the
// "Related To" member only (System Admin account excluded — see
// src/lib/appointmentNotify.ts for the shared recipient logic).
//
// Each appointment is only reminded once, tracked via appointmentReminderSent.
//
// ⚠️ Like the expiry-check cron, this does NOT run automatically in local
// dev — only after deploying to Vercel. To test locally, visit:
//   http://localhost:3000/api/cron/check-appointments?secret=YOUR_CRON_SECRET
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { sendEmail } from '@/lib/email';
import { getAppointmentRecipients, appointmentReminderEmail } from '@/lib/appointmentNotify';

function isAuthorisedCronCall(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const headerAuth = request.headers.get('authorization');
  if (headerAuth === `Bearer ${secret}`) return true;
  const querySecret = request.nextUrl.searchParams.get('secret');
  return querySecret === secret;
}

function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export async function GET(request: NextRequest) {
  if (!isAuthorisedCronCall(request)) {
    return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
  }

  try {
    const db = getAdminDb();
    const snap = await db.collection('family_docs').where('appointmentDateTime', '!=', null).get();

    const today = new Date();
    let checked = 0;
    let sent = 0;

    for (const docSnap of snap.docs) {
      const data = docSnap.data();
      if (!data.appointmentDateTime || data.appointmentReminderSent) continue;
      checked++;

      const apptDate = new Date(data.appointmentDateTime);
      if (!isSameDay(apptDate, today)) continue;

      const recipients = await getAppointmentRecipients(data.uploadedBy, data.relatedTo || 'All');
      if (recipients.length > 0) {
        const html = appointmentReminderEmail({
          docName: data.docName,
          relatedTo: data.relatedTo || 'All',
          appointmentDateTime: data.appointmentDateTime,
        });
        await Promise.all(
          recipients.map((m) =>
            sendEmail({ to: m.email, subject: `🔔 Today: ${data.docName}`, html })
          )
        );
      }

      await docSnap.ref.update({ appointmentReminderSent: true });
      sent++;
    }

    return NextResponse.json({ ok: true, checked, remindersSent: sent });
  } catch (err: any) {
    console.error('[check-appointments Error]', err);
    return NextResponse.json({ error: 'Failed to check appointments.' }, { status: 500 });
  }
}
