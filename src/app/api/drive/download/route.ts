// src/app/api/drive/download/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Proxies file downloads through our own server so we can force a real
// "Save As" download via Content-Disposition — Google's raw Drive URLs let
// browsers decide, and browsers render images/PDFs inline in a new tab
// instead of downloading them, regardless of the URL used.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getDriveAccessToken, DEFAULT_ACCOUNT_ID } from '@/lib/googleDrive';
import { isAuthenticatedRequest, getSessionUser, getRequestPermissions } from '@/lib/authGuard';
import { canDownload, canViewSection } from '@/lib/permissions';
import { getAdminDb } from '@/lib/firebaseAdmin';

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  const perms = await getRequestPermissions(request);
  const sessionUser = await getSessionUser(request);
  if (!perms || !canDownload(perms)) {
    return NextResponse.json({ error: 'You do not have permission to download documents.' }, { status: 403 });
  }
  try {
    const fileId         = request.nextUrl.searchParams.get('fileId');
    const filename       = request.nextUrl.searchParams.get('filename') || 'download';
    const driveAccountId = request.nextUrl.searchParams.get('driveAccountId') || DEFAULT_ACCOUNT_ID;

    if (!fileId) {
      return NextResponse.json({ error: 'fileId is required.' }, { status: 400 });
    }

    // Downloading by file ID directly bypassed the section restriction
    // entirely before this check existed — a generic docAccess level was
    // enough, regardless of which section the file actually belonged to.
    // Look up the document's actual section and verify access to THAT
    // specific section, not just permission to download in general.
    const db = getAdminDb();
    const docSnap = await db.collection('family_docs').where('storagePath', '==', fileId).limit(1).get();
    if (!docSnap.empty) {
      const docSection = docSnap.docs[0].data().section || 'personal';
      if (!canViewSection(sessionUser?.role || '', perms, docSection)) {
        return NextResponse.json({ error: 'You do not have access to this document.' }, { status: 403 });
      }
    }

    const accessToken = await getDriveAccessToken(driveAccountId);

    const fileRes = await fetch(`${DRIVE_FILES_URL}/${fileId}?alt=media`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!fileRes.ok || !fileRes.body) {
      return NextResponse.json({ error: 'Failed to fetch file from Drive.' }, { status: 502 });
    }

    const contentType = fileRes.headers.get('content-type') || 'application/octet-stream';

    // Force a real download regardless of file type (image, PDF, etc.)
    return new NextResponse(fileRes.body, {
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
      },
    });
  } catch (err: any) {
    console.error('[Drive Download Error]', err);
    return NextResponse.json({ error: 'Download failed.' }, { status: 500 });
  }
}
