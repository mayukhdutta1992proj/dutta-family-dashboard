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
**Notes:** Not committed or pushed by this process — working tree only, per instruction to only move files, not commit. **Update:** the user subsequently committed and pushed this themselves (commit `ccccaea`, "Version Upgrade to Next.js 16 and bug fixes related to offline mode media"), confirmed live on `origin/main` — Vercel has auto-deployed it. Important: this means production got the Service Worker (`sw.js`) but predates Transport #2 below (the navigation fix), so production had a window where the app-shell could load offline but in-app nav links to it did not work — see Transport #2.

---

## Transport #2

**Date:** 2026-08-02
**What:** `src/lib/offlineSafeNavigate.ts` (new) and its four call sites (`AppShell.tsx`, `src/app/page.tsx`, `src/app/controller/page.tsx`, `src/app/finance/page.tsx`) — fixes a real bug the user caught testing production directly: in-app navigation (bottom nav, dashboard cards, sign-out, the "Continue" button) used Next.js's client-side `router.push()`/`replace()`, which fetches the destination's RSC payload over the network. While offline that fetch fails and Next's router silently stays on the current page — confirmed via the user's own browser console ("Failed to fetch RSC payload... Falling back to browser navigation", and that fallback not actually completing). Fixed by routing through `offlineSafeNavigate()`, which does a full `window.location.href` navigation instead whenever `navigator.onLine` is false — which the service worker DOES correctly serve from its cached app shell.
**Method:** Same `robocopy /MIR` process as Transport #1. Dry-run first (5 changed files + 2 build-artifact noise files, no unexpected deletions).
**Verification:** `npx tsc --noEmit`, `npm run build`, `npm run lint` all clean in `D:\Family-Final\dutta-dashboard` after the sync. Also reproduced the exact user-reported symptom (click a nav link while offline) via a scripted Playwright click against a live dev server before this transport, confirming the fix resolves it there.
**Notes:** Not committed or pushed by this process. Production currently has Transport #1's state only (Service Worker without this nav fix) — until this is committed and pushed, the bug the user found on production will persist there.

---

## Transport #3

**Date:** 2026-08-09
**What:** Finance and Travel are now restricted to Personal-access identities (admin or general member), not just "any admin" — see `PROJECT_MEMORY.md` §13 for the full design writeup. Specifically:
- `src/lib/permissions.ts` — new `hasPersonalAccess()` helper.
- `src/lib/authGuard.ts` — new `isPersonalAccessRequest()` for server-side enforcement.
- `src/proxy.ts` — fast-path edge redirect for `/finance` and `/travel` based on a new `personalAccess` field in the `dutta_session` cookie.
- `src/app/api/auth/verify-otp/route.ts`, `admin-login/route.ts`, `whoami/route.ts` — compute and propagate `personalAccess`.
- `src/contexts/AuthContext.tsx` — `SessionUser.personalAccess` (persisted to `localStorage`, offline-safe) + client-side `hasPersonalAccess()` helper.
- `src/app/finance/page.tsx`, `src/app/travel/page.tsx` — client-side page guards with a "restricted" toast.
- `src/components/layout/AppShell.tsx` — nav items hidden for restricted identities.
- `src/app/api/finance/route.ts` and every `src/app/api/travel/*/route.ts` — real server-side 403 enforcement via `isPersonalAccessRequest()`.
- `src/app/page.tsx` — threads `personalAccess` through both login flows into `setAdminSession()`.

Also added, as part of the same change (testing infrastructure, not a feature): a secret-and-environment-gated OTP-bypass test-login route (`src/app/api/auth/test-login/route.ts`, new), a `loginBypassingOtp()` fixture helper (`tests/fixtures/test-users.ts`), and dedicated `TEST_BYPASS_GENERAL_EMAIL`/`TEST_BYPASS_ADMIN_EMAIL` accounts (`scripts/seed-test-users.js`, `.env.test.example`) — fixes a real cascade-failure problem where `auth.spec.ts`'s deliberate OTP-lockout test was locking the real test accounts out from under every other spec run afterward in the same suite. `tests/e2e/personal-access.spec.ts` (new) covers the permission restriction itself; `tests/e2e/authorization.spec.ts` and `tests/e2e/travel.spec.ts` were updated to use the bypass login for their general-member scenarios instead of the real OTP flow. `CLAUDE.md` (rules 19–21) and `PROJECT_MEMORY.md` (§13, plus a new §12 lesson) were updated to document both the feature and the testing pattern.

**Method:** Same `robocopy /MIR` process as Transport #1/#2, additionally excluding a stray local-only archive (`dutta-dashboard-export-2026-08-02c.zip`) that was never part of source. Dry-run previewed first — confirmed only the files actually touched this session appeared as changed/new, and the only "Extra" file removed was the dry-run's own throwaway log, no unexpected deletions.

**Verification (working copy, before transport):**
- `npm run build` and `npm run lint` clean (0 errors; the same 5 pre-existing unrelated warnings in `media-files/page.tsx`/`DocumentViewerModal.tsx`).
- `tests/e2e/personal-access.spec.ts` — 10/10 passing (all four identity combinations: Non-Personal admin, Personal-access admin, general member with/without Personal access, plus System Admin exemption — covering nav visibility, direct-URL redirect, and direct API 403 for each).
- `tests/e2e/authorization.spec.ts`, `tests/e2e/travel.spec.ts`, `tests/e2e/finance.spec.ts` — all passing after migrating to the OTP-bypass login; confirmed immune to a real `auth.spec.ts` OTP lockout occurring earlier in the same run (deliberately tested this exact sequence).
- Two pre-existing, unrelated flaky failures in `auth.spec.ts` (a login-page URL-cleanup timing race, not touched by this change) and one first-hit Turbopack dev-server cold-compile timeout were investigated and confirmed NOT regressions — root-caused independently (direct `curl`/`Invoke-WebRequest` checks of `proxy.ts`'s redirect behavior, and re-running in isolation) before being set aside per the user's direction not to chase further, since they are cosmetic/environmental rather than functional.

**Verification (prod repo, after transport):** `npm install`, `npm run build`, and `npm run lint` all clean in `D:\Family-Final\dutta-dashboard` after the sync (same 5 pre-existing warnings, 0 errors).

**Notes:** Not committed or pushed by this process — working tree only, per the established pattern. `TEST_LOGIN_SECRET` must be set in `.env.test` only (never `.env.local` or a real Vercel deployment) for `loginBypassingOtp()`/`test-login` to work locally — see `CLAUDE.md` rule 21. The bypass test accounts (`bypass.general.test@dutta-dashboard.invalid`, `bypass.admin.test@dutta-dashboard.invalid`) were seeded into the real Firestore `authorised_users` collection via `scripts/seed-test-users.js` during this session — they use fake, unreachable email addresses by design (never receive real OTP mail) and are flagged `isTestAccount: true` like the other seeded test users.

---

## Transport #4

**Date:** 2026-08-09
**What:** Follow-up fix to Transport #3's Personal-access restriction, found via a real production report — the `/controller` dashboard's card grid and "Family Members" stat tile were a second, independent UI surface that still showed Finance/Travel to a Non-Personal admin even after `AppShell.tsx`'s nav bar was already fixed. `src/app/controller/page.tsx`: added `requiresPersonal: boolean` to `DashCard` (mirroring `AppShell.tsx`'s `NavItem`), filtered the `CARDS` grid and click handler with it, and replaced a bare `canViewPersonal = user?.role === 'admin' || ...` check (the exact bypass-shortcut anti-pattern CLAUDE.md rule 3 warns about) with `hasPersonalAccess(user)` for the "Family Members" count tile and the grid-column-count calculation. `CLAUDE.md` rule 19 and `PROJECT_MEMORY.md` §13 updated with a note that this restriction is expressed in more than one UI surface — don't assume fixing the nav bar covers every list of pages.
**Method:** Direct `Copy-Item` of the single changed file (`src/app/controller/page.tsx`) plus `CLAUDE.md`/`PROJECT_MEMORY.md`, rather than a full `robocopy /MIR` — scope was small and well-understood (one file's diff reviewed via `git diff --stat` before copying: 24 insertions, 9 deletions, nothing else touched).
**Verification:** User manually tested locally (System Admin, Non-Personal admin, general member with/without Personal access) after the fix and confirmed working before requesting transport. `npm run build` clean in the working copy before transport. In the prod repo after transport: `npm run build` initially failed with a stale/corrupted `.next/dev/types/validator.ts` artifact (`Cannot find name 'Specific'`) unrelated to this change — resolved by deleting the gitignored `.next/` directory and rebuilding, which then succeeded cleanly. `npm run lint` also clean (0 errors; same 5 pre-existing unrelated warnings in `media-files/page.tsx`/`DocumentViewerModal.tsx`).
**Notes:** Not committed or pushed by this process. This is the second transport in the same day for the same underlying feature — the original Transport #3 apparently missed a UI surface, caught only once the user tested against the real deployed production app, not local/CI testing. Worth remembering for future permission-gating work: check every place a page's existence is listed in the UI (nav bars, dashboard grids, breadcrumbs, sitemaps), not just the most obvious one.
