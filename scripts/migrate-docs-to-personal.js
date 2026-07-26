#!/usr/bin/env node
// scripts/migrate-docs-to-personal.js
// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME SCRIPT — run once after adding the Media/Files Personal/Others
// split. Every document uploaded BEFORE that feature existed has no
// `section` field, and its file physically sits in the OLD Drive folder
// structure (DuttaFamilyDashboard/{Category}/...), not the new
// DuttaFamilyDashboard/Personal/{Category}/... tree.
//
// This script does BOTH things needed to fully migrate each one:
//   1. Physically MOVES the file in Google Drive into the Personal folder
//      tree (works across however many connected Drive accounts a
//      document's file happens to live in).
//   2. Sets section='personal' on its Firestore record.
//
// Safe to run more than once — only touches documents that don't already
// have a `section` field.
//
// Usage:
//   node scripts/migrate-docs-to-personal.js
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: '.env.local' });
const admin = require('firebase-admin');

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

// ── Resolve a refresh token for whichever Drive account a document lives in ──
const accessTokenCache = {}; // accountId -> access_token (per script run)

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

async function moveFileToFolder(accessToken, fileId, newParentId) {
  // Need the file's CURRENT parents first — Drive's move operation is
  // "add this parent, remove these parents", not a simple overwrite.
  const getRes = await fetch(`${DRIVE_FILES_URL}/${fileId}?fields=parents`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const getData = await getRes.json();
  if (!getRes.ok) throw new Error(`Could not read file ${fileId}: ${JSON.stringify(getData)}`);
  const currentParents = (getData.parents || []).join(',');

  const updateRes = await fetch(
    `${DRIVE_FILES_URL}/${fileId}?addParents=${newParentId}&removeParents=${currentParents}&fields=id,parents`,
    { method: 'PATCH', headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const updateData = await updateRes.json();
  if (!updateRes.ok) throw new Error(`Could not move file ${fileId}: ${JSON.stringify(updateData)}`);
}

async function getCategoryFolderName(category) {
  const snap = await db.collection('doc_categories').where('name', '==', category).limit(1).get();
  if (!snap.empty) return snap.docs[0].data().driveFolder || category;
  return 'Other';
}

async function main() {
  const snap = await db.collection('family_docs').get();
  const toMigrate = snap.docs.filter((doc) => !doc.data().section);

  if (toMigrate.length === 0) {
    console.log('\n✅  Nothing to migrate — every document already has a section set.\n');
    process.exit(0);
  }

  console.log(`\nFound ${toMigrate.length} document(s) to migrate to Personal (Drive files + Firestore records)...\n`);

  let moved = 0, skippedNoFile = 0, failed = 0;
  // Cache each account's "Personal" root and per-category subfolder IDs,
  // so repeated documents in the same account/category don't re-resolve
  // the same folder path over and over.
  const folderCache = {}; // `${accountId}::${category}` -> folderId

  for (const doc of toMigrate) {
    const data = doc.data();
    const accountId = data.driveAccountId || 'default';

    try {
      if (data.storagePath) {
        const cacheKey = `${accountId}::${data.category}`;
        let categoryFolderId = folderCache[cacheKey];

        if (!categoryFolderId) {
          const accessToken = await getAccessToken(accountId);
          const rootId = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
          const personalId = await getOrCreateFolder(accessToken, 'Personal', rootId);
          const folderName = await getCategoryFolderName(data.category);
          categoryFolderId = await getOrCreateFolder(accessToken, folderName, personalId);
          folderCache[cacheKey] = categoryFolderId;
        }

        const accessToken = await getAccessToken(accountId);
        await moveFileToFolder(accessToken, data.storagePath, categoryFolderId);
        moved++;
      } else {
        // File-less appointment entries have nothing to move in Drive.
        skippedNoFile++;
      }

      await doc.ref.update({ section: 'personal' });
      console.log(`  ✓ ${data.docName || doc.id}`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${data.docName || doc.id}: ${err.message}`);
    }
  }

  console.log(`\n✅  Done. Moved ${moved} file(s) in Drive, ${skippedNoFile} file-less record(s) updated, ${failed} failed.\n`);
  if (failed > 0) {
    console.log('Failed documents kept their original Firestore section unset — safe to re-run this script to retry just those.\n');
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('\n❌  Migration failed:', err);
  process.exit(1);
});
