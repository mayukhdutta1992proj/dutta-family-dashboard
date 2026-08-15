// src/app/api/family-docs/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Family document metadata (name, category, who uploaded, Drive file ID).
// Actual files live in Google Drive — this is just the fast-lookup index.
// Any authenticated member can read/add; only admin can delete.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAuthenticatedRequest, isAdminRequest, getSessionUser, getRequestPermissions, isSystemAdminRequest } from '@/lib/authGuard';
import { canUpload, canDelete, canViewSection, MediaSection } from '@/lib/permissions';
import { sendEmail, emailWrapper } from '@/lib/email';
import { getAppointmentRecipients, appointmentConfirmationEmail } from '@/lib/appointmentNotify';
import { notifyFamilyOfUpload } from '@/lib/documentNotify';
import { getDriveAccessToken } from '@/lib/googleDrive';
import { getOrCreateFolder, getCategorySettings, getSectionSettings, cleanupEmptyFolderChain } from '@/lib/driveFolders';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  const perms = await getRequestPermissions(request);
  const sessionUser = await getSessionUser(request);
  if (!perms) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('family_docs').orderBy('uploadedAt', 'desc').get();
    const docs = snap.docs
      .map((doc) => {
        const data = doc.data();
        return {
          id: doc.id,
          ...data,
          uploadedAt: data.uploadedAt?.toDate?.().toISOString() || null,
        };
      })
      // Enforced HERE, server-side — a member without access to a section
      // never receives its documents in the response at all, regardless
      // of anything the client does.
      .filter((doc: any) => canViewSection(sessionUser?.role || '', perms, (doc.section || 'personal') as MediaSection));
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
  const postPerms = await getRequestPermissions(request);
  if (!postPerms || !canUpload(postPerms)) {
    return NextResponse.json({ error: 'You do not have permission to add documents.' }, { status: 403 });
  }
  try {
    const body = await request.json();
    const { docName, category, relatedTo, expiryDate, appointmentDateTime, viewURL, downloadURL, storagePath, fileName, mimeType, size, driveAccountId, section, subfolder } = body;

    // An appointment can exist as a pure calendar entry with NO attached
    // file (just a date/time + who it's for) — so for appointments, the
    // file-related fields are optional. Every other document still requires
    // an actual uploaded file.
    const isAppointmentEntry = !!appointmentDateTime;
    const hasFile = !!(downloadURL && storagePath && fileName);

    if (!docName || !category || !section) {
      return NextResponse.json({ error: 'Document name, category, and section are required.' }, { status: 400 });
    }
    if (typeof section !== 'string' || !section.trim()) {
      return NextResponse.json({ error: 'Invalid section.' }, { status: 400 });
    }
    if (!isAppointmentEntry && !hasFile) {
      return NextResponse.json({ error: 'Missing required document fields.' }, { status: 400 });
    }

    // Authoritative uploader identity — read from the session cookie for
    // THIS request, never trusted from the client body. Prevents mismatches
    // if browser-side JS state is stale (e.g. an old session in another tab).
    const sessionUser = await getSessionUser(request);
    const uploaderName = sessionUser?.name || 'Unknown';
    const isAdminUpload = sessionUser?.role === 'admin' && uploaderName === 'Admin';

    // Same rule as the chunked upload path — can't add something into a
    // section you can't even see.
    if (!canViewSection(sessionUser?.role || '', postPerms, section as MediaSection)) {
      return NextResponse.json({ error: `You do not have access to the ${section} section.` }, { status: 403 });
    }

    const db = getAdminDb();
    const ref = await db.collection('family_docs').add({
      docName, category, section, subfolder: subfolder || null, relatedTo: relatedTo || 'All',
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
      viewURL: hasFile ? (viewURL || downloadURL) : null,
      downloadURL: downloadURL || null,
      storagePath: storagePath || null,
      fileName: fileName || null,
      mimeType: mimeType || '', size: size || '',
      hasFile,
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

// PATCH — reassign an existing document's category. System Admin only
// (the hardcoded Admin login specifically) — a correction tool for when
// something was filed under the wrong category, not a general editing
// feature available to every admin.
export async function PATCH(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const { docId, category, offlineAvailable, section } = await request.json();
    if (!docId) {
      return NextResponse.json({ error: 'docId is required.' }, { status: 400 });
    }
    const db = getAdminDb();
    const ref = db.collection('family_docs').doc(docId);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Document not found.' }, { status: 404 });
    }

    const updates: Record<string, any> = {};

    // Category reassignment — restricted to the hardcoded System Admin,
    // same as before.
    if (category !== undefined) {
      if (!(await isSystemAdminRequest(request))) {
        return NextResponse.json(
          { error: 'Only the system Admin account can change a document\'s category.' },
          { status: 403 }
        );
      }
      // Physically move the file to the new category's Drive folder too —
      // previously this only updated the Firestore record, leaving the
      // actual file sitting in its old category's folder, out of sync
      // with what the app now says.
      const docData = snap.data()!;
      if (docData.storagePath && docData.category !== category) {
        try {
          const accountId = docData.driveAccountId || 'default';
          const accessToken = await getDriveAccessToken(accountId);
          const rootId = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
          const { driveFolder: sectionFolder } = await getSectionSettings(docData.section || 'personal');
          const sectionId = await getOrCreateFolder(accessToken, sectionFolder, rootId);
          const { driveFolder: newCategoryFolder } = await getCategorySettings(category);
          let newFolderId = await getOrCreateFolder(accessToken, newCategoryFolder, sectionId);
          // Preserve this document's subfolder placement (if it has one)
          // inside its NEW category too — section → newCategory →
          // [subfolder] — same order as a fresh upload. This reassignment
          // only changes which category the file lives under; it was
          // previously dropping the subfolder entirely and moving the
          // file straight into the category root, losing its subfolder
          // placement.
          if (docData.subfolder) {
            newFolderId = await getOrCreateFolder(accessToken, docData.subfolder, newFolderId);
          }

          const getRes = await fetch(`https://www.googleapis.com/drive/v3/files/${docData.storagePath}?fields=parents`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          const getData = await getRes.json();
          const currentParents = (getData.parents || []).join(',');
          const oldFolderId = (getData.parents || [])[0]; // for the emptiness check below, after the move
          await fetch(
            `https://www.googleapis.com/drive/v3/files/${docData.storagePath}?addParents=${newFolderId}&removeParents=${currentParents}`,
            { method: 'PATCH', headers: { Authorization: `Bearer ${accessToken}` } }
          );
          // The old category folder may now be empty — and if it gets
          // removed, the subfolder above it (when this doc was inside
          // one) may now be empty too. Same bounded walk-up as the
          // delete route — never reaches as far as the section folder.
          if (oldFolderId) await cleanupEmptyFolderChain(accessToken, oldFolderId, docData.subfolder ? 2 : 1);
        } catch (err) {
          console.error('[family-docs PATCH] Failed to move file to new category folder in Drive', err);
          return NextResponse.json({ error: 'Could not move the file in Google Drive. Category was not changed.' }, { status: 500 });
        }
      }
      updates.category = category;
    }

    // Section reassignment — also System Admin only. This physically
    // moves nothing in Drive (the file stays where it is), it only
    // changes which members can see the document going forward — a
    // deliberate, rare correction action, not routine editing.
    if (section !== undefined) {
      if (!(await isSystemAdminRequest(request))) {
        return NextResponse.json(
          { error: 'Only the system Admin account can move a document between sections.' },
          { status: 403 }
        );
      }
      if (typeof section !== 'string' || !section.trim()) {
        return NextResponse.json({ error: 'Invalid section.' }, { status: 400 });
      }
      updates.section = section;
    }

    // Offline-availability flag — any admin can toggle this; it's a much
    // lighter-weight decision than re-filing a document's category, and
    // matches the general pattern for admin content management.
    if (offlineAvailable !== undefined) {
      if (!(await isAdminRequest(request))) {
        return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
      }
      const patchSessionUser = await getSessionUser(request);
      const patchPerms = await getRequestPermissions(request);
      const docSection = snap.data()!.section || 'personal';
      if (!patchPerms || !canViewSection(patchSessionUser?.role || '', patchPerms, docSection)) {
        return NextResponse.json({ error: 'You do not have access to this document.' }, { status: 403 });
      }
      updates.offlineAvailable = !!offlineAvailable;
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 });
    }

    await ref.update(updates);
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[family-docs PATCH Error]', err);
    return NextResponse.json({ error: 'Failed to update document.' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  const delPerms = await getRequestPermissions(request);
  const delSessionUser = await getSessionUser(request);
  if (!delPerms || !canDelete(delPerms)) {
    return NextResponse.json({ error: 'You do not have permission to delete documents.' }, { status: 403 });
  }
  try {
    const { docId } = await request.json();
    if (!docId) {
      return NextResponse.json({ error: 'docId is required.' }, { status: 400 });
    }
    const db = getAdminDb();
    const docSnap = await db.collection('family_docs').doc(docId).get();
    if (docSnap.exists) {
      const docSection = docSnap.data()!.section || 'personal';
      if (!canViewSection(delSessionUser?.role || '', delPerms, docSection)) {
        return NextResponse.json({ error: 'You do not have access to this document.' }, { status: 403 });
      }
    }
    await db.collection('family_docs').doc(docId).delete();
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[family-docs DELETE Error]', err);
    return NextResponse.json({ error: 'Failed to delete document metadata.' }, { status: 500 });
  }
}
