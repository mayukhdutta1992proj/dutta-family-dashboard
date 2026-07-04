// src/app/api/drive/upload/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Server-side API route — files never touch the client's Drive directly.
// Uses OAuth refresh token (stored in .env.local) to get short-lived
// access tokens on demand. Scope: drive.file — only touches files this app
// creates. Cannot read, edit, or delete any pre-existing Drive files.
//
// Security model:
//   • Refresh token is server-only (no NEXT_PUBLIC_ prefix — never sent to browser)
//   • Files shared as "anyone with link can view" (URLs are 40-char random IDs,
//     stored in Firestore behind auth rules — effectively private)
//   • Max file size: 20 MB
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest } from '@/lib/authGuard';
import { getDriveAccessToken } from '@/lib/googleDrive';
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

  // Create it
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

// ── POST /api/drive/upload ────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  if (!isAuthenticatedRequest(request)) {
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

    const accessToken = await getDriveAccessToken();

    // Ensure DuttaFamilyDashboard/Category folder structure exists
    const rootId     = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
    const subFolder  = await getDriveFolderForCategory(category);
    const folderId   = await getOrCreateFolder(accessToken, subFolder, rootId);

    // Safe filename with timestamp prefix to avoid collisions
    const safeName   = `${Date.now()}_${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const fileBuffer = await file.arrayBuffer();

    // Multipart upload: metadata + file body
    const boundary  = '-------DuttaDashboardBoundary';
    const delimiter = `\r\n--${boundary}\r\n`;
    const closeDelim = `\r\n--${boundary}--`;

    const metadataStr = JSON.stringify({ name: safeName, parents: [folderId] });
    const metadataPart =
      `Content-Type: application/json; charset=UTF-8\r\n\r\n${metadataStr}`;
    const mediaPart =
      `Content-Type: ${file.type}\r\n\r\n`;

    const metadataBytes = new TextEncoder().encode(delimiter + metadataPart + delimiter + mediaPart);
    const closeBytes    = new TextEncoder().encode(closeDelim);

    const combined = new Uint8Array(
      metadataBytes.length + fileBuffer.byteLength + closeBytes.length
    );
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
    if (!uploadData.id) {
      throw new Error(`Drive upload failed: ${JSON.stringify(uploadData)}`);
    }

    // Share as "anyone with the link can view"
    // URL is 40-char random ID — not guessable; stored behind Firestore auth rules
    await fetch(`${DRIVE_FILES_URL}/${uploadData.id}/permissions`, {
      method:  'POST',
      headers: {
        Authorization:  `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ role: 'reader', type: 'anyone' }),
    });

    return NextResponse.json({
      fileId:      uploadData.id,
      viewURL:     `https://drive.google.com/file/d/${uploadData.id}/view`,
      downloadURL: `/api/drive/download?fileId=${uploadData.id}&filename=${encodeURIComponent(fileName)}`,
      storagePath: uploadData.id, // fileId doubles as storagePath for deletion
    });
  } catch (err: any) {
    console.error('[Drive Upload Error]', err);
    return NextResponse.json({ error: err.message || 'Upload failed' }, { status: 500 });
  }
}
