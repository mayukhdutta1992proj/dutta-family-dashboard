# Transport Log

Tracks every move of prod-ready changes from the working copy
(`C:\Users\Mayuk\Downloads\New folder\dutta-dashboard`) to the live git repo
(`D:\Family-Final\dutta-dashboard`, remote: `github.com/mayukhdutta1992proj/dutta-family-dashboard`,
Vercel auto-deploys `main`).

Per the 2-step delivery model: all fixes, redos, trials, and testing happen
in the working copy first. Nothing moves to `D:\Family-Final\dutta-dashboard`
until it's prod-ready — build, `tsc --noEmit`, and lint all clean, and the
user has confirmed it's ready to transport. `PROJECT_MEMORY.md` §10 points
here for the latest transported state rather than duplicating this history.

Each entry: sequential Transport #, date, what moved, verification status at
time of transport, and any notes.

---

## Transport #0 (informal, pre-log)

**Date:** on/before 2026-08-02
**What:** Next.js 14→16 upgrade, Firebase/firebase-admin upgrades, 48 lint-error fixes, `middleware.ts`→`proxy.ts` rename, root folder sanitization, Firebase config reorg (`firebase/` subfolder), and the PDF worker cache-versioning fix were all present in `D:\Family-Final\dutta-dashboard` by the time this log was created, via a sync mechanism outside this tracked process (predates the transport log's existence).
**Verification:** Confirmed working as of 2026-08-02 — `npm run build`, `npx tsc --noEmit`, and `npm run lint` all clean in `D:\Family-Final\dutta-dashboard`.
**Notes:** Retroactively logged for continuity. Transport numbering starts at #1 for anything moved going forward.

---

## Transport #1

**Date:** 2026-08-02
**What:** Everything since Transport #0 — the app-shell offline-relaunch Service Worker (`public/sw.js`, registered from `src/contexts/AuthContext.tsx`), its fix for a real bug found during testing (an earlier version intercepted Next.js's internal RSC fetches and corrupted client-side routing — narrowed to only genuine navigations + `/_next/static/*`), the `tests/mobile/` Playwright projects (real WebKit + Chromium mobile viewports) and its two test files, a stale `manifest.json` shortcut fix (`/family` → `/media-files`), the `family-docs.spec.ts` emoji-selector fix (from the spawned follow-up task), and this transport-log workflow itself (`TRANSPORT_LOG.md`, the 2-step delivery model documented in `CLAUDE.md`/`PROJECT_MEMORY.md`).
**Method:** `robocopy /MIR` from the working copy to `D:\Family-Final\dutta-dashboard`, excluding `node_modules`, `.next`, `.git`, `.claude`, `test-results`, `playwright-report`, and both real `.env.local`/`.env.test` (left untouched at the destination — already present there with matching real credentials). Dry-run (`/L`) previewed first to confirm no unexpected deletions before executing for real.
**Verification:** `npm install`, `npx tsc --noEmit`, `npm run build`, and `npm run lint` all clean in `D:\Family-Final\dutta-dashboard` after the sync.
**Notes:** Not committed or pushed — working tree only, per instruction to only move files, not commit. `git status` in `D:\Family-Final\dutta-dashboard` shows the full diff, ready for the user to review/commit when they choose.
