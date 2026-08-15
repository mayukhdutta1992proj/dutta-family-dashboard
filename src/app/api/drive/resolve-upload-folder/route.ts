// src/app/api/drive/resolve-upload-folder/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Resolves (creating if necessary) the exact Drive folder a BATCH of files
// is about to be uploaded into — section → category → [subfolder] — ONCE,
// before any of the individual per-file uploads start.
//
// Why this exists: video-upload-init resolves this same folder path
// independently for EVERY file in a batch. getOrCreateFolder does a
// search-then-create with no locking between concurrent requests — when
// multiple files in the same batch fire their init calls at nearly the
// same instant (which handleUpload's forEach does deliberately, for
// parallel upload speed), more than one request can see "folder doesn't
// exist yet" before any of them finishes creating it, so each creates its
// own duplicate. This route lets the client resolve the folder ONE time
// for the whole batch, then hand every per-file upload the same already-
// resolved folderId — no race, no duplicates, regardless of batch size.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest, getSessionUser, getRequestPermissions } from '@/lib/authGuard';
import { getDriveAccessToken, getActiveUploadAccountId } from '@/lib/googleDrive';
import { getCategorySettings, getSectionSettings, getOrCreateFolder } from '@/lib/driveFolders';
import { canUpload, canViewSection, MediaSection } from '@/lib/permissions';

export async function POST(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  const perms = await getRequestPermissions(request);
  if (!perms || !canUpload(perms)) {
    return NextResponse.json({ error: 'You do not have permission to upload documents.' }, { status: 403 });
  }
  try {
    const { category, section, subfolder } = await request.json();
    if (!category || !section || typeof section !== 'string' || !section.trim()) {
      return NextResponse.json({ error: 'Missing required fields.' }, { status: 400 });
    }
    const sessionUser = await getSessionUser(request);
    if (!canViewSection(sessionUser?.role || '', perms, section as MediaSection)) {
      return NextResponse.json({ error: `You do not have access to the ${section} section.` }, { status: 403 });
    }

    // Same sanitization rule as video-upload-init — kept in sync
    // deliberately, since this MUST resolve to the identical folder name
    // that init would otherwise have picked independently.
    const cleanSubfolder = typeof subfolder === 'string' ? subfolder.trim().replace(/[\/\\]/g, '-').slice(0, 60) : '';

    const { driveFolder, excludeDefaultDrive } = await getCategorySettings(category);
    const accountId = await getActiveUploadAccountId(false, excludeDefaultDrive);
    const accessToken = await getDriveAccessToken(accountId);

    const rootId = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
    const { driveFolder: sectionFolderName } = await getSectionSettings(section);
    const sectionId = await getOrCreateFolder(accessToken, sectionFolderName, rootId);
    // Same order as video-upload-init's fallback path — section →
    // category → [subfolder], category is the outer/organizing level and
    // subfolder is a further breakdown INSIDE it, not the other way
    // around. See that file's own comment for the full reasoning.
    let folderId = await getOrCreateFolder(accessToken, driveFolder, sectionId);
    if (cleanSubfolder) {
      folderId = await getOrCreateFolder(accessToken, cleanSubfolder, folderId);
    }

    return NextResponse.json({ folderId, driveAccountId: accountId });
  } catch (err: any) {
    console.error('[resolve-upload-folder Error]', err);
    return NextResponse.json({ error: err.message || 'Failed to resolve upload folder.' }, { status: 500 });
  }
}
