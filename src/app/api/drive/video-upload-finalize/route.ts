// src/app/api/drive/video-upload-finalize/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Step 3 of the large-video upload flow (step 2 is the browser uploading
// bytes directly to Google — see src/lib/videoUpload.ts). Called once the
// browser confirms Google has the complete file: sets the "anyone with
// link" sharing permission, creates the family_docs record (same shape as
// a regular upload, so it appears identically in the Family page list),
// and emails the uploader that it's ready.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest } from '@/lib/authGuard';
import { getDriveAccessToken } from '@/lib/googleDrive';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { notifyFamilyOfUpload } from '@/lib/documentNotify';
import { getAppointmentRecipients, appointmentConfirmationEmail } from '@/lib/appointmentNotify';
import { sendEmail } from '@/lib/email';

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';

export async function POST(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const { pendingUploadId, driveFileId, fileSizeBytes } = await request.json();
    if (!pendingUploadId || !driveFileId) {
      return NextResponse.json({ error: 'Missing pendingUploadId or driveFileId.' }, { status: 400 });
    }

    const db = getAdminDb();
    const pendingRef = db.collection('pending_video_uploads').doc(pendingUploadId);
    const pendingSnap = await pendingRef.get();
    if (!pendingSnap.exists) {
      return NextResponse.json({ error: 'Upload session not found or already finalized.' }, { status: 404 });
    }
    const pending = pendingSnap.data()!;

    // Share as "anyone with the link can view" — same as every other upload.
    // Checked and logged (unlike the original version of this code) since
    // View specifically depends on this succeeding — Download doesn't,
    // since it uses our own authenticated access instead of public sharing.
    const accessToken = await getDriveAccessToken(pending.driveAccountId);
    const permRes = await fetch(`${DRIVE_FILES_URL}/${driveFileId}/permissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'reader', type: 'anyone' }),
    });
    if (!permRes.ok) {
      const permErr = await permRes.text();
      console.error('[video-upload-finalize] Failed to set sharing permission:', permRes.status, permErr);
      // Don't fail the whole finalize step over this — Download still
      // works without it — but this is now visible in logs to diagnose,
      // instead of silently leaving the file unshareable via View.
    }

    const docRef = await db.collection('family_docs').add({
      docName: pending.docName,
      category: pending.category,
      section: pending.section,
      subfolder: pending.subfolder || null,
      relatedTo: pending.relatedTo,
      uploadedBy: pending.uploaderName,
      expiryDate: pending.expiryDate,
      appointmentDateTime: pending.appointmentDateTime,
      driveAccountId: pending.driveAccountId,
      notified30: false, notified15: false, notified5: false,
      appointmentReminderSent: false,
      viewURL: `https://drive.google.com/file/d/${driveFileId}/view`,
      downloadURL: `/api/drive/download?fileId=${driveFileId}&filename=${encodeURIComponent(pending.originalFileName)}&driveAccountId=${pending.driveAccountId}`,
      storagePath: driveFileId,
      fileName: pending.originalFileName,
      mimeType: pending.mimeType,
      size: String(fileSizeBytes || ''),
      uploadedAt: new Date(),
    });

    // Notification rules now match the regular (simple-path) upload
    // exactly, since every file type funnels through this one pipeline:
    //  - Appointment category (has a date/time) → specialized calendar-
    //    style confirmation email, admin included unless related-to "All"
    //  - Everything else → uploader + related member + admin
    //  - Either way, skipped entirely for uploads via the hardcoded Admin
    //    account — it's a shared fallback login, not a real family member
    const isAdminUpload = pending.uploaderName === 'Admin';
    const isAppointment = !!pending.appointmentDateTime;

    if (!isAdminUpload) {
      try {
        if (isAppointment) {
          const recipients = await getAppointmentRecipients(pending.uploaderName, pending.relatedTo || 'All');
          const html = appointmentConfirmationEmail({
            docName: pending.docName, relatedTo: pending.relatedTo || 'All',
            uploaderName: pending.uploaderName, appointmentDateTime: pending.appointmentDateTime,
          });
          await Promise.all(
            recipients.map((m) => sendEmail({ to: m.email, subject: `✅ Appointment Confirmed: ${pending.docName}`, html }))
          );
        } else {
          await notifyFamilyOfUpload({
            docName: pending.docName, category: pending.category,
            relatedTo: pending.relatedTo || 'All', uploaderName: pending.uploaderName,
          });
        }
      } catch (err) {
        console.error('[video-upload-finalize] notification failed', err);
      }
    }

    await pendingRef.delete();

    return NextResponse.json({ ok: true, id: docRef.id });
  } catch (err: any) {
    console.error('[video-upload-finalize Error]', err);
    return NextResponse.json({ error: err.message || 'Failed to finalize video upload.' }, { status: 500 });
  }
}
