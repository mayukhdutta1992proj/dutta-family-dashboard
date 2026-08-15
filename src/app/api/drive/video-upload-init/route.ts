// src/app/api/drive/video-upload-init/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Step 1 of the large-video upload flow: creates a Google Drive resumable
// upload session and returns its URL to the browser, which then uploads
// the actual file bytes DIRECTLY to Google (see src/lib/videoUpload.ts on
// the client side) — this server never touches the file data itself,
// which is what makes multi-GB uploads possible on serverless hosting.
//
// This route only does small, fast things: pick which Drive account to use
// (respecting category rules like Photos/Videos never using Drive A),
// resolve/create the destination folder, and ask Google for a session URL.
// All of that completes in well under a second regardless of the video's
// eventual size.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest, getSessionUser, getRequestPermissions } from '@/lib/authGuard';
import { getDriveAccessToken, getActiveUploadAccountId, createResumableUploadSession } from '@/lib/googleDrive';
import { getCategorySettings, getSectionSettings, getOrCreateFolder } from '@/lib/driveFolders';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { canUpload, canViewSection, MediaSection } from '@/lib/permissions';

const MAX_VIDEO_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB ceiling

// Session cookie only carries name/role, not email — look up the member's
// email from Firestore so we know where to send the completion notice.
async function getUploaderEmail(name: string): Promise<string | null> {
  if (name === 'Admin') return null;
  try {
    const db = getAdminDb();
    const snap = await db.collection('authorised_users').where('name', '==', name).limit(1).get();
    return snap.empty ? null : (snap.docs[0].data().email as string);
  } catch {
    return null;
  }
}

export async function POST(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  const perms = await getRequestPermissions(request);
  if (!perms || !canUpload(perms)) {
    return NextResponse.json({ error: 'You do not have permission to upload documents.' }, { status: 403 });
  }
  try {
    const {
      fileName, mimeType, fileSizeBytes,
      docName, category, relatedTo, expiryDate, appointmentDateTime, section, subfolder,
      resolvedFolderId, resolvedAccountId,
    } = await request.json();

    if (!fileName || !mimeType || !fileSizeBytes || !docName || !category || !section) {
      return NextResponse.json({ error: 'Missing required fields.' }, { status: 400 });
    }
    if (typeof section !== 'string' || !section.trim()) {
      return NextResponse.json({ error: 'Invalid section.' }, { status: 400 });
    }
    if (fileSizeBytes > MAX_VIDEO_BYTES) {
      return NextResponse.json({ error: 'File too large. Maximum size is 10 GB.' }, { status: 400 });
    }
    const sessionUser = await getSessionUser(request);
    const uploaderName = sessionUser?.name || 'Unknown';

    // Can't upload into a section you can't even see — this is the same
    // permission that gates whether the section's tab shows up at all.
    // A subfolder lives INSIDE a section's own Drive tree, so this single
    // check already covers it too — there's no separate subfolder
    // permission to bypass.
    if (!canViewSection(sessionUser?.role || '', perms, section as MediaSection)) {
      return NextResponse.json({ error: `You do not have access to the ${section} section.` }, { status: 403 });
    }

    // Sanitize the freeform subfolder name — same character rules as
    // categories, and capped to a sane length.
    const cleanSubfolder = typeof subfolder === 'string' ? subfolder.trim().replace(/[\/\\]/g, '-').slice(0, 60) : '';

    let accountId: string;
    let folderId: string;

    if (resolvedFolderId && resolvedAccountId) {
      // Already resolved ONCE for this whole upload batch by
      // /api/drive/resolve-upload-folder, and handed identically to
      // every file in the batch — reuse it directly instead of
      // resolving it again here. Resolving per-file was the actual bug:
      // when several files in one batch each call this route at nearly
      // the same instant (which the client deliberately does, for
      // parallel upload speed), getOrCreateFolder's search-then-create
      // has no locking between concurrent requests, so more than one of
      // them could see "doesn't exist yet" before any finished creating
      // it — producing several duplicate Drive folders of the same
      // name, with files splitting across them. A single-file upload
      // never hit this (nothing to race against), which is why it
      // wasn't caught until multiple files landed in the same new
      // subfolder at once.
      accountId = resolvedAccountId;
      folderId = resolvedFolderId;
    } else {
      // No pre-resolved folder supplied (single-file upload, or any
      // other caller) — resolve it here exactly as before.
      try {
        const { excludeDefaultDrive } = await getCategorySettings(category);
        accountId = await getActiveUploadAccountId(false, excludeDefaultDrive);
      } catch (err: any) {
        return NextResponse.json({ error: err.message || 'No suitable Drive account available.' }, { status: 400 });
      }

      const accessToken = await getDriveAccessToken(accountId);
      const { driveFolder } = await getCategorySettings(category);
      const rootId = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
      // Each section is an entirely separate folder tree under the app
      // root — this is what guarantees a document in one section can
      // never physically end up reachable from another section's
      // listing, not just hidden by a UI filter. Resolved dynamically,
      // so a newly-added section works immediately with no code change.
      const { driveFolder: sectionFolderName } = await getSectionSettings(section);
      const sectionId = await getOrCreateFolder(accessToken, sectionFolderName, rootId);
      // Category sits directly under the section; an optional subfolder
      // sits INSIDE the category, as the innermost level of all —
      // section → category → [subfolder] → file. A member without
      // access to a section can't reach anything under it, category and
      // subfolder both included, since the section check above already
      // blocks the whole tree.
      let categoryId = await getOrCreateFolder(accessToken, driveFolder, sectionId);
      if (cleanSubfolder) {
        categoryId = await getOrCreateFolder(accessToken, cleanSubfolder, categoryId);
      }
      folderId = categoryId;
    }

    const safeName = `${Date.now()}_${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const uploadUrl = await createResumableUploadSession(accountId, safeName, mimeType, fileSizeBytes, folderId);

    // Stash everything finalize will need once the browser reports the
    // upload as complete — avoids re-trusting client-supplied metadata a
    // second time at that point.
    const db = getAdminDb();
    const pendingRef = await db.collection('pending_video_uploads').add({
      docName, category, relatedTo: relatedTo || 'All', section, subfolder: cleanSubfolder || null,
      expiryDate: expiryDate || null,
      appointmentDateTime: appointmentDateTime || null,
      uploaderName,
      uploaderEmail: await getUploaderEmail(uploaderName),
      fileName: safeName,
      originalFileName: fileName,
      mimeType,
      driveAccountId: accountId,
      createdAt: new Date(),
      status: 'uploading',
    });

    return NextResponse.json({ uploadUrl, driveAccountId: accountId, pendingUploadId: pendingRef.id });
  } catch (err: any) {
    console.error('[video-upload-init Error]', err);
    return NextResponse.json({ error: err.message || 'Failed to start video upload.' }, { status: 500 });
  }
}
