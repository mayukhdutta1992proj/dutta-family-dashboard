// src/lib/appointmentNotify.ts
// ─────────────────────────────────────────────────────────────────────────────
// Shared logic for Appointment-category notifications — used both by the
// upload confirmation (family-docs API route) and the day-of reminder
// (cron job). Kept separate from the generic "new document uploaded"
// notification because appointments have different recipient rules (no
// automatic admin loop-in) and a different, more calendar-invite-style
// email design.
// ─────────────────────────────────────────────────────────────────────────────

import { getAdminDb } from './firebaseAdmin';
import { emailWrapper } from './email';

/**
 * Recipients for an appointment:
 *  - "All"-related appointment      → every member (uploader included)
 *  - self/other-related appointment → uploader + the related member + any
 *                                      admin-role member(s), so the admin
 *                                      stays in the loop — same rule as
 *                                      regular document uploads.
 * The hardcoded System Admin account itself is NEVER a recipient, even if
 * it happens to be the uploader or an admin-role match — it's a shared
 * fallback login, not a real family member with an inbox.
 */
export async function getAppointmentRecipients(uploaderName: string, relatedTo: string) {
  const db = getAdminDb();
  const snap = await db.collection('authorised_users').get();
  const allMembers = snap.docs.map((d) => d.data() as { name: string; email: string; role: string });

  const targetNames = new Set<string>();
  targetNames.add(uploaderName);
  if (relatedTo === 'All') {
    allMembers.forEach((m) => targetNames.add(m.name));
  } else {
    targetNames.add(relatedTo);
    allMembers.filter((m) => m.role === 'admin').forEach((m) => targetNames.add(m.name));
  }
  targetNames.delete('Admin'); // System Admin account is always out of scope here

  const seenEmails = new Set<string>();
  const recipients: { name: string; email: string }[] = [];
  for (const name of targetNames) {
    const member = allMembers.find((m) => m.name === name);
    if (member && !seenEmails.has(member.email)) {
      seenEmails.add(member.email);
      recipients.push(member);
    }
  }
  return recipients;
}

function toGCalDate(dt: Date): string {
  return dt.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

function buildCalendarLink(title: string, appointmentDateTime: string, details: string): string {
  const start = new Date(appointmentDateTime);
  const end = new Date(start.getTime() + 60 * 60 * 1000); // default 1-hour block
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: title,
    dates: `${toGCalDate(start)}/${toGCalDate(end)}`,
    details,
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

export function appointmentConfirmationEmail(params: {
  docName: string; relatedTo: string; uploaderName: string; appointmentDateTime: string;
}): string {
  const dt = new Date(params.appointmentDateTime);
  const dateStr = dt.toLocaleDateString('en-IN', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' });
  const timeStr = dt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
  const calLink = buildCalendarLink(
    params.docName,
    params.appointmentDateTime,
    `Appointment for ${params.relatedTo}, uploaded by ${params.uploaderName}.`
  );

  return emailWrapper('✅ Appointment Confirmed', `
    <p style="color:#444; font-size:15px; text-align:center;">
      An appointment has been scheduled for <strong>${params.relatedTo}</strong>.
    </p>
    <div style="background:#F5F7FA; border-radius:12px; padding:20px; margin:20px 0; text-align:center;">
      <p style="margin:0; font-size:12px; color:#888; text-transform:uppercase; letter-spacing:0.5px;">Date &amp; Time</p>
      <p style="margin:8px 0 0; font-size:20px; font-weight:bold; color:#1A2B4A;">${dateStr}</p>
      <p style="margin:2px 0 0; font-size:18px; font-weight:600; color:#1A2B4A;">${timeStr}</p>
    </div>
    <table style="width:100%; font-size:14px; color:#444; margin-bottom:24px; border-collapse:collapse;">
      <tr><td style="padding:6px 0; color:#888;">Document</td><td style="padding:6px 0; text-align:right; font-weight:600;">${params.docName}</td></tr>
      <tr><td style="padding:6px 0; color:#888; border-top:1px solid #eee;">Uploaded by</td><td style="padding:6px 0; text-align:right; font-weight:600; border-top:1px solid #eee;">${params.uploaderName}</td></tr>
    </table>
    <div style="text-align:center; margin-bottom:16px;">
      <a href="${calLink}" target="_blank" style="display:inline-block; background:#1A2B4A; color:#ffffff; text-decoration:none; padding:12px 28px; border-radius:8px; font-size:14px; font-weight:600;">
        📅 Add to Google Calendar
      </a>
    </div>
    <p style="color:#999; font-size:12px; text-align:center;">
      We'll send another reminder on the day of the appointment.
    </p>
  `);
}

export function appointmentReminderEmail(params: {
  docName: string; relatedTo: string; appointmentDateTime: string;
}): string {
  const dt = new Date(params.appointmentDateTime);
  const timeStr = dt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

  return emailWrapper('🔔 Appointment Today', `
    <p style="color:#444; font-size:15px; text-align:center;">
      Reminder: <strong>${params.relatedTo}</strong> has an appointment <strong>today</strong>.
    </p>
    <div style="background:#FFF8E6; border:1px solid #FDE8B0; border-radius:12px; padding:20px; margin:20px 0; text-align:center;">
      <p style="margin:0; font-size:12px; color:#8A6500; text-transform:uppercase; letter-spacing:0.5px;">Time</p>
      <p style="margin:8px 0 0; font-size:26px; font-weight:bold; color:#8A6500;">${timeStr}</p>
    </div>
    <p style="text-align:center; font-size:15px; color:#444; font-weight:600; margin-bottom:16px;">📄 ${params.docName}</p>
    <p style="color:#999; font-size:12px; text-align:center;">
      Log in to the dashboard for full details.
    </p>
  `);
}
