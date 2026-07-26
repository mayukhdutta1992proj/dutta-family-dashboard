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

    // Pick the right Drive account (respects excludeDefaultDrive on the
    // category, same rule as regular uploads) and resolve its folder.
    let accountId: string;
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
    // root — this is what guarantees a document in one section can never
    // physically end up reachable from another section's listing, not
    // just hidden by a UI filter. Resolved dynamically, so a
    // newly-added section works immediately with no code change.
    const { driveFolder: sectionFolderName } = await getSectionSettings(section);
    let sectionId = await getOrCreateFolder(accessToken, sectionFolderName, rootId);
    // Optional subfolder sits directly under the section, as its own
    // level — a member without access to a section can't reach anything
    // under it, subfolder included, since the section check above already
    // blocks the whole tree.
    if (cleanSubfolder) {
      sectionId = await getOrCreateFolder(accessToken, cleanSubfolder, sectionId);
    }
    const folderId = await getOrCreateFolder(accessToken, driveFolder, sectionId);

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
