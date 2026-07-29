// src/lib/driveFolders.ts
// Shared folder resolution logic for Google Drive uploads — used by both
// the regular (documents, ≤4MB) upload route and the chunked upload route (photos/video).

import { getAdminDb } from './firebaseAdmin';

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';

export async function getCategorySettings(categoryName: string): Promise<{ driveFolder: string; excludeDefaultDrive: boolean }> {
  try {
    const db = getAdminDb();
    const snap = await db.collection('doc_categories')
      .where('name', '==', categoryName)
      .limit(1)
      .get();
    if (!snap.empty) {
      const data = snap.docs[0].data();
      return { driveFolder: data.driveFolder || categoryName, excludeDefaultDrive: !!data.excludeDefaultDrive };
    }
  } catch (err) {
    console.warn('[getCategorySettings] lookup failed, falling back to defaults', err);
  }
  return { driveFolder: 'Other', excludeDefaultDrive: false };
}

// Media/Files sections are a dynamic, admin-managed list (like
// categories) — this resolves a section's NAME to its actual Drive
// folder name, so a newly-added section works correctly with no code
// change needed.
export async function getSectionSettings(sectionName: string): Promise<{ driveFolder: string }> {
  try {
    const db = getAdminDb();
    const snap = await db.collection('media_sections')
      .where('name', '==', sectionName)
      .limit(1)
      .get();
    if (!snap.empty) {
      const data = snap.docs[0].data();
      return { driveFolder: data.driveFolder || sectionName };
    }
  } catch (err) {
    console.warn('[getSectionSettings] lookup failed, falling back to the section name itself', err);
  }
  return { driveFolder: sectionName };
}

export async function getOrCreateFolder(
  accessToken: string,
  name: string,
  parentId?: string
): Promise<string> {
  const parentClause = parentId ? ` and '${parentId}' in parents` : '';
  const q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentClause}`;

  // orderBy=createdTime ensures that IF more than one folder with this
  // name already exists in this parent (e.g. from a race between two
  // near-simultaneous uploads both creating it for the first time at
  // once — Drive doesn't enforce name uniqueness the way a normal
  // filesystem does), everyone consistently converges on the SAME
  // (oldest) folder going forward, rather than files spreading across
  // duplicates depending on which one the API happened to return first.
  const searchRes = await fetch(
    `${DRIVE_FILES_URL}?q=${encodeURIComponent(q)}&fields=files(id,createdTime)&spaces=drive&orderBy=createdTime`,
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

// Deletes a folder if (and only if) it currently has nothing inside it —
// called after moving or deleting a file, so category/section/subfolder
// folders don't accumulate as empty clutter in Drive once their last
// document is gone. Silently does nothing if the folder still has
// contents, doesn't exist, or the check fails — never blocks or fails
// the calling operation over this cleanup step.
export async function deleteFolderIfEmpty(accessToken: string, folderId: string): Promise<void> {
  try {
    const checkRes = await fetch(
      `${DRIVE_FILES_URL}?q=${encodeURIComponent(`'${folderId}' in parents and trashed=false`)}&fields=files(id)&pageSize=1&spaces=drive`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const checkData = await checkRes.json();
    if (checkData.files?.length > 0) return; // still has something in it

    await fetch(`${DRIVE_FILES_URL}/${folderId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (err) {
    console.warn('[deleteFolderIfEmpty] cleanup check/delete failed, leaving folder in place', err);
  }
}
