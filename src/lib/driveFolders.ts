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
