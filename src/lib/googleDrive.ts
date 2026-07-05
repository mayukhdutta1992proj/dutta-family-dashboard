// src/lib/googleDrive.ts
// ─────────────────────────────────────────────────────────────────────────────
// Multi-account Google Drive support. The family started with one Drive
// account (the original .env.local-based one, referred to everywhere as
// the 'default' account); System Admin can connect additional Google
// accounts from the Family page whenever storage fills up.
//
// GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET belong to THIS APP's own OAuth
// registration in Google Cloud Console and are shared across every
// connected account — only the refresh_token differs per Google account
// authorised, and those extra ones live in Firestore (collection:
// drive_accounts), not .env.local, so adding one doesn't need a redeploy.
//
// Existing documents keep working untouched: any family_docs record with
// no driveAccountId (or driveAccountId === 'default') is assumed to live
// in the original account — no data migration needed.
// ─────────────────────────────────────────────────────────────────────────────

import { getAdminDb } from './firebaseAdmin';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=storageQuota';
export const DEFAULT_ACCOUNT_ID = 'default';

// Free-tier Drive storage is 15GB; stop using an account once it's this
// close to full, leaving a safety margin rather than upload failures.
const STORAGE_SAFETY_MARGIN = 0.95;

// Avoids checking storage quota (an extra Drive API call) on every single
// upload — the "which account should new uploads go to" decision is cached
// briefly and only re-checked after it expires or an upload actually fails.
const ACTIVE_ACCOUNT_CACHE_MS = 10 * 60 * 1000; // 10 minutes
let activeAccountCache: { accountId: string; checkedAt: number } | null = null;

interface DriveAccount {
  id: string;
  label: string;
  refreshToken: string;
}

async function getRefreshTokenForAccount(accountId: string): Promise<string> {
  if (accountId === DEFAULT_ACCOUNT_ID) {
    return process.env.GOOGLE_REFRESH_TOKEN!;
  }
  const db = getAdminDb();
  const snap = await db.collection('drive_accounts').doc(accountId).get();
  if (!snap.exists) throw new Error(`Drive account "${accountId}" not found.`);
  return snap.data()!.refreshToken as string;
}

/** Gets a live access token for a specific Drive account (or the default one if omitted). */
export async function getDriveAccessToken(accountId: string = DEFAULT_ACCOUNT_ID): Promise<string> {
  const refreshToken = await getRefreshTokenForAccount(accountId);
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      refresh_token: refreshToken,
      grant_type:    'refresh_token',
    }),
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`OAuth token error for account "${accountId}": ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

/** Returns { usedBytes, limitBytes } for a given Drive account. */
export async function getStorageUsage(accountId: string): Promise<{ usedBytes: number; limitBytes: number }> {
  const accessToken = await getDriveAccessToken(accountId);
  const res = await fetch(DRIVE_ABOUT_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json();
  const quota = data.storageQuota || {};
  return {
    usedBytes: Number(quota.usage || 0),
    limitBytes: Number(quota.limit || 15 * 1024 * 1024 * 1024), // Drive free tier default
  };
}

async function listAllAccounts(): Promise<DriveAccount[]> {
  const db = getAdminDb();
  const snap = await db.collection('drive_accounts').orderBy('addedAt', 'asc').get();
  const extra = snap.docs.map((doc) => ({
    id: doc.id,
    label: doc.data().label as string,
    refreshToken: doc.data().refreshToken as string,
  }));
  return [{ id: DEFAULT_ACCOUNT_ID, label: 'Original Drive', refreshToken: '' }, ...extra];
}

/**
 * TESTING AID: lets System Admin force the next upload(s) to go to a
 * specific account, regardless of actual storage levels — so the
 * rotation feature can be verified without needing 15GB of real files.
 * Stored in Firestore (not in-memory) so it persists across serverless
 * function instances. Not meant for normal day-to-day use — see the
 * "Force next upload" control in the Family page's Storage panel.
 */
export async function getForcedAccountOverride(): Promise<string | null> {
  try {
    const db = getAdminDb();
    const snap = await db.collection('drive_accounts_config').doc('override').get();
    return snap.exists ? (snap.data()?.forcedAccountId || null) : null;
  } catch {
    return null;
  }
}

export async function setForcedAccountOverride(accountId: string | null): Promise<void> {
  const db = getAdminDb();
  await db.collection('drive_accounts_config').doc('override').set({ forcedAccountId: accountId });
}

/**
 * Picks which Drive account new uploads should go to: the first
 * (in connection order, default first) that isn't close to full. Cached
 * briefly so this doesn't add a quota-check round-trip to every upload.
 */
export async function getActiveUploadAccountId(forceRefresh = false): Promise<string> {
  const override = await getForcedAccountOverride();
  if (override) return override; // testing override takes priority over everything

  if (!forceRefresh && activeAccountCache && Date.now() - activeAccountCache.checkedAt < ACTIVE_ACCOUNT_CACHE_MS) {
    return activeAccountCache.accountId;
  }

  const accounts = await listAllAccounts();
  for (const account of accounts) {
    try {
      const { usedBytes, limitBytes } = await getStorageUsage(account.id);
      if (usedBytes < limitBytes * STORAGE_SAFETY_MARGIN) {
        activeAccountCache = { accountId: account.id, checkedAt: Date.now() };
        return account.id;
      }
    } catch (err) {
      console.warn(`[googleDrive] Could not check storage for account "${account.id}", skipping`, err);
    }
  }

  // Every connected account is full (or unreachable) — fall back to the
  // default and let the upload itself fail with a clear error, rather than
  // silently picking nothing.
  activeAccountCache = { accountId: DEFAULT_ACCOUNT_ID, checkedAt: Date.now() };
  return DEFAULT_ACCOUNT_ID;
}

/** Forces the next upload to re-check quota instead of trusting the cache — used after a storage-full error. */
export function invalidateActiveAccountCache() {
  activeAccountCache = null;
}

/** True if a Drive API error response indicates the account is out of storage. */
export function isStorageQuotaError(errBody: any): boolean {
  const reason = errBody?.error?.errors?.[0]?.reason || errBody?.error?.message || '';
  return /quota|storage/i.test(String(reason));
}
