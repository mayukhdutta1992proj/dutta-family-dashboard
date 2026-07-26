#!/usr/bin/env node
// scripts/fix-drive-locations.js
// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME SCRIPT — for the specific case where a document's Firestore
// record already has `section` set, but its actual file in Google Drive
// was never physically moved into the matching Personal/Others folder
// tree (e.g. if an earlier, Firestore-only version of the migration
// script ran before the Drive-moving logic existed).
//
// Unlike migrate-docs-to-personal.js (which only touches documents
// missing a `section` field), this checks EVERY document's actual current
// Drive parent folder against what its `section` value says it should be,
// and moves it only if it's actually in the wrong place. Safe to run
// repeatedly — anything already correctly placed is left untouched.
//
// Usage:
//   node scripts/fix-drive-locations.js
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

async function getCategoryFolderName(category) {
  const snap = await db.collection('doc_categories').where('name', '==', category).limit(1).get();
  if (!snap.empty) return snap.docs[0].data().driveFolder || category;
  return 'Other';
}

async function main() {
  const snap = await db.collection('family_docs').get();
  // Only documents that actually have a file to check/move — file-less
  // appointment entries have nothing in Drive at all.
  const docs = snap.docs.filter((doc) => !!doc.data().storagePath);

  if (docs.length === 0) {
    console.log('\n✅  No documents with files to check.\n');
    process.exit(0);
  }

  console.log(`\nChecking ${docs.length} document(s) against their expected Drive location...\n`);

  let moved = 0, alreadyCorrect = 0, failed = 0;
  const folderCache = {}; // `${accountId}::${section}::${category}` -> folderId

  for (const doc of docs) {
    const data = doc.data();
    const accountId = data.driveAccountId || 'default';
    const section = data.section === 'others' ? 'others' : 'personal'; // matches the app's own fallback default
    const sectionFolderName = section === 'personal' ? 'Personal' : 'Others';

    try {
      const accessToken = await getAccessToken(accountId);

      const cacheKey = `${accountId}::${section}::${data.category}`;
      let targetFolderId = folderCache[cacheKey];
      if (!targetFolderId) {
        const rootId = await getOrCreateFolder(accessToken, 'DuttaFamilyDashboard');
        const sectionId = await getOrCreateFolder(accessToken, sectionFolderName, rootId);
        const folderName = await getCategoryFolderName(data.category);
        targetFolderId = await getOrCreateFolder(accessToken, folderName, sectionId);
        folderCache[cacheKey] = targetFolderId;
      }

      const getRes = await fetch(`${DRIVE_FILES_URL}/${data.storagePath}?fields=parents`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const getData = await getRes.json();
      if (!getRes.ok) throw new Error(`Could not read file: ${JSON.stringify(getData)}`);
      const currentParents = getData.parents || [];

      if (currentParents.includes(targetFolderId)) {
        alreadyCorrect++;
        continue; // already exactly where it should be — nothing to do
      }

      const updateRes = await fetch(
        `${DRIVE_FILES_URL}/${data.storagePath}?addParents=${targetFolderId}&removeParents=${currentParents.join(',')}&fields=id,parents`,
        { method: 'PATCH', headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const updateData = await updateRes.json();
      if (!updateRes.ok) throw new Error(`Could not move file: ${JSON.stringify(updateData)}`);

      moved++;
      console.log(`  ✓ Moved: ${data.docName || doc.id} → ${sectionFolderName}/${data.category}`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${data.docName || doc.id}: ${err.message}`);
    }
  }

  console.log(`\n✅  Done. Moved ${moved}, already correct ${alreadyCorrect}, failed ${failed}.\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('\n❌  Failed:', err);
  process.exit(1);
});
