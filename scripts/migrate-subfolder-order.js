#!/usr/bin/env node
// scripts/migrate-subfolder-order.js
// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME SCRIPT — restructures existing Drive files for documents that
// have a `subfolder` set, from the OLD hierarchy order:
//   DuttaFamilyDashboard/{Section}/{Subfolder}/{Category}/{file}
// into the NEW, correct order:
//   DuttaFamilyDashboard/{Section}/{Category}/{Subfolder}/{file}
//
// Only affects documents whose Firestore `family_docs` record has a
// non-empty `subfolder` field — documents without a subfolder were never
// affected by the ordering bug and are left untouched. Safe to run more
// than once: anything already in the new structure is detected and
// skipped (alreadyCorrect), not re-moved.
//
// Usage:
//   node scripts/migrate-subfolder-order.js --dry-run   (preview only, moves nothing)
//   node scripts/migrate-subfolder-order.js              (moves files for real)
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: '.env.local' });
const admin = require('firebase-admin');

const DRY_RUN = process.argv.includes('--dry-run');

const privateKey = (process.env.FIREBASE_ADMIN_PRIVATE_KEY || '').replace(/\\n/g, '\n');

if (!process.env.FIREBASE_ADMIN_PROJECT_ID || !process.env.FIREBASE_ADMIN_CLIENT_EMAIL || !privateKey) {
  console.log('\n❌  Missing FIREBASE_ADMIN_* variables in .env.local.\n');
  process.exit(1);
}
if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.GOOGLE_REFRESH_TOKEN) {
  console.log('\n❌  Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN in .env.local.\n');
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
    clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
    privateKey,
  }),
});

const db = admin.firestore();

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';

const accessTokenCache = {};

async function getAccessToken(accountId) {
  if (accessTokenCache[accountId]) return accessTokenCache[accountId];

  let refreshToken;
  if (!accountId || accountId === 'default') {
    refreshToken = process.env.GOOGLE_REFRESH_TOKEN;
  } else {
    const snap = await db.collection('drive_accounts').doc(accountId).get();
    if (!snap.exists) throw new Error(`Drive account "${accountId}" not found in Firestore.`);
    refreshToken = snap.data().refreshToken;
  }

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error(`OAuth token error for account "${accountId}": ${JSON.stringify(data)}`);
  accessTokenCache[accountId] = data.access_token;
  return data.access_token;
}

async function getOrCreateFolder(accessToken, name, parentId) {
  const parentClause = parentId ? ` and '${parentId}' in parents` : '';
  const q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentClause}`;
  const searchRes = await fetch(`${DRIVE_FILES_URL}?q=${encodeURIComponent(q)}&fields=files(id)&spaces=drive`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const searchData = await searchRes.json();
  if (searchData.files?.length > 0) return searchData.files[0].id;

  const createRes = await fetch(DRIVE_FILES_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', ...(parentId ? { parents: [parentId] } : {}) }),
  });
  const createData = await createRes.json();
  if (!createData.id) throw new Error(`Failed to create folder "${name}": ${JSON.stringify(createData)}`);
  return createData.id;
}

// Deletes a folder only if it's currently empty — used to clean up the
// OLD subfolder-then-category path once every file has been moved out of
// it. Mirrors src/lib/driveFolders.ts's own deleteFolderIfEmpty, kept as
// a standalone copy here since this script runs outside the Next.js app.
async function deleteFolderIfEmpty(accessToken, folderId) {
  try {
    const checkRes = await fetch(
      `${DRIVE_FILES_URL}?q=${encodeURIComponent(`'${folderId}' in parents and trashed=false`)}&fields=files(id)&pageSize=1&spaces=drive`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const checkData = await checkRes.json();
    if (checkData.files?.length > 0) return false;

    const delRes = await fetch(`${DRIVE_FILES_URL}/${folderId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    return delRes.status === 204 || delRes.status === 404;
  } catch {
    return false;
  }
}

async function getSectionFolderName(sectionName) {
  const snap = await db.collection('media_sections').where('name', '==', sectionName || 'personal').limit(1).get();
  if (!snap.empty) return snap.docs[0].data().driveFolder || sectionName;
  return sectionName || 'Personal';
}

async function getCategoryFolderName(category) {
  const snap = await db.collection('doc_categories').where('name', '==', category).limit(1).get();
  if (!snap.empty) return snap.docs[0].data().driveFolder || category;
  return 'Other';
}

async function main() {
  if (DRY_RUN) {
    console.log('\n🔍  DRY RUN MODE — no files or folders will actually be moved or deleted.\n');
  }

  const snap = await db.collection('family_docs').get();
  // Only documents with BOTH a subfolder AND an actual file to move —
  // documents with no subfolder were never affected by the old ordering
  // bug, and file-less appointment entries have nothing in Drive at all.
  const docs = snap.docs.filter((doc) => !!doc.data().subfolder && !!doc.data().storagePath);

  if (docs.length === 0) {
    console.log('\n✅  No documents with a subfolder to migrate.\n');
    process.exit(0);
  }

  console.log(`Found ${docs.length} document(s) with a subfolder to check...\n`);

  let moved = 0, alreadyCorrect = 0, failed = 0;
  const newFolderCache = {}; // `${accountId}::${section}::${category}::${subfolder}` -> new (correct) folderId
  const oldSubfolderIds = new Set(); // (accountId::folderId) markers for OLD subfolder-level folders, cleaned up at the end once empty

  for (const doc of docs) {
    const data = doc.data();
    const accountId = data.driveAccountId || 'default';
    const section = data.section || 'personal';

    try {
      const accessToken = await getAccessToken(accountId);

      const cacheKey = `${accountId}::${section}::${data.category}::${data.subfolder}`;
      let newFolderId = newFolderCache[cacheKey];
      if (!newFolderId) {
        const rootId = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
        const sectionFolderName = await getSectionFolderName(section);
        const sectionId = await getOrCreateFolder(accessToken, sectionFolderName, rootId);
        const categoryFolderName = await getCategoryFolderName(data.category);
        // NEW order: section → category → subfolder
        const categoryId = await getOrCreateFolder(accessToken, categoryFolderName, sectionId);
        newFolderId = await getOrCreateFolder(accessToken, data.subfolder, categoryId);
        newFolderCache[cacheKey] = newFolderId;
      }

      const getRes = await fetch(`${DRIVE_FILES_URL}/${data.storagePath}?fields=parents`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const getData = await getRes.json();
      if (!getRes.ok) throw new Error(`Could not read file: ${JSON.stringify(getData)}`);
      const currentParents = getData.parents || [];

      if (currentParents.includes(newFolderId)) {
        alreadyCorrect++;
        continue; // already in the new structure — nothing to do
      }

      const oldParentId = currentParents[0]; // the OLD category folder (itself nested under the OLD subfolder) — noted for cleanup below

      if (DRY_RUN) {
        console.log(`  [DRY RUN] Would move: "${data.docName || doc.id}" → ${section}/${data.category}/${data.subfolder}`);
        moved++;
        continue;
      }

      const updateRes = await fetch(
        `${DRIVE_FILES_URL}/${data.storagePath}?addParents=${newFolderId}&removeParents=${currentParents.join(',')}&fields=id,parents`,
        { method: 'PATCH', headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const updateData = await updateRes.json();
      if (!updateRes.ok) throw new Error(`Could not move file: ${JSON.stringify(updateData)}`);

      moved++;
      console.log(`  ✓ Moved: "${data.docName || doc.id}" → ${section}/${data.category}/${data.subfolder}`);

      // Track the OLD category folder for cleanup once every file has
      // been moved out of it and its parent (the OLD subfolder) too.
      if (oldParentId) oldSubfolderIds.add(`${accountId}::${oldParentId}`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${data.docName || doc.id}: ${err.message}`);
    }
  }

  // Cleanup pass — for every OLD category folder touched above, delete it
  // if now empty, then check its parent (the OLD subfolder) and delete
  // that too if now empty. Never walks further up than that (never
  // reaches the section folder) — same bound as the app's own
  // cleanupEmptyFolderChain in src/lib/driveFolders.ts.
  if (!DRY_RUN && oldSubfolderIds.size > 0) {
    console.log(`\nCleaning up ${oldSubfolderIds.size} old (now possibly empty) folder(s)...\n`);
    for (const marker of oldSubfolderIds) {
      const [accountId, oldCategoryFolderId] = marker.split('::');
      try {
        const accessToken = await getAccessToken(accountId);

        // Note the old category folder's own parent (the old subfolder)
        // BEFORE possibly deleting it.
        let oldSubfolderParentId;
        try {
          const parentRes = await fetch(`${DRIVE_FILES_URL}/${oldCategoryFolderId}?fields=parents`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          const parentData = await parentRes.json();
          oldSubfolderParentId = (parentData.parents || [])[0];
        } catch {
          oldSubfolderParentId = undefined;
        }

        const categoryDeleted = await deleteFolderIfEmpty(accessToken, oldCategoryFolderId);
        if (categoryDeleted && oldSubfolderParentId) {
          await deleteFolderIfEmpty(accessToken, oldSubfolderParentId);
        }
      } catch (err) {
        console.warn(`  (cleanup for ${oldCategoryFolderId} failed, non-critical): ${err.message}`);
      }
    }
  }

  const prefix = DRY_RUN ? '[DRY RUN] ' : '';
  console.log(`\n${prefix}✅  Done. ${DRY_RUN ? 'Would move' : 'Moved'} ${moved}, already correct ${alreadyCorrect}, failed ${failed}.\n`);
  if (DRY_RUN) {
    console.log('This was a dry run — nothing was actually moved or deleted. Re-run without --dry-run to apply.\n');
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('\n❌  Migration failed:', err);
  process.exit(1);
});
