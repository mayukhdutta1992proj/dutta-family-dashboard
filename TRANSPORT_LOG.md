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

---

## Transport #5

**Date:** 2026-08-16
**What:** Two related fixes to Media/Files Drive folder handling, plus a one-time restructuring script:
1. **Duplicate subfolder creation fixed at the root.** `src/lib/driveFolders.ts`'s `getOrCreateFolder()` had two real bugs: (a) it built the Drive search query by interpolating the folder name with no escaping — a subfolder name containing an apostrophe (e.g. "Mayukh's documents", literally the app's own placeholder text example) silently broke every search for that name, so the function always concluded "doesn't exist" and created a fresh duplicate on every single upload, not just under concurrency; (b) even with escaping fixed, two genuinely concurrent requests (multi-file batch, two browser tabs, two people uploading around the same time) resolving the same brand-new folder could still both see "not found" before either finished creating it, since Drive has no atomic "create if not exists" operation. Fixed both: added `escapeDriveQueryValue()`, and added a Firestore-transaction-based lock (`drive_folder_locks` collection) so concurrent callers for the exact same `(parentId, name)` coordinate — one resolves for real, everyone else waits for that result — with the resolved folder ID cached so all future calls are a single fast Firestore read. Also fixed a related race within one multi-file upload batch specifically: added `src/app/api/drive/resolve-upload-folder/route.ts` (new) so the destination folder for a batch is resolved ONCE before any per-file upload starts, instead of every file in the batch racing its own independent resolution inside `video-upload-init` — `src/contexts/VideoUploadContext.tsx` and `src/app/media-files/page.tsx`'s `handleUpload` were updated to call it and thread the resolved folder/account ID through to every file in the batch.
2. **Folder hierarchy order corrected: category now wraps subfolder, not the other way around.** The structure was `Section/Subfolder/Category/file`; it's now `Section/Category/Subfolder/file`, matching the user's expected mental model (a subfolder is a further breakdown WITHIN a category, not a container that holds multiple categories). Fixed in `src/app/api/drive/video-upload-init/route.ts` (fallback single-file resolution path) and `src/app/api/drive/resolve-upload-folder/route.ts` (batch resolution path) — both now create `category` before `subfolder`. Also fixed a related pre-existing bug found during this work in `src/app/api/family-docs/route.ts`'s PATCH handler (category reassignment): it was moving a file straight into the new category's root, silently dropping its subfolder placement — now preserves the subfolder inside the new category.
3. **Empty-folder cleanup now walks up the full chain, not just one level.** Previously, deleting the last file in a subfolder correctly removed the now-empty category folder but left the empty subfolder behind forever, since only the file's direct parent was ever checked. `src/lib/driveFolders.ts`'s `deleteFolderIfEmpty()` now returns whether it actually deleted something, and a new `cleanupEmptyFolderChain()` helper uses that to walk up at most 2 levels (category, then subfolder) when the affected document had a subfolder, or 1 level (category only) when it didn't — strictly bounded so it can never reach (and delete) the persistent section folder above. Wired into both `src/app/api/drive/delete/route.ts` (normal delete) and `src/app/api/family-docs/route.ts`'s PATCH handler (category reassignment's old-folder cleanup).
4. **New one-time migration script:** `scripts/migrate-subfolder-order.js` — restructures existing Drive files for documents that already have a `subfolder` set, moving them from the old `Section/Subfolder/Category` order into the new `Section/Category/Subfolder` order, and cleaning up the now-empty old folders afterward. Supports `--dry-run` (previews every move with no actual Drive changes) and a real run. Run by the user directly (not by this process) after reviewing the dry-run output — see Notes.

**Method:** `robocopy /L` (dry-run) first from the working copy to `D:\Family-Final\dutta-dashboard`, excluding `node_modules`, `.next`, `.git`, `.claude`, `test-results`, `playwright-report`, `.env.local`, `.env.test`, and `*.zip` — confirmed only the files actually touched this session appeared as changed/new (`driveFolders.ts`, `video-upload-init/route.ts`, the new `resolve-upload-folder/route.ts`, `delete/route.ts`, `family-docs/route.ts`, `controller/page.tsx`, `media-files/page.tsx`, `VideoUploadContext.tsx`, the new `scripts/migrate-subfolder-order.js`, and the full `docs/` POM structure from the prior session), no unexpected deletions. Then `robocopy /MIR` for real with the same exclusions.
**Verification:** User tested locally (`npm run dev`) after each of the three fixes and confirmed all working — duplicate subfolders no longer created, correct `Category/Subfolder` order confirmed in Drive, and the migration script was reviewed before being run. `npm run build` clean in the working copy throughout (each fix verified individually before moving to the next). `npm run lint` not run this session per user instruction ("no need to run test, just build").
**Notes:** Not committed or pushed by this process — working tree only, per the established pattern. **The user ran `scripts/migrate-subfolder-order.js` themselves** (dry-run reviewed first, then the real run) against the real Drive/Firestore data to restructure documents uploaded before fix #2 above — this is a one-time data migration, separate from the code transport, and does not need to be re-run again after this transport. `drive_folder_locks` is a new Firestore collection (created automatically by `getOrCreateFolder()` on first use) — no seed/migration needed for it, it self-populates.

---

## Transport #6

**Date:** 2026-08-22
**What:** Two post-deployment bug fixes found in production after Transport #5:
1. **Drive folder-lock stale-cache self-heal** (`src/lib/driveFolders.ts`): `getOrCreateFolder()` now verifies a cached folder ID still exists in Drive before trusting it, via a lightweight `GET /files/{id}?fields=id,trashed` call. If the folder is gone (404) or trashed (e.g. deleted by the migration script's cleanup pass, by hand in Drive's UI, or by a `deleteFolderIfEmpty` call whose cache-invalidation step failed), the stale entry is deleted and folder resolution falls through to the normal search-then-create path — making the lock cache fully self-healing with no manual Firestore cleanup needed. Previously, a stale cached ID caused every subsequent upload to fail with `Drive API 404: File not found` until the `drive_folder_locks` collection was manually cleared.
2. **Video streaming support** — three files changed:
   - `src/app/api/drive/download/route.ts`: now forwards the browser's HTTP `Range` header to Drive and passes back `206 Partial Content` responses with `Content-Range`/`Content-Length`/`Accept-Ranges` headers. Added `?inline=1` query param to switch `Content-Disposition` from `attachment` to `inline` for the video streaming case. Without Range support, a `<video>` element trying to stream a large file either hung indefinitely or failed entirely.
   - `src/components/media/DocumentViewerModal.tsx`: added optional `videoStreamUrl` prop; `blob` made nullable to accommodate the streaming path (PDFs/images still always receive a Blob); `<video>` element now prefers `videoStreamUrl` over a blob URL when both are present; `handleDownload` falls back to downloading via the stream URL (with `inline=1` stripped) when no Blob is available.
   - `src/app/media-files/page.tsx` (`DocCard`): added `viewerVideoUrl` state; `handleView` now sets a streaming URL (with `&inline=1`) for online video files and returns immediately, bypassing the full-Blob download path that was causing the "View" button to hang indefinitely for large videos. Offline-cached videos fall through to the existing Blob path as a fallback.
**Method:** `robocopy /MIR` from working copy to `D:\Family-Final\dutta-dashboard`, excluding `node_modules`, `.next`, `.git`, `.claude`, `test-results`, `playwright-report`, `.env.local`, `.env.test`, `*.zip`. Dry-run (`/L`) confirmed exactly 4 changed source files + `next-env.d.ts` (5 total), 0 unexpected deletions.
**Verification:** `npm run build` clean in prod repo after transport — compiled successfully in 14.0s, TypeScript finished in 12.8s with no errors, all 39 routes generated. User tested both fixes locally before requesting transport: stale-cache fix confirmed (video upload that previously failed with "File not found" now succeeds after clearing `drive_folder_locks`); video streaming confirmed (View on a large wedding video now plays almost immediately instead of hanging).
**Notes:** Not committed or pushed by this process — working tree only, per the established pattern. Before this transport was run, the user manually cleared all 7 stale entries from the `drive_folder_locks` Firestore collection using a one-line Node script (the self-heal fix prevents future staleness; that manual clear was a one-time remediation for the existing stale entries). The `drive_folder_locks` Firestore collection requires no schema change — just the new verification check logic in `getOrCreateFolder()`.

---

## Transport #7

**Date:** 2026-09-01

**What:** The **entire Investment Horizon feature**, transported for the first
time — `D` had never received any of it — plus the access-control work and a
performance/consolidation pass.

*46 new files, 19 modified.*

- **Investment Horizon** (`/investments`, `/investments/goals`,
  `/investments/holdings`) — 15 API routes, 22 lib modules. Contribution planner
  with manual per-fund overrides, holdings ledger across four sleeves (Indian
  MF, equities, SGB, US), post-tax exit evaluator, FIRE/goals projection,
  fixed-income ledger, CAS/CAMS/Groww/CDSL statement import, INDmoney MCP sync.
- **Contribution ledger + reconciliation** — saving a month records an
  INTENTION into `investment_contributions`, never into holdings; reconciliation
  against INDmoney's cost basis converts intent to fact, re-basing so a later
  top-up only reconciles its delta.
- **Access control (new capability):** `investmentsAccess`. `/investments` and
  every sub-page and API route are now restricted to the System Admin by
  default; only the System Admin can grant or revoke, and the grant is NOT
  delegable. **An admin role does not confer it** — deliberately unlike every
  other permission. Enforced in `proxy.ts`, the three page guards,
  `isInvestmentsAccessRequest()` on all 15 routes, and by not rendering the
  Finance entry-point button.
- **Performance:** page API bursts 4,356 → 389 ms (`/investments`), 1,661 → 592
  (`/goals`), 947 → 443 (`/holdings`), via memoised AMFI/NSE/multpl feeds and a
  shared holdings-ledger read with explicit write invalidation.
- **Consolidation:** `src/lib/investments` 27 → 22 files; one owner per shared
  value (`loadAccumulatedBalances`, `upsertMonthlyContribution`).
- **Tests:** first unit suite in the project — `tests/unit/investments.test.mts`,
  24 tests, run by `npm run test:unit` (Node's built-in runner via `tsx`, no new
  dependency). `npm test` now runs unit tests before Playwright.

**Verification (in `D:\Family-Final\dutta-dashboard`, after transport):**
`npm run build` ✅ compiled · `npm run lint` ✅ 0 errors (5 pre-existing
`media-files` warnings) · `npm run test:unit` ✅ **24/24 passing**.
No dependency changes — `package.json` differs only by the two test scripts.

**Nothing was renamed or deleted in `D`** (rule 7): the six modules consolidated
away in the working copy had never existed there, so there are no stale files to
remove. Confirmed by a full tree diff — 0 deletions.

**Notes / follow-ups:**

- 🔴 **`investmentsAccess` defaults to FALSE for everyone, admins included.**
  After deploy, log in as the `Admin` sentinel → Members → grant Investment
  Horizon to Mayukh. Until then the section is invisible to that account: no
  button on Finance, direct URL redirects, all 15 routes 403. This is the design
  working, but it will read as a regression if hit unprepared.
- `.gitignore` gained `.claude/`, `.mcp.json`, `__pycache__/`, `*.pyc`, `*.zip`.
  `git check-ignore` showed every one of those WOULD otherwise have been
  committed — including `.claude/agents/portfolio-holdings.json`, which holds
  real holdings data, and a stray 2026-08-02 export zip.
- **Not yet verified on Vercel.** Every check above is local. The access change
  touches `proxy.ts` and the session cookie, so confirm the Finance button and
  an `/investments` load immediately after deploy.
- Still uncovered by tests: `exitEvaluator`, `tiltEngine`, and any Playwright
  spec for `/investments` or the access-control flow.

---

## Transport #8

**Date:** 2026-09-05
**From:** `C:\Users\Mayuk\Downloads\New folder\dutta-dashboard` (working copy)
**To:** `D:\Family-Final\dutta-dashboard` (git repo / Vercel source)
**Base commit in `D` before transport:** `f36f65f` "Add investment horizon", tree clean.

**16 files — 14 source + both doc files. No new files, no renames, no deletions.**

```
src/lib/investments/      goals.ts  contributions.ts  holdings.ts
                          investmentStore.ts  usAllocation.ts
src/app/api/investments/  contributions/route.ts  contributions/reconcile/route.ts
                          goals/route.ts  goals/monthly/route.ts  holdings/route.ts
src/app/investments/      page.tsx  goals/page.tsx  holdings/page.tsx
tests/unit/               investments.test.mts
CLAUDE.md  PROJECT_MEMORY.md
```

### What changed (CLAUDE.md rules 60–71, PROJECT_MEMORY §71–81)

- **FIRE horizon is one-directional** (§71). Behind plan pushes the date out;
  ahead of plan holds it and lowers the requirement instead. The reduction
  spreads over the REMAINING months, per the user's ₹500-over-9 specification.
- **The FIRE clock now runs** (§74). `yearsToRetirement` was a hardcoded 15 that
  nothing decremented, so syncing money in produced phantom relief — ₹2,48,590
  decaying to ₹2,13,733 within a year with the date no closer. The plan is
  anchored to `startedOn`; the TARGET stays fixed at its date while the
  PROJECTIONS use the remaining runway.
- **FIRE reads the synced ledger alone** (§73). A typed amount never moves a
  FIRE figure; being ahead lowers the requirement via the sync that follows.
  This deleted the surplus double-credit rather than guarding it.
- **US sleeve double-count fixed** (§72). Every US position existed twice under
  two key schemes; the portfolio read ₹34,79,290 against a true ₹34,55,017.
  Six ticker-keyed rows deleted (backed up first, verified by re-reading);
  `US:<digits>` now enforced, and the sleeve's identity is the KEY, not the name.
- **Save writes only what the user set** (§76), and the month's total is derived
  from the MERGED record, never the submission (§78) — a second save was
  overwriting the month rather than adding to it.
- **The save merge is now pure and tested** (§79) — `mergeContributionRows()`.
- **Reconciling is idempotent** (§80). The second run was re-basing rows with
  nothing outstanding, absorbing money that landed in between and later
  reporting `no_movement` for a contribution that had genuinely gone in.
- **Price movement split from new money** (§81). A bare value delta showed a
  ₹1,100 contribution as a ₹1,100 green gain.
- Also: per-fund "already invested" badges, blank amount inputs, mobile-collapsing
  Holdings table, auto-refresh paused during edits (§75).

**Verification (in `D:\Family-Final\dutta-dashboard`, after transport):**
`npm run build` ✅ compiled · `npm run lint` ✅ 0 errors (5 pre-existing
`media-files` warnings) · `npm run test:unit` ✅ **41/41 passing** (was 24).
All 16 files confirmed byte-identical to the working copy; `git status` shows
exactly 16 modified and **0 deletions**.

**No dependency changes** — `package.json` untouched. The unit suite still runs
on Node's built-in runner via `tsx`.

**Notes / follow-ups:**

- **Firestore data was repaired in the working copy's live project during this
  session, and that data is SHARED with production** — it is the same Firebase
  project, so no action is needed on deploy, but be aware the fixes are already
  live: six duplicate US holdings deleted, and September's contribution header
  re-derived from its rows (₹20,000 → ₹1,00,000, with the monthly record's
  `actualAmount` and `deviation` corrected alongside).
- **New collection: `investment_value_snapshots`** — one document per date,
  written by the holdings GET with `create()`. Holds each holding's value and
  unit count so the Holdings page can show price movement separately from
  contributions. `units` is optional on read; marks written before it existed
  cannot be split and correctly show nothing.
- 🔴 **The price/new-money split shows nothing until a mark exists that carries
  units.** The only stored mark (2026-09-04) predates the field. The first
  Holdings load after deploy writes today's; the comparison begins the day after.
  This will look like the feature is not working — it is working correctly.
- **Verified by tests and type-checking, not in a browser:** the reconcile
  idempotency fix, the merge extraction, and the price/new-money split. The dev
  session expired before those three could be exercised live.
- Still uncovered by tests: `exitEvaluator`, `tiltEngine`, and any Playwright
  spec for `/investments` or the access-control flow.

---

## Transport #9

**Date:** 2026-09-06
**From:** `C:\Users\Mayuk\Downloads\New folder\dutta-dashboard` (working copy)
**To:** `D:\Family-Final\dutta-dashboard` (git repo / Vercel source)
**Base commit in `D` before transport:** `51c745b` "Fix investment horizon FIRE calculations and per-fund visibility", tree clean.

**8 files — 6 source + both doc files. No new files, no renames, no deletions.**

```
src/lib/investments/      contributions.ts  manualSplit.ts  usAllocation.ts
src/app/api/investments/  us-allocation/route.ts
src/app/investments/      page.tsx
tests/unit/               investments.test.mts
CLAUDE.md  PROJECT_MEMORY.md
```

### What changed (CLAUDE.md rules 72–74, PROJECT_MEMORY §82–84)

All three are the contribution split learning about money the ledger has not
caught up with. Nothing outside `/investments` is touched.

- **This month's saved contributions count towards a fund's weight** (§82).
  The split is cash-flow rebalancing, so between saving a plan and the next sync
  a fund the user had just put ₹80,000 into still looked as underweight and
  Recalculate suggested topping it up again. `committedThisMonth()` returns only
  the part the ledger CANNOT yet see — anything already synced sits inside
  `currentValue()` and adding it twice is rule 62's trap.
- **Sleeve percentages apply to the MONTH'S TOTAL, not the instalment** (§83).
  ₹1,00,000 into India then ₹70,000 at 80/20 ended the month at **94% India**.
  `allocateAcrossSleeves()` measures the gap to where each sleeve should END:
  ₹36,000 / ₹34,000, landing on exactly 80/20. 🔴 **The percentages themselves
  are untouched** — still produced by the valuation tilt; this only decides how
  new money reaches them, and with nothing invested it reproduces the previous
  split exactly (₹56,000 / ₹14,000), which a test pins as the no-op case.
- **A newly synced holding that cannot be PRICED is now reported** (§84).
  `import-indmoney` already writes forms the Horizon page accepts and
  invalidates the ledger cache, so new holdings flowed through — but both
  sleeves ended with `.filter(valueInr > 0)`, which dropped an unpriceable row
  with no trace. Indistinguishable from a failed sync. They now appear in
  `indiaPlan.excluded` / `usPlan.warnings` naming which of three causes applies.

**Verification (in `D:\Family-Final\dutta-dashboard`, after transport):**
`npm run build` ✅ compiled · `npm run lint` ✅ 0 errors (5 pre-existing
`media-files` warnings) · `npm run test:unit` ✅ **50/50 passing** (was 41).
All 8 files byte-identical; `git status` shows exactly 8 modified, **0 deletions**.

**No dependency changes** — `package.json` untouched.

**Notes / follow-ups:**

- **Not verified against a live sync or a logged-in session.** The dev session
  expires whenever the server restarts and could not be re-established, so every
  claim here rests on 50 unit tests (10 new), type-checking, and reading the
  import route's actual `form` values — not on an observed import. The check
  worth doing after deploy: one INDmoney sync, then open Horizon. A new fund
  should appear as a row if it prices, or under "held, but not topped up" with a
  reason if it does not. Appearing in NEITHER is the case to report back.
- **The monthly amount field is NOT reduced** by what is already invested. It
  means "what I am allocating now"; the already-invested figure raises the
  MONTH'S TOTAL that the percentages target, which is a different thing. Stated
  because it is the obvious alternative reading.
- **Honest limit of the sleeve logic:** once a sleeve is already past its share
  for the month, new money cannot un-invest anything, so the month cannot land
  on target (₹2,00,000 into India + ₹20,000 new ends 90.9 / 9.1). The negative
  gap clamps to zero and the rest rescale; the total placed still equals exactly
  what was offered.
- **Rule 53 recurred** with `.next` holding ONLY a `dev` tree — every `/api/*`
  route 404'd while pages served 200. Same remedy worked (stop, `rm -rf .next`,
  restart → 401/403). Rule 53 now keys on the SYMPTOM rather than the directory
  contents.
- Still uncovered by tests: `exitEvaluator`, `tiltEngine`, and any Playwright
  spec for `/investments` or the access-control flow.

---

## Transport #10

**Date:** 2026-09-14
**From:** `C:\Users\Mayuk\Downloads\New folder\dutta-dashboard` (working copy)
**To:** `D:\Family-Final\dutta-dashboard` (git repo / Vercel source)
**Base commit in `D` before transport:** `fa0e7c1` "Apply sleeve targets to the month's total, not each instalment", tree clean.

**9 files — 1 NEW, 6 modified source, both doc files. No renames, no deletions.**

```
NEW  src/components/investments/AmountPrivacy.tsx
     src/lib/investments/holdings.ts
     src/app/api/investments/holdings/import-indmoney/route.ts
     src/app/investments/page.tsx  goals/page.tsx  holdings/page.tsx
     tests/unit/investments.test.mts
     CLAUDE.md  PROJECT_MEMORY.md
```

### What changed (CLAUDE.md rules 61 amended, 75–76; PROJECT_MEMORY §85–86)

- **US duplication fixed at its real cause** (§85). INDmoney changed
  `investment_code` from a numeric id to a ticker, so the import minted
  `US:VOO` beside `US:118951` and every US holding doubled — the second
  occurrence. Rule 61's earlier `isValidHoldingKey()` guard was on the wrong
  door: the import route never calls it, and rule 61 now says so.
  `findRekeyedTwin()` (pure, tested) now makes the import REFUSE a new key whose
  name matches an existing holding in the same sleeve, naming both codes for
  review. It never auto-re-keys, and a genuinely new stock (e.g. Meta) is not
  caught — a test pins that case.
- **Hide-amounts toggle** (§86) — an eye button beside the title on Horizon,
  Goals and Holdings masks every rupee and dollar figure while percentages stay
  visible. One shared owner (`AmountPrivacy.tsx`) replaced three identical
  local `inr()` copies. The preference is shared across the three pages,
  survives a reload, and syncs across tabs.

**Verification (in `D:\Family-Final\dutta-dashboard`, after transport):**
`npm run build` ✅ compiled · `npm run lint` ✅ 0 errors (5 pre-existing
`media-files` warnings) · `npm run test:unit` ✅ **54/54 passing** (was 50).
All 9 files byte-identical; `git status` shows 8 modified + 1 new directory,
**0 deletions**.

**No dependency changes** — `package.json` untouched.

**Notes / follow-ups:**

- 🔴 **Rule 7: a NEW directory ships** — `src/components/investments/`. Anything
  copying this change by hand must include it, or the three pages fail to build
  on a missing import.
- **Firestore was already corrected in this session** (shared project, so
  already live): the six stale numeric US rows deleted, with each row's
  `acquiredWindow` migrated onto its ticker twin first — INDmoney supplies no
  acquisition dates, so losing it would have disabled the exit evaluator for the
  US sleeve. Backed up before deletion; verified by re-reading (12 → 6 rows).
- **The toggle was NOT seen in a browser.** The dev session needs a login that
  could not be established; verification is compile, lint and unit tests only.
  After deploy: tap the eye on one page, confirm amounts mask and percentages
  remain, then open the other two and confirm they are still hidden.
- **Deliberately left visible:** unit counts on Holdings (not money, though
  units × price does imply value) and data-entry form fields.
- Still uncovered by tests: `exitEvaluator`, `tiltEngine`, and any Playwright
  spec for `/investments` or the access-control flow.

## Transport #11

**Date:** 2026-09-18
**From:** `C:\Users\Mayuk\Downloads\New folder\dutta-dashboard` (working copy)
**To:** `D:\Family-Final\dutta-dashboard` (git repo / Vercel source)
**Base commit in `D` before transport:** `96be068` "Add hide-amounts toggle and stop US holdings duplicating on sync", tree clean.

**10 files — 2 NEW, 6 modified source/config, both doc files. No renames, no deletions.**

```
NEW  src/lib/sessionSignature.ts
NEW  tests/unit/sessionSignature.test.mts
     src/lib/authGuard.ts
     src/proxy.ts
     src/app/api/auth/admin-login/route.ts
     src/app/api/auth/verify-otp/route.ts
     src/app/api/auth/test-login/route.ts
     .env.local.example            (placeholder only — no real value)
     CLAUDE.md  PROJECT_MEMORY.md
```

### What changed (CLAUDE.md rule 77, rule 4 amended; PROJECT_MEMORY §87)

- **Critical auth bypass closed** (security audit, 2026-09-17). `dutta_session`
  was plain JSON parsed and trusted, so a hand-typed cookie granted full System
  Admin with no password or OTP; `dutta_admin_session=true` alone granted the
  sentinel; and an admin member deleting their `email` field escalated to
  System Admin. The cookie is now HMAC-SHA256 signed (`sessionSignature.ts`,
  Web Crypto only so `proxy.ts` can verify it on the Edge runtime), verified in
  both `proxy.ts` and `authGuard.ts`.
- **System Admin unchanged** — same username, same password source, same
  exemptions, same exclusive grant rights. Sentinel status is now a positive
  signed `sentinel: true` claim issued ONLY by `admin-login`; `verify-otp` and
  `test-login` never set it. All three delete the retired `dutta_admin_session`.
- Legacy unsigned cookies are rejected deliberately — everyone signs in once.

**Verification:**
- Working copy, live dev server: forged cookie → 401/403; `dutta_admin_session=true`
  → 401; no-email escalation → 403; genuine `admin-login` → 200 with full access to
  `/investments`, finance and holdings APIs.
- **Offline mode re-tested in the browser** (server stopped): cached pages load,
  session stays signed in, failed whoami does not log out, uncached page falls
  back to `/controller`; after restart the signed session is accepted with no
  re-login.
- In `D` after transport: `npm run build` ✅ compiled · `npm run lint` ✅ 0 errors
  (5 pre-existing warnings) · `npm run test:unit` ✅ **61/61 passing** (was 54).
  All 10 files byte-identical to the working copy.

**No dependency changes** — `package.json` untouched. `public/sw.js` untouched.

**Notes / follow-ups:**

- 🔴 **DEPLOY ORDER: add `SESSION_SECRET` (≥32 chars, fresh random, different from
  local) to Vercel Production BEFORE pushing.** Missing or short ⇒ every sign-in
  is refused, including Admin's (fails closed by design). If it was added late:
  fix it, then Redeploy the latest deployment. Add a separate value for Preview
  if preview deployments are used.
- Everyone, including Admin, signs in once after deploy. Rotating the secret +
  redeploying is now the way to revoke all sessions at once.
- `.env.local` is NOT transported (never committed); the working copy's local
  secret stays local.
- Remaining audit findings, not addressed here: `Math.random()` OTPs, no rate
  limiting, `Admin`/`Admin` fallback credentials, plaintext INDmoney token and
  OTP storage, no audit log, no CSP, no admin MFA.

## Transport #12

**Date:** 2026-09-18
**From:** `C:\Users\Mayuk\Downloads\New folder\dutta-dashboard` (working copy)
**To:** `D:\Family-Final\dutta-dashboard` (git repo / Vercel source)
**Base commit in `D` before transport:** `94f4d1c` "Sign the session cookie and close the System Admin bypass", tree clean.

**8 files — 0 NEW, all modified. No renames, no deletions.**

```
     src/lib/sessionSignature.ts
     src/app/api/auth/admin-login/route.ts
     src/app/api/auth/send-otp/route.ts
     tests/unit/sessionSignature.test.mts
     .env.local.example            (placeholders only — no real values)
     docs/shared/shared-api.md
     CLAUDE.md  PROJECT_MEMORY.md
```

### What changed (CLAUDE.md rule 78; PROJECT_MEMORY §88)

- **Secure sign-in codes.** `send-otp` generated OTPs with `Math.random()`
  (not cryptographically secure, predictable from observed outputs).
  `generateOtp()` now uses `crypto.getRandomValues` with rejection sampling;
  same 100000–999999 range, so storage, email and verification are unchanged.
- **No default System Admin password.** `admin-login` used
  `ADMIN_PASSWORD || 'Admin'`, accepting `Admin`/`Admin` whenever the variable
  was missing. `checkAdminCredentials()` now returns `not_configured` and the
  route answers **503** ("Admin sign-in is not configured…"). Constant-time
  comparison of both fields. The username keeps its `'Admin'` default (it is the
  identity, rule 4); System Admin privileges are unchanged.
- `.env.local.example` no longer lists the stale `NEXT_PUBLIC_ADMIN_*=Admin`
  pair (that prefix would bundle the password into the browser); it now shows
  server-only `ADMIN_USERNAME=Admin` and an empty `ADMIN_PASSWORD=`.
  `docs/shared/shared-api.md` lists `ADMIN_PASSWORD` and `SESSION_SECRET` as required.

**Verification:**
- Working copy, live dev server: wrong password / wrong-case username /
  non-string body → 401; OTP request for a non-whitelisted email → 403 (no email
  sent); existing signed session → 200. A successful Admin sign-in and a real
  OTP delivery were NOT exercised by the agent (no credential entry, no email
  sent) — confirm by hand after deploy.
- In `D` after transport: `npm run build` ✅ compiled · `npm run lint` ✅ 0 errors
  (5 pre-existing warnings) · `npm run test:unit` ✅ **66/66 passing** (was 61).
  All 8 files byte-identical to the working copy.

**No dependency changes** — `package.json` untouched.

**Notes / follow-ups:**

- 🔴 **DEPLOY ORDER: confirm `ADMIN_PASSWORD` is set in Vercel Production — and
  is not `Admin` — BEFORE pushing.** Missing ⇒ System Admin sign-in is refused
  (503). Member OTP sign-in is unaffected either way.
- The working copy's local `.env.local` still uses the old default password; it
  works (it is configured) but should be changed. Not modified by the agent.
- `ci.yml` still sets `NEXT_PUBLIC_ADMIN_*` placeholders for the build only;
  nothing reads them. Harmless, left as is.
- Remaining audit findings: no rate limiting, plaintext INDmoney token and OTP
  storage, no audit log, no CSP, no admin MFA.
