// src/lib/offlineCache.ts
// ─────────────────────────────────────────────────────────────────────────────
// Caches the actual file bytes of admin-flagged documents on THIS device,
// using the browser's Cache API, so they can be viewed with no connection.
//
// Deliberately does NOT use a Service Worker — offline availability here
// means "the specific documents an admin flagged, already fetched onto
// this device," not "the whole app works offline." Every View/Download
// action explicitly checks the cache first, rather than trying to
// transparently intercept arbitrary network requests.
//
// Storage is inherently per-device: each family member's own browser
// builds up its own cache over time, the next time they browse the Family
// page while connected. There's no way to "push" a file onto someone
// else's phone in advance.
// ─────────────────────────────────────────────────────────────────────────────

import { DocMetadata } from './firestore';

const CACHE_NAME = 'dutta-offline-docs-v1';

// Keeps offline caching sane on a phone — video is excluded entirely
// (impractically large for this purpose), and anything over this size is
// skipped even if flagged, rather than silently eating someone's storage.
export const OFFLINE_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
const OFFLINE_EXCLUDED_MIME_PREFIXES = ['video/'];

export function isEligibleForOffline(doc: DocMetadata): boolean {
  if (!doc.hasFile && doc.hasFile !== undefined) return false; // file-less appointments
  if (!doc.storagePath) return false;
  if (OFFLINE_EXCLUDED_MIME_PREFIXES.some((p) => (doc.mimeType || '').startsWith(p))) return false;
  const sizeBytes = Number(doc.size || 0);
  if (sizeBytes > OFFLINE_MAX_BYTES) return false;
  return true;
}

function cacheKeyFor(doc: DocMetadata): string {
  // A synthetic, stable key — not the real download URL — so caching
  // survives things like a document moving between Drive accounts.
  return `/offline-doc-cache/${doc.id}`;
}

export async function isCached(doc: DocMetadata): Promise<boolean> {
  if (!('caches' in window)) return false;
  const cache = await caches.open(CACHE_NAME);
  const match = await cache.match(cacheKeyFor(doc));
  return !!match;
}

/** Fetches and caches one document's file bytes on this device. No-ops if offline or already cached. */
export async function cacheDocument(doc: DocMetadata): Promise<boolean> {
  if (!('caches' in window) || !navigator.onLine) return false;
  if (!isEligibleForOffline(doc)) return false;
  if (await isCached(doc)) return true;

  try {
    const url = `/api/drive/download?fileId=${doc.storagePath}&filename=${encodeURIComponent(doc.fileName || 'file')}&driveAccountId=${doc.driveAccountId || 'default'}`;
    const res = await fetch(url);
    if (!res.ok) return false;
    const cache = await caches.open(CACHE_NAME);
    // Cache the response as a synthetic same-origin request so it can be
    // looked up later purely by document ID, independent of the real URL.
    await cache.put(cacheKeyFor(doc), res.clone());
    return true;
  } catch {
    return false; // network hiccup — will simply retry next sync
  }
}

export async function uncacheDocument(doc: DocMetadata): Promise<void> {
  if (!('caches' in window)) return;
  const cache = await caches.open(CACHE_NAME);
  await cache.delete(cacheKeyFor(doc));
}

/** Returns a usable Blob for a cached document, or null if not cached on this device. */
export async function getCachedBlob(doc: DocMetadata): Promise<Blob | null> {
  if (!('caches' in window)) return null;
  const cache = await caches.open(CACHE_NAME);
  const match = await cache.match(cacheKeyFor(doc));
  if (!match) return null;
  return match.blob();
}

/**
 * Call whenever the document list loads or changes. Caches any
 * newly-flagged, eligible documents (only while online — this is a
 * background best-effort sync, not a blocking operation) and cleans up
 * anything no longer flagged, freeing the device's storage.
 */
export async function syncOfflineDocs(docs: DocMetadata[]): Promise<void> {
  if (!('caches' in window) || !navigator.onLine) return;
  try {
    const cache = await caches.open(CACHE_NAME);
    const cachedKeys = await cache.keys();
    const flaggedIds = new Set(docs.filter((d) => d.offlineAvailable).map((d) => d.id));

    // Remove anything cached that's no longer flagged (covers both
    // "admin turned it off" and "the document was deleted entirely").
    await Promise.all(
      cachedKeys.map(async (req) => {
        const match = req.url.match(/\/offline-doc-cache\/(.+)$/);
        const cachedDocId = match ? match[1] : null;
        if (cachedDocId && !flaggedIds.has(cachedDocId)) {
          await cache.delete(req);
        }
      })
    );

    // Cache anything newly flagged that isn't cached yet — sequentially,
    // not all at once, so a large batch doesn't saturate the connection.
    for (const doc of docs) {
      if (doc.offlineAvailable && isEligibleForOffline(doc)) {
        await cacheDocument(doc);
      }
    }
  } catch {
    // Best-effort background sync — a failure here shouldn't disrupt the page.
  }
}
