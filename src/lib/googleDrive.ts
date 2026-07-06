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

// Separate cache slots for normal routing (starts from Drive A) vs
// "exclude Drive A" routing (Photos/Videos-style categories) — these are
// different eligible-account sets and must never share one cached decision.
const ACTIVE_ACCOUNT_CACHE_MS = 10 * 60 * 1000; // 10 minutes
let activeAccountCache: { accountId: string; checkedAt: number } | null = null;
let activeAccountCacheExcludeDefault: { accountId: string; checkedAt: number } | null = null;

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
 * Picks which Drive account new uploads should go to: the first eligible
 * one (in connection order) that isn't close to full. Cached briefly so
 * this doesn't add a quota-check round-trip to every upload.
 *
 * excludeDefault: when true (categories like Photos/Videos flagged with
 * excludeDefaultDrive), Drive A is never considered at all — even if it
 * has plenty of room. If no OTHER account is connected or all are full,
 * this throws rather than silently falling back to Drive A, since that
 * would violate the whole point of the exclusion.
 */
export async function getActiveUploadAccountId(forceRefresh = false, excludeDefault = false): Promise<string> {
  const override = await getForcedAccountOverride();
  if (override) {
    if (excludeDefault && override === DEFAULT_ACCOUNT_ID) {
      throw new Error('The testing override is forcing uploads to Drive A, but this category is not allowed to use Drive A. Set the override to a different drive or back to Auto.');
    }
    return override; // testing override takes priority over everything else
  }

  const cache = excludeDefault ? activeAccountCacheExcludeDefault : activeAccountCache;
  if (!forceRefresh && cache && Date.now() - cache.checkedAt < ACTIVE_ACCOUNT_CACHE_MS) {
    return cache.accountId;
  }

  const allAccounts = await listAllAccounts();
  const candidates = excludeDefault ? allAccounts.filter((a) => a.id !== DEFAULT_ACCOUNT_ID) : allAccounts;

  for (const account of candidates) {
    try {
      const { usedBytes, limitBytes } = await getStorageUsage(account.id);
      if (usedBytes < limitBytes * STORAGE_SAFETY_MARGIN) {
        const result = { accountId: account.id, checkedAt: Date.now() };
        if (excludeDefault) activeAccountCacheExcludeDefault = result; else activeAccountCache = result;
        return account.id;
      }
    } catch (err) {
      console.warn(`[googleDrive] Could not check storage for account "${account.id}", skipping`, err);
    }
  }

  if (excludeDefault) {
    // No secondary drive available — do NOT fall back to Drive A, that
    // would silently break the "never store in the original drive" rule.
    throw new Error('Storage full');
  }

  // Normal categories: every connected account is full (or unreachable) —
  // fall back to the default and let the upload itself fail with a clear
  // error, rather than silently picking nothing.
  activeAccountCache = { accountId: DEFAULT_ACCOUNT_ID, checkedAt: Date.now() };
  return DEFAULT_ACCOUNT_ID;
}

/** Forces the next upload to re-check quota instead of trusting the cache — used after a storage-full error. */
export function invalidateActiveAccountCache() {
  activeAccountCache = null;
  activeAccountCacheExcludeDefault = null;
}

/**
 * Creates a Google Drive RESUMABLE upload session and returns the unique
 * session URL Google gives back. The browser then uploads the actual file
 * bytes DIRECTLY to that URL in chunks — our server never touches the file
 * data at all, which is what makes large video uploads possible despite
 * Vercel's serverless request-size/memory/timeout limits (a few MB and a
 * few seconds respectively) — those limits only apply to requests THIS
 * server handles, not to the browser's direct connection to Google.
 *
 * The returned URL is safe to hand to the browser: it only permits
 * completing this one specific upload into an already-designated file slot
 * in our own Drive folder — it never exposes our OAuth client secret or
 * refresh token, and can't be used for anything else.
 */
export async function createResumableUploadSession(
  accountId: string,
  fileName: string,
  mimeType: string,
  fileSizeBytes: number,
  parentFolderId: string
): Promise<string> {
  const accessToken = await getDriveAccessToken(accountId);

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(fileSizeBytes),
      },
      body: JSON.stringify({ name: fileName, parents: [parentFolderId] }),
    }
  );

  const sessionUrl = res.headers.get('Location');
  if (!res.ok || !sessionUrl) {
    const body = await res.text();
    throw new Error(`Failed to create resumable upload session: ${body}`);
  }
  return sessionUrl;
}

/** True if a Drive API error response indicates the account is out of storage. */
export function isStorageQuotaError(errBody: any): boolean {
  const reason = errBody?.error?.errors?.[0]?.reason || errBody?.error?.message || '';
  return /quota|storage/i.test(String(reason));
}
