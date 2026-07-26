// src/app/api/drive/delete/route.ts
// Permanently deletes a file from Google Drive by its file ID.
// Requires the "Full" document access level (admins always qualify).

import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest, getSessionUser, getRequestPermissions } from '@/lib/authGuard';
import { getDriveAccessToken, DEFAULT_ACCOUNT_ID } from '@/lib/googleDrive';
import { canDelete, canViewSection } from '@/lib/permissions';
import { getAdminDb } from '@/lib/firebaseAdmin';

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';

export async function DELETE(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  const perms = await getRequestPermissions(request);
  const sessionUser = await getSessionUser(request);
  if (!perms || !canDelete(perms)) {
    return NextResponse.json({ error: 'You do not have permission to delete documents.' }, { status: 403 });
  }
  try {
    const { fileId, driveAccountId } = await request.json();
    if (!fileId) return NextResponse.json({ error: 'Missing fileId' }, { status: 400 });

    // Same check as download — deleting by file ID directly bypassed the
    // section restriction before this existed.
    const db = getAdminDb();
    const docSnap = await db.collection('family_docs').where('storagePath', '==', fileId).limit(1).get();
    if (!docSnap.empty) {
      const docSection = docSnap.docs[0].data().section || 'personal';
      if (!canViewSection(sessionUser?.role || '', perms, docSection)) {
        return NextResponse.json({ error: 'You do not have access to this document.' }, { status: 403 });
      }
    }

    const accessToken = await getDriveAccessToken(driveAccountId || DEFAULT_ACCOUNT_ID);

    const res = await fetch(`${DRIVE_FILES_URL}/${fileId}`, {
      method:  'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    // 204 No Content = success; 404 = already gone (treat as success)
    if (res.status !== 204 && res.status !== 404) {
      const body = await res.text();
      throw new Error(`Drive delete failed (${res.status}): ${body}`);
    }

    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error('[Drive Delete Error]', err);
    return NextResponse.json({ error: err.message || 'Delete failed' }, { status: 500 });
  }
}
