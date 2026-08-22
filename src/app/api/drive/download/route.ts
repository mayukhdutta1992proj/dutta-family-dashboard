// src/app/api/drive/download/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Proxies file downloads through our own server so we can force a real
// "Save As" download via Content-Disposition — Google's raw Drive URLs let
// browsers decide, and browsers render images/PDFs inline in a new tab
// instead of downloading them, regardless of the URL used.
//
// Also supports HTTP Range requests (forwarded to Drive, and the resulting
// 206 Partial Content response forwarded back) — this is what lets a
// native <video> element STREAM a video file, requesting only the bytes
// it needs as playback progresses, rather than requiring the entire file
// downloaded into memory before playback can start at all. Without this,
// "View" on even a moderately large video would hang indefinitely trying
// to fetch the whole file as one Blob first — video was never designed to
// be viewed that way. See DocumentViewerModal.tsx and media-files/page.tsx
// (DocCard's handleView) for the client side of this.
//
// `?inline=1` switches Content-Disposition from "attachment" to "inline"
// — used specifically when this URL is handed to a <video> element's src
// (streaming/in-page playback) rather than a real Download click (which
// omits this param and keeps forcing a Save As dialog, unchanged).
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
    const inline         = request.nextUrl.searchParams.get('inline') === '1';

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

    // Forward the browser's Range header (if any) to Drive as-is — this
    // is what a <video> element sends when seeking, or even just starting
    // playback (browsers commonly open with a Range request for the first
    // chunk rather than requesting the whole file up front).
    const rangeHeader = request.headers.get('range');
    const driveHeaders: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
    if (rangeHeader) driveHeaders['Range'] = rangeHeader;

    const fileRes = await fetch(`${DRIVE_FILES_URL}/${fileId}?alt=media`, {
      headers: driveHeaders,
    });

    // 206 = a Range request was honored; 200 = full-file response (no
    // Range was requested, or Drive ignored it) — both are valid success
    // cases here, unlike the plain !fileRes.ok check this replaced.
    if ((!fileRes.ok && fileRes.status !== 206) || !fileRes.body) {
      return NextResponse.json({ error: 'Failed to fetch file from Drive.' }, { status: 502 });
    }

    const contentType = fileRes.headers.get('content-type') || 'application/octet-stream';
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(filename)}"`,
      // Tells the browser this endpoint supports Range requests at all —
      // without this, some browsers won't bother trying to seek/stream
      // and will fall back to requesting the entire file.
      'Accept-Ranges': 'bytes',
    };
    const contentRange = fileRes.headers.get('content-range');
    const contentLength = fileRes.headers.get('content-length');
    if (contentRange) headers['Content-Range'] = contentRange;
    if (contentLength) headers['Content-Length'] = contentLength;

    // Passes through Drive's actual status (200 or 206) — a video element
    // depends on genuinely seeing 206 Partial Content to know streaming
    // is working, not just to receive the right bytes.
    return new NextResponse(fileRes.body, {
      status: fileRes.status,
      headers,
    });
  } catch (err: any) {
    console.error('[Drive Download Error]', err);
    return NextResponse.json({ error: 'Download failed.' }, { status: 500 });
  }
}
