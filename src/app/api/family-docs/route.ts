// src/app/api/family-docs/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Family document metadata (name, category, who uploaded, Drive file ID).
// Actual files live in Google Drive — this is just the fast-lookup index.
// Any authenticated member can read/add; only admin can delete.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAuthenticatedRequest, isAdminRequest, getSessionUser } from '@/lib/authGuard';
import { sendEmail, emailWrapper } from '@/lib/email';
import { getAppointmentRecipients, appointmentConfirmationEmail } from '@/lib/appointmentNotify';
import { notifyFamilyOfUpload } from '@/lib/documentNotify';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('family_docs').orderBy('uploadedAt', 'desc').get();
    const docs = snap.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        uploadedAt: data.uploadedAt?.toDate?.().toISOString() || null,
      };
    });
    return NextResponse.json({ docs });
  } catch (err: any) {
    console.error('[family-docs GET Error]', err);
    return NextResponse.json({ error: 'Failed to load documents.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const body = await request.json();
    const { docName, category, relatedTo, expiryDate, appointmentDateTime, viewURL, downloadURL, storagePath, fileName, mimeType, size, driveAccountId } = body;

    if (!docName || !category || !downloadURL || !storagePath || !fileName) {
      return NextResponse.json({ error: 'Missing required document fields.' }, { status: 400 });
    }

    // Authoritative uploader identity — read from the session cookie for
    // THIS request, never trusted from the client body. Prevents mismatches
    // if browser-side JS state is stale (e.g. an old session in another tab).
    const sessionUser = await getSessionUser(request);
    const uploaderName = sessionUser?.name || 'Unknown';
    const isAdminUpload = sessionUser?.role === 'admin' && uploaderName === 'Admin';

    const db = getAdminDb();
    const ref = await db.collection('family_docs').add({
      docName, category, relatedTo: relatedTo || 'All',
      uploadedBy: uploaderName,
      expiryDate: expiryDate || null,
      appointmentDateTime: appointmentDateTime || null,
      // Which connected Google Drive account this file physically lives in
      // — 'default' for the original account. Needed so Download/Delete
      // use the correct credentials; entirely invisible to family members.
      driveAccountId: driveAccountId || 'default',
      // Tracks which expiry-reminder emails have already gone out for this
      // doc, so the daily cron never sends the same notice twice.
      notified30: false, notified15: false, notified5: false,
      appointmentReminderSent: false,
      viewURL: viewURL || downloadURL, downloadURL, storagePath, fileName,
      mimeType: mimeType || '', size: size || '',
      uploadedAt: new Date(),
    });

    const isAppointment = !!appointmentDateTime;

    // Appointments get a specialized confirmation email (different
    // recipient rules — no automatic admin loop-in — and a calendar-invite
    // style design) INSTEAD OF the generic "new document uploaded" email,
    // to avoid sending two separate emails for the same upload.
    if (isAppointment) {
      try {
        const recipients = await getAppointmentRecipients(uploaderName, relatedTo || 'All');
        const html = appointmentConfirmationEmail({ docName, relatedTo: relatedTo || 'All', uploaderName, appointmentDateTime });
        await Promise.all(
          recipients.map((m) => sendEmail({ to: m.email, subject: `✅ Appointment Confirmed: ${docName}`, html }))
        );
      } catch (err) {
        console.error('[family-docs] appointment confirmation failed', err);
      }
    } else if (!isAdminUpload) {
      // Notify the rest of the family — but never when uploaded via the
      // hardcoded Admin fallback login (per request: no notification in
      // that case, since it's not tied to a specific family member).
      try {
        await notifyFamilyOfUpload({ docName, category, relatedTo: relatedTo || 'All', uploaderName });
      } catch (err) {
        console.error('[family-docs] upload notification failed', err);
      }
    }

    return NextResponse.json({ ok: true, id: ref.id });
  } catch (err: any) {
    console.error('[family-docs POST Error]', err);
    return NextResponse.json({ error: 'Failed to save document metadata.' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const { docId } = await request.json();
    if (!docId) {
      return NextResponse.json({ error: 'docId is required.' }, { status: 400 });
    }
    const db = getAdminDb();
    await db.collection('family_docs').doc(docId).delete();
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[family-docs DELETE Error]', err);
    return NextResponse.json({ error: 'Failed to delete document metadata.' }, { status: 500 });
  }
}
