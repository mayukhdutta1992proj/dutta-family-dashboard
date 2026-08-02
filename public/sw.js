// public/sw.js
// ─────────────────────────────────────────────────────────────────────────────
// Caches the APP SHELL (full-page navigations + static build assets) so the
// app can cold-launch with zero network — e.g. reopened from the home screen
// while offline, or after the browser's own HTTP cache was cleared. This is a
// different, lower layer than src/lib/offlineCache.ts, which caches individual
// DOCUMENT files an admin flagged for offline viewing; that logic is untouched
// and still entirely in charge of which documents are viewable offline. This
// worker only makes sure the app itself can boot far enough for that logic to
// run.
//
// SCOPE IS DELIBERATELY NARROW, and that's load-bearing, not just tidy:
//   - Only `request.mode === 'navigate'` (a genuine full-document browser
//     navigation) is treated as a page to cache/serve offline.
//   - Only /_next/static/* (content-hashed, immutable build output) is
//     treated as a cacheable static asset.
//   - Everything else — this specifically INCLUDES Next.js App Router's own
//     internal fetches to page URLs during client-side navigation (RSC
//     payload requests, prefetches — same URL as the page, different
//     `Accept`/`RSC` headers, NOT navigation-mode) — is passed straight
//     through untouched. An earlier version of this file intercepted same-
//     origin GETs by URL alone, which caught these internal Next.js fetches
//     too and corrupted the client-side router (silent hangs on normal
//     online navigation, not just an offline edge case). Do not widen this
//     back to "any same-origin GET" without accounting for that.
//   - /api/* is NEVER cached or intercepted — every API route must always
//     either hit the real network or fail visibly, so the existing client-
//     side logic (AuthContext.tsx's checkSession, offlineCache.ts) keeps
//     working exactly as it already does when a fetch fails while offline.
//
// CACHE_VERSION must be bumped whenever this file's caching *logic* changes
// (not on every deploy — content-hashed /_next/static/ URLs already change
// per build, so stale JS is never an issue there). See PROJECT_MEMORY.md §12
// for why version-tagging a cache like this matters — the pdf.worker.min.mjs
// offline-cache bug earlier was exactly this same mistake made once already.
// ─────────────────────────────────────────────────────────────────────────────

const CACHE_VERSION = 'v2';
const SHELL_CACHE = `dutta-app-shell-${CACHE_VERSION}`;
const OFFLINE_FALLBACK_PAGE = '/controller';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith('dutta-app-shell-') && name !== SHELL_CACHE)
          .map((name) => caches.delete(name))
      );
      await self.clients.claim();
    })()
  );
});

function isCacheableRequest(request, url) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith('/api/')) return false;
  if (request.mode === 'navigate') return true;
  if (url.pathname.startsWith('/_next/static/')) return true;
  return false;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (!isCacheableRequest(request, url)) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);

      try {
        // Network-first: anyone online always gets the current version;
        // this cache is purely a fallback for when the network fails.
        const fresh = await fetch(request);
        if (fresh.ok) cache.put(request, fresh.clone());
        return fresh;
      } catch {
        const cached = await cache.match(request);
        if (cached) return cached;

        // A navigation to a page we've never cached, while offline — fall
        // back to the app shell so the person lands somewhere usable
        // (with a signed-in session restored from localStorage, per
        // AuthContext.tsx) rather than a browser-native offline error page.
        if (request.mode === 'navigate') {
          const shellFallback = await cache.match(OFFLINE_FALLBACK_PAGE);
          if (shellFallback) return shellFallback;
        }

        throw new Error('offline and not cached');
      }
    })()
  );
});
