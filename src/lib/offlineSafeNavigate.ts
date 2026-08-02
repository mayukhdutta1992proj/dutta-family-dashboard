// src/lib/offlineSafeNavigate.ts
// ─────────────────────────────────────────────────────────────────────────────
// Next.js's client-side router (router.push/replace) fetches the destination
// page's RSC payload over the network — while offline, that fetch just fails
// and the router silently stays on the current page. The app-shell service
// worker (public/sw.js) deliberately does not intercept these RSC fetches
// (doing so previously corrupted normal online routing — see
// PROJECT_MEMORY.md §12), so they can't be served from cache either.
//
// A full navigation (window.location.href) instead issues a `mode: 'navigate'`
// request, which the service worker DOES correctly serve from its cached app
// shell. Use this wherever a navigation needs to keep working offline —
// which, in this app, is everywhere a signed-in member moves between pages.
// ─────────────────────────────────────────────────────────────────────────────

interface RouterLike {
  push: (path: string) => void;
  replace: (path: string) => void;
}

export function offlineSafeNavigate(router: RouterLike, path: string, opts?: { replace?: boolean }) {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    window.location.href = path;
    return;
  }
  if (opts?.replace) {
    router.replace(path);
  } else {
    router.push(path);
  }
}
