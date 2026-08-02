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
 * Returns a usable URL for the pdf.js worker script, guaranteed to work
 * offline once cached — explicitly stored via the Cache API (the same
 * mechanism used for documents above), rather than relying on the
 * browser's own implicit HTTP caching. That distinction matters: relying
 * only on Cache-Control headers doesn't help if the file was never
 * successfully cached before going offline, or in dev mode where caching
 * behavior is less predictable. This is called every time a PDF is
 * viewed, so it also transparently re-caches the worker if it's ever
 * missing (e.g. a fresh browser profile) while online.
 *
 * The cache key is tagged with pdfjs-dist's own version (pass
 * `pdfjsLib.version`). Without this, a version bump would leave every
 * browser that already cached the worker permanently stuck on the old
 * one — pdf.js hard-fails if the main library and worker versions don't
 * match exactly, and nothing here would ever re-fetch to fix it, since a
 * cache hit short-circuits before checking whether it's still current.
 * Tagging the key means a version change is simply a cache miss, which
 * takes the normal re-fetch path below (and cleans up the stale entry).
 */
const WORKER_CACHE_NAME = 'dutta-app-assets-v1';
const WORKER_PATH = '/pdf.worker.min.mjs';

function workerCacheKey(version: string): string {
  return `${WORKER_PATH}?v=${version}`;
}

export async function getPdfWorkerBlobUrl(version: string): Promise<string> {
  const key = workerCacheKey(version);
  if ('caches' in window) {
    try {
      const cache = await caches.open(WORKER_CACHE_NAME);
      let match = await cache.match(key);
      if (!match && navigator.onLine) {
        const res = await fetch(WORKER_PATH);
        if (res.ok) {
          await cache.put(key, res.clone());
          match = res;
          // Drop any previously-cached version so this doesn't grow
          // forever across upgrades — there's only ever one worker in use.
          const staleKeys = (await cache.keys()).filter((req) => req.url.includes(WORKER_PATH) && !req.url.endsWith(key));
          await Promise.all(staleKeys.map((req) => cache.delete(req)));
        }
      }
      if (match) {
        const blob = await match.blob();
        return URL.createObjectURL(blob);
      }
    } catch {
      // Fall through to a direct fetch below
    }
  }
  // No Cache API, or nothing cached and we're offline — fall back to a
  // normal fetch (works fine online; will simply fail offline, same as
  // any genuinely uncached resource would). The version query string also
  // defeats the /pdf.worker.min.mjs route's immutable Cache-Control header
  // on a version change, so this still works even without the Cache API.
  return key;
}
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
