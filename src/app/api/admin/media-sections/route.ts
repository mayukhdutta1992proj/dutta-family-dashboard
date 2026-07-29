// src/app/api/admin/media-sections/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Manages the Media/Files section list (Personal, Others, and any
// admin-added ones) from Firestore instead of a hardcoded pair, so new
// sections can be added without a redeploy — mirrors doc_categories.
//
// Collection: media_sections/{autoId}
//   { name, icon, driveFolder, createdAt }
//
// Any authenticated member can read (needed to render tabs and the
// upload form). Only admin can add. Admin-role members automatically get
// access to every section, including newly-added ones — enforced at the
// permission-check level (canViewSection), not stored per-admin here.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAuthenticatedRequest, isAdminRequest, isSystemAdminRequest, getSessionUser, getRequestPermissions } from '@/lib/authGuard';
import { getDriveAccessToken } from '@/lib/googleDrive';
import { getOrCreateFolder, getCategorySettings, getSectionSettings, deleteFolderIfEmpty } from '@/lib/driveFolders';
import { canViewSection } from '@/lib/permissions';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const sessionUser = await getSessionUser(request);
    const perms = await getRequestPermissions(request);

    const db = getAdminDb();
    const snap = await db.collection('media_sections').orderBy('createdAt', 'asc').get();
    const sections = snap.docs
      .map((doc): any => {
        const data = doc.data();
        return {
          id: doc.id,
          ...data,
          createdAt: data.createdAt?.toDate?.().toISOString() || null,
        };
      })
      // Never listed for anyone (member or admin) without access to it —
      // someone without Personal access shouldn't even know the section
      // exists, let alone see it in a tab list, an access-control
      // checklist, or a merge-target dropdown.
      .filter((s: any) => !perms || canViewSection(sessionUser?.role || '', perms, s.name));
    return NextResponse.json({ sections });
  } catch (err: any) {
    console.error('[media-sections GET Error]', err);
    return NextResponse.json({ error: 'Failed to load sections.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const { name, icon } = await request.json();
    const trimmedName = (name || '').trim();

    if (!trimmedName) {
      return NextResponse.json({ error: 'Section name is required.' }, { status: 400 });
    }

    const db = getAdminDb();

    // Prevent duplicate section names (case-insensitive)
    const existing = await db.collection('media_sections').get();
    const dup = existing.docs.some((d) => d.data().name.toLowerCase() === trimmedName.toLowerCase());
    if (dup) {
      return NextResponse.json({ error: 'A section with this name already exists.' }, { status: 409 });
    }

    const ref = await db.collection('media_sections').add({
      name: trimmedName,
      icon: icon || '📁',
      // The actual Drive folder name for this section — sanitized the
      // same way categories are, so it's always a valid folder name.
      driveFolder: trimmedName.replace(/[^a-zA-Z0-9 _-]/g, '') || trimmedName,
      createdAt: new Date(),
    });

    return NextResponse.json({ ok: true, id: ref.id });
  } catch (err: any) {
    console.error('[media-sections POST Error]', err);
    return NextResponse.json({ error: 'Failed to add section.' }, { status: 500 });
  }
}

// DELETE — remove a section entirely. Every document currently in it must
// go somewhere: either merged into an existing section (files physically
// moved in Drive, Firestore records updated) or permanently deleted
// (files AND records removed — irreversible). System Admin only, given
// how consequential this is — this isn't routine content management like
// adding a section, it's closer to the sensitivity of removing a member.
export async function DELETE(request: NextRequest) {
  if (!(await isSystemAdminRequest(request))) {
    return NextResponse.json({ error: 'Only the system Admin account can remove a section.' }, { status: 403 });
  }
  try {
    const { sectionId, action, mergeIntoSectionId } = await request.json();
    if (!sectionId || (action !== 'merge' && action !== 'delete')) {
      return NextResponse.json({ error: 'sectionId and a valid action (merge/delete) are required.' }, { status: 400 });
    }

    const db = getAdminDb();
    const sectionRef = db.collection('media_sections').doc(sectionId);
    const sectionSnap = await sectionRef.get();
    if (!sectionSnap.exists) {
      return NextResponse.json({ error: 'Section not found.' }, { status: 404 });
    }
    const sectionName = sectionSnap.data()!.name as string;

    // Never allow removing the last remaining section — there'd be
    // nowhere for anyone's documents to live, including future uploads.
    const allSections = await db.collection('media_sections').get();
    if (allSections.size <= 1) {
      return NextResponse.json({ error: 'Cannot remove the last section. Add another one first.' }, { status: 400 });
    }

    let targetSection: { id: string; name: string } | null = null;
    if (action === 'merge') {
      if (!mergeIntoSectionId) {
        return NextResponse.json({ error: 'Choose which section to merge these documents into.' }, { status: 400 });
      }
      if (mergeIntoSectionId === sectionId) {
        return NextResponse.json({ error: 'Cannot merge a section into itself.' }, { status: 400 });
      }
      const targetSnap = await db.collection('media_sections').doc(mergeIntoSectionId).get();
      if (!targetSnap.exists) {
        return NextResponse.json({ error: 'The section to merge into was not found.' }, { status: 404 });
      }
      targetSection = { id: mergeIntoSectionId, name: targetSnap.data()!.name };
    }

    const docsSnap = await db.collection('family_docs').where('section', '==', sectionName).get();

    let processed = 0, failed = 0;
    const folderCache: Record<string, string> = {};
    const sectionRootByAccount: Record<string, string> = {}; // accountId -> this section's OLD root folder ID, tracked for cleanup below

    for (const doc of docsSnap.docs) {
      const data = doc.data();
      try {
        if (data.storagePath) {
          const accountId = data.driveAccountId || 'default';
          const accessToken = await getDriveAccessToken(accountId);

          // Track the OLD section's own root folder for this account too
          // (separate from the category subfolder cache below), so it can
          // be cleaned up once everything's been moved/deleted out of it.
          if (!sectionRootByAccount[accountId]) {
            const rootId = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
            const { driveFolder: oldSectionFolder } = await getSectionSettings(sectionName);
            sectionRootByAccount[accountId] = await getOrCreateFolder(accessToken, oldSectionFolder, rootId);
          }

          if (action === 'delete') {
            // Permanently removes the file from Drive — irreversible.
            await fetch(`https://www.googleapis.com/drive/v3/files/${data.storagePath}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${accessToken}` },
            });
          } else if (targetSection) {
            const cacheKey = `${accountId}::${targetSection.name}::${data.category}`;
            let categoryFolderId = folderCache[cacheKey];
            if (!categoryFolderId) {
              const rootId = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
              const { driveFolder: targetSectionFolder } = await getSectionSettings(targetSection.name);
              const targetSectionId = await getOrCreateFolder(accessToken, targetSectionFolder, rootId);
              const { driveFolder: categoryFolder } = await getCategorySettings(data.category);
              categoryFolderId = await getOrCreateFolder(accessToken, categoryFolder, targetSectionId);
              folderCache[cacheKey] = categoryFolderId;
            }

            const getRes = await fetch(`https://www.googleapis.com/drive/v3/files/${data.storagePath}?fields=parents`, {
              headers: { Authorization: `Bearer ${accessToken}` },
            });
            const getData = await getRes.json();
            const currentParents = (getData.parents || []).join(',');
            await fetch(
              `https://www.googleapis.com/drive/v3/files/${data.storagePath}?addParents=${categoryFolderId}&removeParents=${currentParents}`,
              { method: 'PATCH', headers: { Authorization: `Bearer ${accessToken}` } }
            );
          }
        }

        if (action === 'delete') {
          await doc.ref.delete();
        } else if (targetSection) {
          await doc.ref.update({ section: targetSection.name });
        }
        processed++;
      } catch (err) {
        console.error(`[media-sections DELETE] failed for doc ${doc.id}`, err);
        failed++;
      }
    }

    // Clean up the old section's folder tree — but ONLY if every document
    // was successfully processed. If anything failed, leave the folder in
    // place rather than risk deleting stray content that a failed move
    // never actually got out of it.
    if (failed === 0) {
      for (const [accountId, folderId] of Object.entries(sectionRootByAccount)) {
        try {
          const accessToken = await getDriveAccessToken(accountId);
          // Category subfolders inside it are individually empty by now
          // (their one-and-only files were moved/deleted above); clear
          // those out first, then the section root itself.
          const childRes = await fetch(
            `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`'${folderId}' in parents and trashed=false`)}&fields=files(id)&spaces=drive`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          const childData = await childRes.json();
          for (const child of childData.files || []) {
            await deleteFolderIfEmpty(accessToken, child.id);
          }
          await deleteFolderIfEmpty(accessToken, folderId);
        } catch (err) {
          console.warn('[media-sections DELETE] section folder cleanup failed (non-critical)', err);
        }
      }
    }

    // Strip this section from every member's sectionAccess so no stale
    // reference lingers once the section itself is gone.
    const membersSnap = await db.collection('authorised_users').get();
    await Promise.all(
      membersSnap.docs.map(async (m) => {
        const perms = m.data().permissions;
        if (perms?.sectionAccess?.includes(sectionName)) {
          await m.ref.update({ 'permissions.sectionAccess': perms.sectionAccess.filter((s: string) => s !== sectionName) });
        }
      })
    );

    await sectionRef.delete();

    return NextResponse.json({ ok: true, processed, failed });
  } catch (err: any) {
    console.error('[media-sections DELETE Error]', err);
    return NextResponse.json({ error: 'Failed to remove section.' }, { status: 500 });
  }
}
