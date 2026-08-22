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

// Drive's query language requires single quotes and backslashes inside a
// string literal to be escaped — an UNescaped name (e.g. a subfolder
// typed as "Mayukh's Documents", which is literally the example the
// upload form's own placeholder text suggests) breaks the search query
// silently. Google returns either zero results or an API error for the
// malformed query, which getOrCreateFolder previously read as "this
// folder doesn't exist yet" — so it created a new one, and did so AGAIN
// on every subsequent upload to that same subfolder name, since the
// search never succeeded. This was the dominant real-world cause of
// "multiple separate subfolders of the same name," well beyond the pure
// timing race handled by the lock below.
function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// Deterministic, Firestore-doc-ID-safe key for the (parentId, name) pair
// a folder resolution is for — used purely to coordinate concurrent
// resolution attempts (see getOrCreateFolder below), not as a general
// hashing utility. A short numeric hash sidesteps every Firestore
// document-ID restriction (no '/', length ceiling, reserved patterns)
// regardless of what characters or length a user-typed subfolder name
// has, without needing to special-case any of them individually.
function folderLockKey(parentId: string | undefined, name: string): string {
  const raw = `${parentId || 'root'}::${name}`;
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = (hash * 31 + raw.charCodeAt(i)) | 0;
  }
  return `folder_${Math.abs(hash)}_${raw.length}`;
}

const LOCK_STALE_MS = 30_000;        // a claim older than this with no result is assumed abandoned (crashed/timed-out request) and may be re-claimed
const LOCK_POLL_INTERVAL_MS = 400;
const LOCK_POLL_TIMEOUT_MS = 20_000; // how long a "loser" waits for the winner before just resolving it itself

// The actual Drive search-then-create — kept separate from
// getOrCreateFolder so the coordination logic below can wrap it without
// duplicating the Drive API calls themselves.
async function resolveOrCreateFolderOnDrive(accessToken: string, name: string, parentId?: string): Promise<string> {
  const escapedName = escapeDriveQueryValue(name);
  const parentClause = parentId ? ` and '${parentId}' in parents` : '';
  const q = `name='${escapedName}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentClause}`;

  // orderBy=createdTime ensures that IF more than one folder with this
  // name already exists in this parent (e.g. a pre-existing duplicate
  // from before this fix, or another edge case outside this app's own
  // coordination — Drive doesn't enforce name uniqueness the way a
  // normal filesystem does), everyone consistently converges on the SAME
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

/**
 * Resolves a folder by (name, parent), creating it if it doesn't exist —
 * with a Firestore-backed guarantee that two concurrent calls for the
 * EXACT SAME (parentId, name) never both create a duplicate, no matter
 * which two requests they came from (same upload batch, two different
 * browser tabs, two different people uploading around the same moment).
 *
 * Drive's own API has no atomic "create if not exists" operation, so this
 * uses a Firestore transaction purely as a coordination lock: whichever
 * concurrent caller's transaction commits first "wins" and does the real
 * Drive search+create; everyone else waits for that result instead of
 * racing their own independent Drive search. Once resolved, the result is
 * cached in the same lock document, so every LATER call for this same
 * folder is a single fast Firestore read — no repeat Drive search at all.
 */
export async function getOrCreateFolder(
  accessToken: string,
  name: string,
  parentId?: string
): Promise<string> {
  const db = getAdminDb();
  const lockRef = db.collection('drive_folder_locks').doc(folderLockKey(parentId, name));

  const cached = await lockRef.get();
  const cachedData = cached.data();
  if (cached.exists && cachedData?.status === 'done' && cachedData.folderId) {
    // Verify the cached folder still exists in Drive before trusting it —
    // it could have been deleted by a migration script's cleanup, by hand
    // in Drive's UI, or by a deleteFolderIfEmpty call whose cache-
    // invalidation step failed. Without this check, a stale cached ID
    // causes every subsequent upload to that folder path to fail with a
    // 404 ("File not found") when Drive rejects the nonexistent parent.
    // This is a lightweight call (just `fields=id,trashed`, no file
    // content) — negligible overhead per cache hit vs. the full folder-
    // search the non-cached path does.
    try {
      const verifyRes = await fetch(
        `${DRIVE_FILES_URL}/${cachedData.folderId}?fields=id,trashed`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (verifyRes.ok) {
        const verifyData = await verifyRes.json();
        if (!verifyData.trashed) {
          return cachedData.folderId as string; // still exists and not trashed — safe to use
        }
      }
      // Folder is gone (404) or trashed — invalidate the stale cache
      // entry and fall through to re-resolve from scratch below.
      await lockRef.delete().catch(() => {});
    } catch {
      // Network/API error during verification — don't fail the whole
      // upload over a cache-validation check; fall through to the normal
      // resolution path which will either find the folder or create it.
      await lockRef.delete().catch(() => {});
    }
  }

  const won = await db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const data = snap.data();
    const isStalePending = data?.status === 'pending' && data?.claimedAt && Date.now() - data.claimedAt > LOCK_STALE_MS;
    if (!snap.exists || isStalePending || data?.status === 'failed') {
      tx.set(lockRef, { status: 'pending', claimedAt: Date.now(), name, parentId: parentId || null });
      return true;
    }
    return false;
  });

  if (!won) {
    // Another concurrent request is already resolving this exact folder
    // — wait for it rather than racing it with a second independent
    // Drive search+create.
    const deadline = Date.now() + LOCK_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS));
      const snap = await lockRef.get();
      const data = snap.data();
      if (data?.status === 'done' && data.folderId) return data.folderId as string;
      if (data?.status === 'failed') break; // the winner gave up — fall through and try ourselves below
    }
    // Timed out (or the winner failed) — fall through and resolve it
    // ourselves. Worst case here matches the ORIGINAL pre-fix behavior
    // (a possible duplicate under truly pathological timing), never
    // worse than before this fix existed.
  }

  try {
    const resolvedId = await resolveOrCreateFolderOnDrive(accessToken, name, parentId);
    await lockRef.set({ status: 'done', folderId: resolvedId, name, parentId: parentId || null, resolvedAt: Date.now() }, { merge: true });
    return resolvedId;
  } catch (err) {
    await lockRef.set({ status: 'failed', name, parentId: parentId || null, failedAt: Date.now() }, { merge: true }).catch(() => {});
    throw err;
  }
}

/**
 * Deletes a folder if (and only if) it currently has nothing inside it —
 * called after moving or deleting a file, so category/subfolder folders
 * don't accumulate as empty clutter in Drive once their last document is
 * gone. Silently does nothing (and returns false) if the folder still has
 * contents, doesn't exist, or the check/delete fails — never blocks or
 * fails the calling operation over this cleanup step.
 *
 * Returns true only when the folder was actually empty and successfully
 * deleted — callers that need to walk further UP the folder tree (see
 * cleanupEmptyFolderChain below) use this to know whether it's worth
 * checking the next level up at all.
 */
export async function deleteFolderIfEmpty(accessToken: string, folderId: string): Promise<boolean> {
  try {
    const checkRes = await fetch(
      `${DRIVE_FILES_URL}?q=${encodeURIComponent(`'${folderId}' in parents and trashed=false`)}&fields=files(id)&pageSize=1&spaces=drive`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const checkData = await checkRes.json();
    if (checkData.files?.length > 0) return false; // still has something in it

    const delRes = await fetch(`${DRIVE_FILES_URL}/${folderId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (delRes.status !== 204 && delRes.status !== 404) return false; // delete itself failed

    // The folder is gone from Drive — clear its cached lock entry too
    // (see getOrCreateFolder above), so a later upload reusing the same
    // subfolder/category name correctly re-resolves (and, if needed,
    // re-creates) it instead of trusting a stale cached ID that no
    // longer exists. Best-effort: doesn't catch a folder deleted by
    // hand directly in Drive's own UI outside this app, which has no
    // way to notify this cache — a much rarer path than this app's own
    // routine empty-folder cleanup.
    try {
      const db = getAdminDb();
      const staleLock = await db.collection('drive_folder_locks').where('folderId', '==', folderId).limit(1).get();
      if (!staleLock.empty) await staleLock.docs[0].ref.delete();
    } catch (err) {
      console.warn('[deleteFolderIfEmpty] cache invalidation failed, leaving stale cache entry', err);
    }

    return true;
  } catch (err) {
    console.warn('[deleteFolderIfEmpty] cleanup check/delete failed, leaving folder in place', err);
    return false;
  }
}

/**
 * Walks UP the folder tree from `startFolderId`, deleting each folder in
 * turn IF (and only if) it's now empty, stopping as soon as one level
 * isn't empty (nothing above an occupied folder can be safely removed
 * either) — or once `maxLevels` folders have been checked, whichever
 * comes first.
 *
 * THE BOUND IS SAFETY-CRITICAL: this exists specifically to close the gap
 * where deleting the last file in a SUBFOLDER left the subfolder itself
 * behind (only its direct parent — the category folder — was ever
 * checked before this). But the same walk, unbounded, would eventually
 * reach and potentially delete a SECTION folder — sections are
 * persistent, admin-managed structure that must always exist even when
 * momentarily empty, never ephemeral like a category or subfolder.
 *
 * Callers MUST pass maxLevels based on whether the affected document
 * actually had a subfolder set:
 *   - No subfolder:  maxLevels = 1  (category only; its parent is the
 *                     section folder itself, which this must never touch)
 *   - Has subfolder: maxLevels = 2  (category, then the subfolder above
 *                     it; the subfolder's own parent is the section
 *                     folder, one level beyond this bound)
 * Passing an unbounded/larger value here would risk deleting a section
 * folder once every category beneath it happened to be empty at once —
 * don't do that.
 */
export async function cleanupEmptyFolderChain(accessToken: string, startFolderId: string | undefined, maxLevels: number): Promise<void> {
  let currentId = startFolderId;
  let levels = 0;

  while (currentId && levels < maxLevels) {
    // Note this folder's own parent BEFORE possibly deleting it — once
    // deleted, there'd be nothing left to query for its parents.
    let parentId: string | undefined;
    try {
      const parentRes = await fetch(`${DRIVE_FILES_URL}/${currentId}?fields=parents`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const parentData = await parentRes.json();
      parentId = (parentData.parents || [])[0];
    } catch {
      parentId = undefined;
    }

    const wasDeleted = await deleteFolderIfEmpty(accessToken, currentId);
    if (!wasDeleted) break; // still has contents (or the delete failed) — nothing above it can be empty either

    currentId = parentId;
    levels++;
  }
}
