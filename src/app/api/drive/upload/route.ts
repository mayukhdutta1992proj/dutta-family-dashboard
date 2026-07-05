// src/app/api/drive/upload/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Server-side API route — files never touch the client's Drive directly.
// Automatically picks whichever connected Drive account has room (see
// src/lib/googleDrive.ts) — starting with the original account, then any
// extra ones System Admin has connected, so uploads keep working
// transparently once one account fills up. Family members never see or
// choose an account; this is entirely automatic.
//
// Security model:
//   • Refresh tokens are server-only, never sent to the browser
//   • Files shared as "anyone with link can view" (URLs are 40-char random IDs,
//     stored in Firestore behind auth rules — effectively private)
//   • Max file size: 20 MB
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest } from '@/lib/authGuard';
import { getDriveAccessToken, getActiveUploadAccountId, invalidateActiveAccountCache, isStorageQuotaError } from '@/lib/googleDrive';
import { getAdminDb } from '@/lib/firebaseAdmin';

const DRIVE_FILES_URL  = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

// ── Category → Drive folder lookup (Firestore-backed, admin-manageable) ─────

async function getDriveFolderForCategory(categoryName: string): Promise<string> {
  try {
    const db = getAdminDb();
    const snap = await db.collection('doc_categories')
      .where('name', '==', categoryName)
      .limit(1)
      .get();
    if (!snap.empty) {
      return snap.docs[0].data().driveFolder || categoryName;
    }
  } catch (err) {
    console.warn('[getDriveFolderForCategory] lookup failed, falling back to "Other"', err);
  }
  return 'Other';
}

// ── Folder helper — find or create ───────────────────────────────────────────

async function getOrCreateFolder(
  accessToken: string,
  name: string,
  parentId?: string
): Promise<string> {
  const parentClause = parentId ? ` and '${parentId}' in parents` : '';
  const q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentClause}`;

  const searchRes = await fetch(
    `${DRIVE_FILES_URL}?q=${encodeURIComponent(q)}&fields=files(id)&spaces=drive`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const searchData = await searchRes.json();

  if (searchData.files?.length > 0) return searchData.files[0].id as string;

  const createRes = await fetch(DRIVE_FILES_URL, {
    method:  'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.folder',
      ...(parentId ? { parents: [parentId] } : {}),
    }),
  });
  const createData = await createRes.json();
  if (!createData.id) throw new Error(`Failed to create folder "${name}": ${JSON.stringify(createData)}`);
  return createData.id as string;
}

// ── Actual upload attempt against ONE specific account ──────────────────────

async function attemptUpload(accountId: string, file: File, category: string, fileName: string) {
  const accessToken = await getDriveAccessToken(accountId);

  const rootId    = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
  const subFolder = await getDriveFolderForCategory(category);
  const folderId  = await getOrCreateFolder(accessToken, subFolder, rootId);

  const safeName   = `${Date.now()}_${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const fileBuffer = await file.arrayBuffer();

  const boundary   = '-------DuttaDashboardBoundary';
  const delimiter  = `\r\n--${boundary}\r\n`;
  const closeDelim = `\r\n--${boundary}--`;

  const metadataStr = JSON.stringify({ name: safeName, parents: [folderId] });
  const metadataPart = `Content-Type: application/json; charset=UTF-8\r\n\r\n${metadataStr}`;
  const mediaPart = `Content-Type: ${file.type}\r\n\r\n`;

  const metadataBytes = new TextEncoder().encode(delimiter + metadataPart + delimiter + mediaPart);
  const closeBytes    = new TextEncoder().encode(closeDelim);

  const combined = new Uint8Array(metadataBytes.length + fileBuffer.byteLength + closeBytes.length);
  combined.set(metadataBytes, 0);
  combined.set(new Uint8Array(fileBuffer), metadataBytes.length);
  combined.set(closeBytes, metadataBytes.length + fileBuffer.byteLength);

  const uploadRes = await fetch(DRIVE_UPLOAD_URL, {
    method:  'POST',
    headers: {
      Authorization:  `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary="${boundary}"`,
    },
    body: combined,
  });

  const uploadData = await uploadRes.json();
  if (!uploadRes.ok || !uploadData.id) {
    const quotaError = isStorageQuotaError(uploadData);
    const err: any = new Error(`Drive upload failed: ${JSON.stringify(uploadData)}`);
    err.isQuotaError = quotaError;
    throw err;
  }

  // Share as "anyone with the link can view"
  await fetch(`${DRIVE_FILES_URL}/${uploadData.id}/permissions`, {
    method:  'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'reader', type: 'anyone' }),
  });

  return uploadData.id as string;
}

// ── POST /api/drive/upload ────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const formData = await request.formData();
    const file     = formData.get('file')     as File   | null;
    const category = formData.get('category') as string | null;
    const fileName = formData.get('fileName') as string | null;

    if (!file || !category || !fileName) {
      return NextResponse.json({ error: 'Missing file, category, or fileName' }, { status: 400 });
    }
    if (file.size > 20 * 1024 * 1024) {
      return NextResponse.json({ error: 'File too large. Maximum size is 20 MB.' }, { status: 400 });
    }

    let accountId = await getActiveUploadAccountId();
    let fileId: string;

    try {
      fileId = await attemptUpload(accountId, file, category, fileName);
    } catch (err: any) {
      // If the chosen account turned out to be full (quota changed since
      // our last cached check), re-evaluate fresh and retry once on
      // whichever account is actually available now — transparent to the
      // person uploading, no manual account-switching ever required.
      if (err.isQuotaError) {
        invalidateActiveAccountCache();
        accountId = await getActiveUploadAccountId(true);
        fileId = await attemptUpload(accountId, file, category, fileName);
      } else {
        throw err;
      }
    }

    return NextResponse.json({
      fileId,
      viewURL:      `https://drive.google.com/file/d/${fileId}/view`,
      downloadURL:  `/api/drive/download?fileId=${fileId}&filename=${encodeURIComponent(fileName)}&driveAccountId=${accountId}`,
      storagePath:  fileId,
      driveAccountId: accountId,
    });
  } catch (err: any) {
    console.error('[Drive Upload Error]', err);
    return NextResponse.json({ error: err.message || 'Upload failed' }, { status: 500 });
  }
}
