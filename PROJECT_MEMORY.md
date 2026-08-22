# Dutta Family Dashboard — Project Memory

*A complete, current reference for this project — written so a future AI session or developer can get fully up to speed without needing the original build conversation. Last updated: August 2026.*

---

## 1. What this is

A private, multi-user family web application for the Dutta family — document storage with expiry reminders, a shared travel savings tracker with an AI trip assistant, and household finance tracking. Built entirely on free-tier services; **running cost is ₹0/month**.

**Live URL:** `https://dutta-family-dashboard.vercel.app` — always use this stable domain, never a deployment-hash URL (those are frozen to one exact build forever and won't reflect newer changes).

**Repository:** `github.com/mayukhdutta1992proj/dutta-family-dashboard` (private, `main` branch)
**Local path (developer's machine):** `D:\Family-Final\dutta-dashboard\`

---

## 2. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Framework | Next.js 16.2.12 (App Router, Turbopack) | Free Vercel hosting, serverless API routes |
| Language | TypeScript | |
| Styling | Tailwind CSS | Navy `#1A2B4A` / Gold `#D4A94C` design system |
| Database | Google Cloud Firestore | Free tier; accessed **server-side only** via Firebase Admin SDK 13.10.0 — the client SDK (`firebase` 12.17.0) is installed but never imported anywhere in `src/`, and Firestore rules block all direct client access |
| File storage | Google Drive API | Multi-account, admin-connectable; ~15GB free per connected account |
| Auth | Custom OTP (Brevo email) + hardcoded System Admin fallback | Not Firebase Auth |
| AI | Google Gemini (free tier) | Travel trip assistant, AI category icon suggestions |
| Email | Brevo | OTP codes, expiry reminders, appointment confirmations |
| PDF rendering | pdfjs-dist 6.x | In-app document viewer (see §7) |
| PDF generation | jsPDF 4.2.1 | Client-side image-to-PDF conversion |
| Testing | Playwright | `tests/e2e/` |
| Hosting | Vercel | Cron jobs for scheduled reminder emails |

---

## 3. Core architectural decisions (read this before changing anything)

1. **Firestore is server-only.** Every read/write goes through a Next.js API route using the Admin SDK. The client never touches Firestore directly. This is deliberate — it's what makes centralized permission enforcement possible.

2. **Two admin tiers exist, and they're not the same thing:**
   - **System Admin** — the hardcoded `Admin`/`Admin` login. No Firestore record at all (a code-level sentinel, not a real member). Exempt from *every* Firestore-based restriction, always.
   - **Real admins** (role=`admin`, added like any other member, log in via OTP) — have a genuine `authorised_users` Firestore record and *can* be restricted (see Personal/Non-Personal admin, §6).

3. **Every server route that touches a document must check the *section* the document actually belongs to, not just a generic permission level.** This was a real security gap discovered and closed: download/delete/offline-toggle routes originally checked "can this person delete documents at all" without checking "does this specific file belong to a section they can see." Any new document-touching route must call `canViewSection(role, permissions, doc.section)` from `src/lib/permissions.ts`.

4. **Google Drive folder structure:**
   ```
   DuttaFamilyDashboard/
     {Section, e.g. Personal or Others}/
       {Optional subfolder, if the uploader chose one}/
         {Category, e.g. Insurance}/
           actual files
   ```
   `getOrCreateFolder()` in `src/lib/driveFolders.ts` handles all folder resolution — it searches before creating, and consistently resolves to the *oldest* match if duplicates ever exist (defends against a create-race between near-simultaneous uploads).

5. **Storage assets are dynamic, not hardcoded:**
   - **Categories** (Insurance, Mediclaim, etc.) — Firestore `doc_categories` collection, admin-manageable.
   - **Media/Files sections** (Personal, Others, and any admin-added ones) — Firestore `media_sections` collection, admin-manageable. Personal and Others are not special-cased in code; they're just the two sections that happen to exist by default.
   - **Drive accounts** (for scaling storage) — Firestore `drive_accounts` collection, admin-connectable via OAuth.

6. **Client-side "who's logged in" state persists across a full browser close** (`localStorage`, not `sessionStorage`) — this is what lets someone reopen the app while offline and still see themselves as logged in. The *real* security boundary is server-side session validation (httpOnly cookie + revocation check), not this client-side convenience cache.

---

## 4. Directory map — where things live

```
src/
  app/
    page.tsx                    Login (OTP + System Admin)
    controller/page.tsx         Home/landing dashboard
    finance/page.tsx            50/30/20 budget tracker (admin only)
    media-files/page.tsx        Documents — the biggest single page in the app
    travel/page.tsx             Shared savings + AI trip assistant
    members/page.tsx            Access Control (admin panel)
    api/
      auth/                     OTP send/verify, whoami, session
      drive/                    upload/download/delete, video-upload-* (chunked pipeline),
                                 oauth-start/callback (connect/reconnect Drive accounts)
      family-docs/route.ts      CRUD for document metadata (GET/POST/PATCH/DELETE)
      admin/
        members/route.ts        Member CRUD, permissions, force logout, unlock
        media-sections/route.ts Section CRUD (add/remove with merge-or-delete)
        categories/route.ts     Category CRUD
      cron/                     Scheduled reminder emails (Vercel Cron)
  components/
    layout/AppShell.tsx         Nav shell, floating upload indicator
    family/ImageEditor.tsx      Crop/resize tool for photo uploads
    media/DocumentViewerModal.tsx  In-app PDF/image viewer (see §7)
  contexts/
    AuthContext.tsx             Session state, permissions, revocation polling
    VideoUploadContext.tsx      Background upload tracking (survives navigation)
  lib/
    authGuard.ts                Session validation, role/permission resolution — the
                                 single source of truth every route relies on
    permissions.ts              Permission model + capability checks (canViewSection etc.)
    driveFolders.ts             Folder resolution, duplicate prevention, empty-folder cleanup
    offlineCache.ts             Cache API wrapper — offline document caching, PDF worker caching
    imageToPdf.ts                jsPDF-based image-to-PDF conversion/merging
    firestore.ts                Client-side fetch wrappers for family-docs API
scripts/                        One-time migration/seed scripts (see §9)
firebase/
  firestore.rules               Locks all client-side Firestore access (server-only via Admin SDK)
  firestore.indexes.json        Composite index definitions
public/
  pdf.worker.min.mjs            Copied from node_modules at install time (see §7) — DO NOT
                                 hand-edit; regenerated by scripts/copy-pdf-worker.js
```

---

## 5. Complete feature list

### Authentication & sessions
- OTP login via Brevo email; hardcoded System Admin (Admin/Admin) fallback
- Per-member configurable session duration (1h – 30 days), System Admin only
- **Persistent OTP lockout**: 3 wrong codes locks the account with no auto-expiry — only an admin can unlock it (any admin, from Access Control)
- Force Logout: any admin can end a member's current session instantly, without touching their account
- Client-side session survives a full app close (see §3.6); server-side revocation checked on a 60s timer, on reconnection, and on tab focus (closes a flash-of-stale-state bug found during testing)

### Media/Files (documents)
- Multi-file upload, drag-and-drop
- Image crop/resize before upload (`ImageEditor.tsx`)
- Convert-to-PDF, including merging multiple images into one multi-page PDF (jsPDF)
- AI-suggested category icons (Gemini)
- PDF expiry-date auto-detection on upload (pdfjs-dist text extraction)
- 3-stage expiry email reminders (30/15/5 days out)
- Appointment category: file-optional, calendar-style confirmation + day-of reminder
- **Dynamic sections** (Personal, Others, and any admin-added ones) — each gets its own Drive folder tree, not a filtered view of one shared folder
- Optional freeform sub-folders within a section
- Offline availability: admin flags a document, each member's device caches it independently the next time they browse online
- **App-shell offline relaunch (2026-08-02)**: `public/sw.js` — a Service Worker that caches full-page navigations and `/_next/static/*` build assets, so the app can cold-launch with genuinely zero network (reopened from a home-screen icon while offline, or after the browser's HTTP cache was cleared). Registered from `AuthContext.tsx`. This is a separate, lower layer than the per-document offline caching above — it only gets the app far enough to boot so that logic can run; it doesn't decide which documents are viewable offline. Relies on `AuthContext.tsx`'s pre-existing localStorage session restore (already correct, needed no changes) to land on a usable "already signed in" screen offline, per the per-member session duration already enforced server-side (§5 Authentication) the last time the device was online.
- **In-app document viewer** (§7) — PDFs and images render inside the app itself; View and Download are fully separate actions

### Access Control (admin panel)
- Per-member document access level: View only / Edit / Full
- Per-member Media/Files section access (dynamic list, not a fixed pair)
- **Personal vs Non-Personal admin** — a restricted admin has every other admin privilege but genuinely cannot see or access the Personal section, enforced server-side. Only System Admin, or an admin who already has Personal access, can create a new Personal admin or grant Personal to anyone
- Non-Personal admins can't see Personal members/admins in the member list at all (stripped server-side, not hidden client-side)
- Search by name or email
- Stats bar: Members / Admins / General / Personal access (last tile hidden entirely, not shown as zero, for a Non-Personal admin)
- Feature-level toggle: AI travel assistant access per member

### Travel & Finance
- Shared savings pool: automatic (5% of monthly savings) + manual contributions
- AI trip assistant (Gemini) — itineraries, packing tips, timing questions
- Google Maps directions embed
- 50/30/20 budget tracker (admin only)

### Infrastructure
- Multi-Drive storage — admin connects additional Google accounts via OAuth when the primary account nears its limit; auto-selects the account with space when uploading
- Drive account **Reconnect** — refreshes an expired token for an already-connected account in place, without creating a duplicate or disturbing existing documents
- Duplicate-folder prevention and automatic empty-folder cleanup (see §3.4)

---

## 6. Data model (Firestore collections)

- **`authorised_users`** (doc ID = email) — `name`, `email`, `role` (`admin`|`general`), `sessionDurationHours`, `permissions: { docAccess, travelAiChat, sectionAccess[], adminPersonalAccess }`, `forceLogoutAfter`
- **`family_docs`** — `docName`, `category`, `section`, `subfolder`, `relatedTo`, `uploadedBy`, `uploadedAt`, `expiryDate`, `appointmentDateTime`, `storagePath` (Drive file ID), `driveAccountId`, `fileName`, `mimeType`, `size`, `hasFile`, `offlineAvailable`
- **`doc_categories`** — `name`, `icon`, `driveFolder`, `excludeDefaultDrive`
- **`media_sections`** — `name`, `icon`, `driveFolder`
- **`drive_accounts`** — `label`, `refreshToken`, `addedAt`
- **`otp_codes`** (doc ID = email) — `code`, `expiresAt`, `attempts`, `locked`
- **`travel_entries`**, **`finance_entries`** — as named

---

## 7. The offline PDF viewer saga (important — don't regress this)

This took three real, distinct bugs to fully solve, each masking the next, plus a fourth mobile-only bug found afterward:

1. **Popup blocking** — `window.open()` was called after an `await`, which browsers treat as no longer a direct user gesture and silently block. Fixed by opening a blank tab *synchronously* on click, then navigating it once the blob is ready.
2. **Worker CDN dependency** — pdf.js needs a separate "worker" script to render; it was being fetched from an external CDN, which obviously fails with no internet. Fixed by bundling the worker locally (`public/pdf.worker.min.mjs`, regenerated automatically via a `postinstall` script — see `scripts/copy-pdf-worker.js`).
3. **Worker not reliably cached** — even served from our own origin, the browser's implicit HTTP caching isn't guaranteed (especially in dev mode). Fixed by explicitly caching the worker via the Cache API (`getPdfWorkerBlobUrl()` in `offlineCache.ts`), the same mechanism already proven for offline documents.
4. **iOS Safari canvas memory limit** (mobile-only, desktop was fine) — Safari enforces a hard ~224–384MB *cumulative* canvas memory ceiling across every canvas alive on a page at once, plus ~16.7M pixels per single canvas. The original viewer rendered every PDF page into its own permanent, always-alive canvas — a multi-page or high-res scanned document could blow past that ceiling. Fixed by rendering **one page at a time onto a single reused canvas**, with Prev/Next navigation, so at most one page's memory is ever alive regardless of document length.

If PDF viewing ever breaks again, check these four in order before assuming something new.

---

## 8. Environment variables (`.env.local`, mirrored in Vercel)

```
FIREBASE_ADMIN_PROJECT_ID
FIREBASE_ADMIN_CLIENT_EMAIL
FIREBASE_ADMIN_PRIVATE_KEY
GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET
GOOGLE_REFRESH_TOKEN          (Drive A / "default" account only — other connected
                                accounts store their refresh token in Firestore instead)
BREVO_API_KEY
GEMINI_API_KEY
GOOGLE_MAPS_API_KEY
```

**Important, already-solved gotcha:** the Google Cloud OAuth app must be in **Production** publishing status, not Testing. Testing-mode refresh tokens expire after just 7 days regardless of use — this bit both the primary account and a newly-connected one before being caught and fixed. If a connected Drive account ever shows "Unavailable" again, check publishing status first, then use the Reconnect button in Access Control's Storage panel.

---

## 9. One-time / utility scripts (`scripts/`)

- `seed-categories.js`, `seed-media-sections.js` — initial data seeding, safe to re-run (no-ops if data already exists)
- `migrate-docs-to-personal.js` — moves pre-existing documents (Firestore *and* their actual Drive files) into the Personal section
- `fix-drive-locations.js` — more targeted version of the above; checks every document's actual Drive location against its current Firestore `section` and fixes any mismatch, regardless of whether `section` is already set
- `copy-pdf-worker.js` — runs automatically via `postinstall`, keeps the local PDF worker file in sync with whatever `pdfjs-dist` version is installed
- `get-drive-token.js` — regenerates a refresh token for the primary ("default") Drive account specifically (takes `CLIENT_ID` and `CLIENT_SECRET` as arguments)

---

## 10. Deployment workflow

**2-step delivery model (as of 2026-08-02):** all fixes, redos, trials, and testing happen in the working copy at `C:\Users\Mayuk\Downloads\New folder\dutta-dashboard` (not a git repo itself). Nothing moves to the real git repo until it's prod-ready — build/`tsc`/lint all clean — and the user has explicitly confirmed it should transport. **See `TRANSPORT_LOG.md`** (in the working copy) for the running log of what's actually been moved and when; that log is the source of truth for "what's currently live in `D:\Family-Final\dutta-dashboard`," not this document.

```cmd
cd D:\Family-Final\dutta-dashboard
npm install          # always, if package.json changed — triggers postinstall too
npm run build         # catches type errors before pushing
git add .
git commit -m "..."
git push
```

Vercel auto-deploys on push to `main`. Verify at `https://dutta-family-dashboard.vercel.app` (never a deployment-hash URL). If a change *renames or removes* a file, delete the old path manually first — extracting a new zip on top of an existing folder only adds/overwrites, it never deletes what's no longer in the new version. This caused a real build failure once (a stale `src/app/family/page.tsx` left behind after the rename to `src/app/media-files/`).

---

## 11. Known pending items (as of this document)

- **Dependency upgrades (2026-08-02)** — Next.js 14.2.35→16.2.12, `firebase` 10.14.1→12.17.0, `firebase-admin` 12.3.1→13.10.0 all done, one package at a time with `npm run build` + `tsc --noEmit` as the gate per step and a full Playwright pass at the end (per the plan below, which this followed). `firebase-admin` was deliberately capped at 13.x rather than the true latest (14.x) — 14.x requires Node ≥22, and this project's CI (`.github/workflows/*.yml`) and Vercel are on Node 20; revisit this cap if/when the project moves to Node 22. Vulnerabilities dropped from 25 to 8 (0 high, 8 moderate) as a result — the last high-severity ones (`postcss`, `sharp`) were nested inside `next@16.2.12`'s own dependency tree (pinned `postcss@8.4.31`, capped `sharp@^0.34.5`); `npm audit fix` wrongly suggested downgrading `next` to 9.3.3 to "fix" them, so they were forced to patched versions via `package.json`'s `overrides` field instead (`postcss` bumped directly since it's also a direct devDependency; `sharp` — unused, since this app has no `next/image` usage — via a plain override; both needed a full `rm -rf node_modules package-lock.json && npm install` to actually take effect, a partial reinstall left the stale nested copy in place). The remaining 8 moderate are all in `firebase-admin`'s transitive `@google-cloud/*` chain (`gaxios`, `google-gax`, `uuid`, `teeny-request`, etc.) — npm's suggested fix for those is the same kind of nonsensical downgrade (to `firebase-admin@10.3.0`), not yet investigated further. See §12 for the Next 16-specific gotchas this surfaced (Turbopack, ESLint 9, `next lint` removal, `middleware`→`proxy`).
- **Root folder sanitized (2026-08-02)** — removed gitignored build/test-run artifacts (`.next/`, `test-results/`, `playwright-report/`, `tsconfig.tsbuildinfo`, all regenerated automatically) and three genuinely stale files that predated the current architecture: `storage.rules` (Firebase Auth-gated Storage rules, hardcoding real family email addresses — this app uses Google Drive API for storage and custom OTP for auth, not Firebase Storage/Auth at all), plus the unused `storage`/`hosting` keys in `firebase.json` (hosting pointed at Firebase Hosting; actual deployment is Vercel). Also removed `SETUP_GUIDE.md`, `SETUP_GUIDE_ACCURATE.md`, and `RUNBOOK.md` — all three described a hardcoded `src/lib/users.ts` member list and Firebase email-link login, superseded by the Firestore-managed `authorised_users` + OTP system this document and `CLAUDE.md` already describe accurately. Follow-up the same day: `firestore.rules` and `firestore.indexes.json` moved from the project root into `firebase/`, with `firebase.json`'s `firestore.rules`/`firestore.indexes` paths updated to match — the rest of the root config files (`next.config.js`, `tsconfig.json`, `eslint.config.mjs`, `tailwind.config.js`, `postcss.config.js`, `playwright.config.ts`, `vercel.json`) stay at the root, since their tools require it there and moving them would mean reconfiguring each tool's own discovery path for no functional benefit.
- Production re-verification of Access Control permissions and OTP lockout (built and tested, not yet explicitly re-confirmed on live production by the family)
- A Google Cloud budget alert has not yet been set (free tier only, but worth doing as real traffic grows)

For the full, granular history of every change — including exact commit-level detail on features and bug fixes across every version — see the companion **Activity Report** (`Dutta_Dashboard_Activity_Report_v7.xlsx` or later), maintained alongside this document.

---

## 12. Lessons worth remembering

- **TypeScript inference on spread Firestore data is unreliable in map/filter chains** — `{...doc.data(), id: doc.id}` inside a `.map()` sometimes loses arbitrary fields to inference, causing "property does not exist" errors on fields that are genuinely there at runtime. Fix: explicit `: any` typing on the callback when this happens.
- **A page rename needs a manual delete of the old path** before extracting new code on top (see §10).
- **Any new admin-privileged capability needs to ask "does System Admin bypass this, and should it?"** explicitly — several bugs came from a bypass shortcut (`if (role === 'admin') return fullAccess`) that stopped being safe once admins could have a *stored* restriction (Personal access) that shortcut was skipping past entirely.
- **When simulating "offline" for testing, stopping the local dev server is not the same as no internet** — it makes the entire origin unreachable, including locally-served static assets that would work fine in a genuine offline scenario. Use DevTools' Network → Offline throttling instead, with the server left running.
- **The offline-cached pdf.js worker (`getPdfWorkerBlobUrl()` in `src/lib/offlineCache.ts`) must be looked up by a version-tagged cache key, not a bare path** — pdf.js hard-fails ("API version does not match Worker version") if the main library and worker aren't the exact same version, and the original code cached the worker under the plain `/pdf.worker.min.mjs` key with a cache-hit-short-circuits-forever lookup: once a browser cached it, that browser would keep serving the old worker after every future `pdfjs-dist` upgrade, forever, with no way to self-heal (Cache Storage isn't cleared by a hard refresh). Fixed 2026-08-02 by keying the cache entry on `pdfjsLib.version` (`?v=<version>` query string) so a version bump is simply a cache miss, which takes the normal re-fetch-and-cache path and cleans up the stale entry. The same staleness risk existed implicitly via the route's `immutable` HTTP `Cache-Control` header too (`src/lib/pdfDateExtractor.ts`, which fetches the worker directly, not through the Cache API) — fixed the same way, by appending `?v=${pdfjsLib.version}` to that fetch too. **Any future `pdfjs-dist` upgrade is safe as long as `pdfjsLib.version` keeps getting passed through — don't revert `getPdfWorkerBlobUrl()` back to a version-less signature.**
- **When npm audit flags a client-side-only dependency, check whether the specific CVE is Node.js-build-specific before assuming full exposure** — jsPDF's Critical file-inclusion CVE only affected its Node.js build; this app's usage is entirely browser-side. Still worth upgrading, but useful context for prioritization.
- **After the jsPDF 2→4 upgrade, image loading needed `HTMLImageElement.decode()`, not just the `onload` event** — `onload` can fire before an image is *fully* decoded and safe to use in canvas/PDF operations in some cases; jsPDF v4's stricter internal image handling (added for its own DoS fixes) surfaced this as "The deferred DOM Node could not be resolved to a valid node." `decode()` is the stronger, MDN-recommended guarantee. See `src/lib/imageToPdf.ts`.
- **Next.js 16 defaults to Turbopack, which does not read `next.config.js`'s `webpack()` function at all.** The existing `canvas: false` alias (needed because `pdfjs-dist` optionally references the native `canvas` package, which this app never uses) had to be duplicated under `turbopack.resolveAlias`, pointed at a stub file (`empty-module.js`) since Turbopack's `resolveAlias` doesn't accept `false` like webpack's did. The `webpack()` function was kept too, for anyone building with `--webpack`. See `next.config.js`.
- **`next lint` was removed in Next.js 16** — `npm run lint` now calls `eslint .` directly. This also forced `eslint-config-next` 16.x, which requires ESLint 9's flat config — added `eslint.config.mjs` (`import nextConfig from 'eslint-config-next'; export default nextConfig;`, matching the package's own scaffold). `next build` no longer runs ESLint as part of the build step either (unlike Next 14) — lint is now fully decoupled from build/deploy, so `npm run lint` needs to be run and checked independently.
- **`eslint-config-next` 16's new `eslint-plugin-react-hooks` v7 rules (`set-state-in-effect`, `refs`, `purity`) flag a lot of standard, correct React patterns as errors** — reading `localStorage` in a mount effect (SSR-safe pattern), `URL.createObjectURL`/cleanup in an effect, resetting form state on a dependency change, and ref writes inside event handlers all got flagged. These are prep rules for the React Compiler, not bug detectors, in this codebase. Resolved with targeted `eslint-disable-next-line` comments (not a blanket rule downgrade) so the rule stays active for genuinely new code. If touching any of `finance/page.tsx`, `media-files/page.tsx`, `members/page.tsx`, `travel/page.tsx`, `app/page.tsx`, `controller/page.tsx`, `ImageEditor.tsx`, `DocumentViewerModal.tsx`, or `AuthContext.tsx`, the existing disable comments explain why each is safe.
- **`middleware.ts` was renamed to `proxy.ts`** (Next 16 deprecated the `middleware` file convention; the exported function is now named `proxy`, not `middleware`). Same auth-gating logic, just the file name and export name changed — see `src/proxy.ts`.
- **The Playwright suite is not safely repeatable back-to-back against the real Firebase project** — `verify-otp/route.ts` implements a *persistent* OTP lockout (3 wrong attempts locks the account until an admin unlocks it, no auto-expiry). `auth.spec.ts`'s "3 wrong codes locks further attempts" test deliberately triggers this against the real test accounts (`TEST_GENERAL_EMAIL`/`TEST_ADMIN_EMAIL`), and nothing resets it afterward — so a second consecutive run inherits a locked account and fails unrelated OTP-dependent tests. Clear `otp_codes/{email}` for the two test accounts before re-running the suite if this happens (there is no longer a checked-in script for this — it was a temporary local file, deleted after use each time; recreate it ad hoc if needed, or unlock via the Access Control page as any admin).
- **A hand-rolled service worker must never intercept Next.js App Router's internal RSC fetches** — client-side navigation (`<Link>` prefetch, `router.push`) re-fetches the *same URL* as the page itself, but with different headers requesting an RSC payload, not full HTML. `public/sw.js`'s first version matched same-origin GETs by URL alone, which caught these internal fetches too and corrupted Next's client-side router — symptom was **normal online navigation silently hanging**, not just an offline edge case. Fixed by narrowing interception to only `request.mode === 'navigate'` (genuine full-document navigations) and `/_next/static/*` (content-hashed build assets) — everything else, including same-URL RSC fetches, passes through untouched. Don't widen this back to "any same-origin GET" without re-solving that problem.
- **This machine's local dev environment has a real, intermittent TLS certificate trust issue** — `firebase-admin`'s Firestore connection periodically fails with `unable to verify the first certificate` (classic corporate-proxy/antivirus SSL-inspection symptom), causing OTP send/verify and other Firestore-backed routes to hang for ~49s then 500. Confirmed fix: run the dev server with `NODE_OPTIONS="--use-system-ca"`. Not applied permanently to `package.json`'s `dev` script (machine-specific, would be a no-op on Vercel/other machines) — set it manually per session when this shows up. This likely explains some of the "OTP lockout" test failures earlier misattributed purely to lockout ordering — some were probably this instead.
- **Playwright/Chromium's `context.setOffline(true)` does not reliably apply to a page created via `context.newPage()` *after* `setOffline()` was called** — the new page's navigation just hangs indefinitely instead of failing fast, even though `setOffline()` demonstrably works on already-open pages (verified via a raw in-page `fetch()` check). This is a testing-tool quirk, not an app bug — when testing offline behavior that needs a "fresh" page/session, reload the *same* already-offline-confirmed page instead of opening a new one.
- **A Service Worker's `fetch()` call inside its own handler and the *page*'s `fetch()` calls are separate execution contexts** — both need to correctly see "offline" for a network-first caching strategy to fall back to cache promptly; sanity-check both independently when debugging, don't assume one implies the other.
- **The mobile Playwright projects (`tests/mobile/`, see `playwright.config.ts`) use real WebKit for `mobile-webkit`, not Chromium's device emulation** — this is the closest free, Windows-compatible approximation to iOS Safari's actual rendering engine, but it still runs with normal desktop RAM, so it cannot reproduce iOS's OS-level memory-pressure crashes (the canvas-memory ceiling in §7). It's good for catching genuine WebKit engine bugs; it is not a substitute for real-device testing when the actual failure mode is memory-pressure-related.
- **A pre-existing selector bug in `tests/e2e/family-docs.spec.ts`'s upload test** (`getByRole('button', { name: /^upload to google drive$/i })`) doesn't match the button's real accessible name (`"⬆️ Upload to Google Drive"` — the anchored regex doesn't account for the leading emoji), so that test has been silently failing in every run all along, previously misattributed to generic "pre-existing flakiness." Fix is `/upload to google drive/i` (drop the `^$` anchors) — flagged as a separate follow-up task, not yet applied to that file as of this entry.
- **`auth.spec.ts`'s deliberate OTP-lockout test can cascade-fail every OTHER spec that logs in as `TEST_GENERAL_EMAIL`/`TEST_ADMIN_EMAIL` later in the SAME run** — not just a "run the suite twice" problem (the lockout bullet above), but a same-run, first-pass problem too, since Playwright runs spec files sequentially by default and the lockout is immediate and persistent. Confirmed while adding the Personal-access Finance/Travel restriction (§13): a focused run of just the new spec passed 10/10, but a full-suite run had `authorization.spec.ts`/`travel.spec.ts`'s general-member tests fail with "Too many attempts" purely because `auth.spec.ts` ran first and locked the account — a false regression signal that took real effort to distinguish from an actual bug. **Fixed at the root, not by test ordering:** added `src/app/api/auth/test-login/route.ts`, a secret-and-environment-gated OTP bypass (see CLAUDE.md rule 21) plus dedicated `TEST_BYPASS_GENERAL_EMAIL`/`TEST_BYPASS_ADMIN_EMAIL` accounts (seeded by `scripts/seed-test-users.js`, no real inbox needed) and a `loginBypassingOtp()` fixture helper (`tests/fixtures/test-users.ts`). Every spec except `auth.spec.ts` itself should use `loginBypassingOtp()`, not `loginAsTestUser()` — `authorization.spec.ts`, `travel.spec.ts`, and `personal-access.spec.ts` were migrated already. Also surfaced, separately: sequential slowdown under sustained load in this environment made even totally unrelated specs (`finance.spec.ts`'s slider test, `members.spec.ts`'s add-member test) time out during the same long full-suite run but pass instantly in isolation — a real environment-latency characteristic of this dev setup under a 50+ test sequential run, not a code regression; re-verify any full-suite failure in isolation before treating it as a real bug.

---

## 13. Finance/Travel restricted to Personal-access identities (2026-08-09)

**What changed:** Finance and Travel are no longer visible/reachable to any identity — admin or general member — that lacks Personal-section access. Previously, Finance was gated on `role === 'admin'` alone (so a "Non-Personal admin," §3.2/CLAUDE.md rule 3, could still see it) and Travel had no restriction at all beyond being logged in. Now both pages follow the same rule as the Personal Media/Files section itself: `hasPersonalAccess(role, permissions)` — true for System Admin always, for admins with `adminPersonalAccess !== false`, and for general members with `'personal'` in `sectionAccess`.

**Why a new helper instead of reusing `canViewSection` directly:** `hasPersonalAccess()` (`src/lib/permissions.ts`) is a thin, explicitly-named wrapper around `canViewSection(role, p, PERSONAL_SECTION_NAME)` — added so call sites gating a whole *page* (not a documents section) read clearly, and so there's one obvious name to search for when auditing this rule later.

**Enforcement happens at three independent layers, deliberately not just one:**

1. **Fast-path edge redirect** — `src/proxy.ts` decodes a `personalAccess: boolean` field baked directly into the `dutta_session` cookie at login time (`verify-otp`, `admin-login`, and `test-login` routes all set it via `hasPersonalAccess()`). This is a UX optimization only (avoids a page-content flash before redirecting) — it's explicitly allowed to go stale between logins, exactly like the cookie's `role` field already does. A missing/malformed field fails **closed** (redirect), not open.
2. **Client-side page guard** — `finance/page.tsx` and `travel/page.tsx` both run a `useEffect` that redirects to `/controller?reason=restricted` with a toast ("This page is restricted to Personal-access members.") if `hasPersonalAccess(user)` (the client-side helper, `src/contexts/AuthContext.tsx`) is false, once `loading` is settled. Deliberately reads `user.personalAccess` — a field on `SessionUser` that IS persisted to `localStorage` — not the separate `permissions` object, which is fetched fresh on every mount and stays `null` through an offline cold launch. This was a real design mistake caught during implementation: an early version read from `permissions`, which would have silently hidden Finance/Travel from a legitimately Personal-access user reopening the app offline, regressing the offline-session-restore behavior documented in §3.6/§5. `SessionUser.personalAccess` is refreshed on every successful `whoami` poll (same cadence as the rest of `permissions`), same offline-safety pattern as everything else in `AuthContext.tsx`.
3. **Real server-side enforcement** — `isPersonalAccessRequest()` (`src/lib/authGuard.ts`) is checked by `/api/finance` (both GET and POST, in addition to its existing `isAdminRequest` check) and every Travel API route (`savings`, `utilised`, `additional-savings`, `plans`, `ai-assistant`) alongside their existing `isAuthenticatedRequest` checks. This is the actual security boundary — layers 1 and 2 are just UX; a restricted identity's browser genuinely cannot pull Finance/Travel data via direct API calls either.

**Offline behavior was a first-class constraint, not an afterthought** — the whole three-layer design above was shaped around not regressing the offline session-restore behavior in §5/§3.6: the service worker's cached-navigation path never runs `proxy.ts` at all (layer 1 is a no-op offline, correctly), and layer 2 only ever acts on a definitively-known value already restored from `localStorage`, never on a pending/network-failed check — mirroring the exact pattern `checkSession()` in `AuthContext.tsx` already used for session-expiry detection.

**Testing:** `tests/e2e/personal-access.spec.ts` covers all four identity combinations (Non-Personal admin, Personal-access admin, general member with/without Personal) across nav visibility, direct URL redirect, and direct API 403, plus a System-Admin-exemption test — using the OTP-bypass login (§12's newest lesson) since this suite is about permissions, not login.

**Follow-up fix (2026-08-09, same day): the `/controller` dashboard's own card grid and stat tiles were a second, separate surface that needed the same restriction and had been missed initially.** `AppShell.tsx`'s nav bar was fixed in the original change above, but `src/app/controller/page.tsx` has its own independent `CARDS` array (Home/Finance/Media-Files/Travel/Members tiles) and its own "Family Members" count stat tile — neither was touched by the first pass, so a Non-Personal admin could still see and click into the Finance/Travel cards from the dashboard home screen even though direct navigation correctly redirected them away (caught via a real production report, not testing — a real Non-Personal admin still saw both cards after logging out/in). Fixed by adding the same `requiresPersonal: boolean` field to `DashCard` (mirroring `NavItem` in `AppShell.tsx`) and filtering the grid with `hasPersonalAccess(user)`, exactly like the nav bar. Separately, while fixing this, found and fixed a second, related bug in the same file: the "Family Members" stat tile used a bare `canViewPersonal = user?.role === 'admin' || ...` check — the exact bypass-shortcut anti-pattern §12 already warns about — instead of `hasPersonalAccess()`, so a Non-Personal admin could still see the family member count there too. Both now use `hasPersonalAccess(user)` consistently. **Lesson: when a permission rule needs enforcing across a UI, grep for every place the same *concept* is expressed, not just the same component** — `AppShell.tsx`'s nav and `controller/page.tsx`'s card grid are two visually separate lists of "which pages exist," maintained independently, and fixing one silently leaves the other stale.


---

## 14. Page Object Model (POM) documentation structure (2026-08-09)

**What:** Created a `docs/` directory with self-contained context documents for each page and the shared infrastructure. Purpose: minimize the context window needed for future feature work — an AI agent or developer working on a specific page reads only the master architecture doc + that page's context doc, not the entire codebase.

**Structure:**

```
docs/
├── architecture/
│   └── project-architecture.md   # Master: tech stack, auth layers, folder map, design system, key rules
├── pages/
│   ├── page-login.md             # /  — auth flow, OTP, session cookies, server-side files
│   ├── page-home.md              # /controller — nav cards, stat tiles, access gating
│   ├── page-media.md             # /media-files — full dependency map, DocMetadata model, upload flow, offline, Drive
│   ├── page-finance.md           # /finance — budget tracker, access rules
│   ├── page-travel.md            # /travel — savings, AI assistant Gemini pattern
│   └── page-members.md           # /members — permission CRUD, authorised_users data model
└── shared/
    └── shared-api.md             # authGuard helpers, cron routes, Drive/email/notification utils, env vars
```

**Each page doc contains:**
- Route and file path
- Full dependency table (components, contexts, lib modules, 3rd-party)
- All API routes used by that page (method + purpose)
- Data model definitions relevant to the page
- Key implementation notes (patterns, gotchas)
- Access control rules (which layers enforce what)

**How to use:** When starting work on a specific page, read `docs/architecture/project-architecture.md` (the master, ~3KB) + the relevant `docs/pages/page-<name>.md` (~1-2KB). This provides complete context for that page without loading thousands of lines of source code into the window. Cross-page changes (e.g. permissions system) should read `docs/shared/shared-api.md` too.

**Maintenance rule:** When a feature adds a new API route, component, or lib dependency to a page, update that page's context doc. When shared infrastructure changes (new auth rule, new lib module), update `project-architecture.md` and/or `shared-api.md`.


## 15. Drive folder structure fixes: duplicate subfolders, category/subfolder order, empty-folder cleanup (2026-08-16)

**Three related bugs fixed in Media/Files' Google Drive folder handling, discovered and fixed in sequence during the same session:**

**1. Duplicate subfolder creation.** `getOrCreateFolder()` in `src/lib/driveFolders.ts` built its Drive search query by interpolating the folder name raw, with no escaping. A subfolder name containing an apostrophe (e.g. "Mayukh's documents" — literally the example the upload form's own placeholder text suggests) broke the query silently; Drive returned no match on every search, so the function concluded "doesn't exist" and created a fresh duplicate folder on *every single upload* to that subfolder name, not just under concurrency. Separately, even with escaping fixed, two genuinely concurrent requests (a multi-file batch upload, two browser tabs, two people uploading near-simultaneously) resolving the exact same brand-new `(parentId, name)` folder could both see "not found" before either finished creating it — Drive has no atomic "create if not exists" operation. Fixed both: added `escapeDriveQueryValue()` for the query-escaping bug, and a Firestore-transaction-based lock (new `drive_folder_locks` collection, self-populating, no seed needed) for the concurrency bug — whichever concurrent caller's transaction commits first does the real Drive search+create; every other caller waits for that result instead of racing an independent search. The resolved folder ID is cached in the same lock document, so all future calls for that folder are a single fast Firestore read. Also added `src/app/api/drive/resolve-upload-folder/route.ts` (new) so a multi-file upload batch resolves its shared destination folder ONCE, up front, before any per-file upload starts — `VideoUploadContext.tsx` and `media-files/page.tsx`'s `handleUpload` thread the resolved folder/account ID through every file in the batch, eliminating the batch-level race entirely regardless of how many files are uploaded together.

**2. Folder order was backwards.** The structure was `Section/Subfolder/Category/file` (subfolder wrapping category); the correct structure is `Section/Category/Subfolder/file` (category wrapping subfolder — a subfolder is a further breakdown WITHIN one category, not a container spanning multiple categories). Fixed in `video-upload-init/route.ts`'s fallback resolution path and `resolve-upload-folder/route.ts`'s batch resolution path — both now create the category folder before the subfolder, nesting subfolder inside it. Found and fixed a related pre-existing bug in the same pass: `family-docs/route.ts`'s PATCH handler (category reassignment, System-Admin-only) was moving a reassigned file straight into the new category's root, silently dropping its subfolder placement — it now preserves the subfolder inside the new category, matching a fresh upload's own placement logic.

**3. Empty-folder cleanup only checked one level up.** Deleting the last file in a subfolder correctly removed the now-empty category folder (already handled before this session), but never checked whether the subfolder above THAT was now also empty — nothing ever walked that far, so the empty subfolder was left behind permanently. Fixed by having `deleteFolderIfEmpty()` report whether it actually deleted something, and adding `cleanupEmptyFolderChain()`, which uses that to walk up the tree deleting each now-empty folder in turn, **strictly bounded** by whether the affected document had a subfolder set: 2 levels (category, then subfolder) if it did, 1 level (category only) if it didn't. This bound is safety-critical — without it, walking up from a subfolder-less document's category folder would reach the SECTION folder itself (Personal/Others/etc.), which must never be deleted even when momentarily empty, since sections are persistent admin-managed structure, not ephemeral like categories/subfolders. Wired into `drive/delete/route.ts` (normal file deletion) and `family-docs/route.ts`'s PATCH handler (category reassignment's old-folder cleanup).

**One-time migration script:** `scripts/migrate-subfolder-order.js` (new) — restructures documents that already had a `subfolder` set from the old `Section/Subfolder/Category` order into the new `Section/Category/Subfolder` order, then cleans up the now-empty old folders. Supports `--dry-run` (previews every planned move, touches nothing in Drive) and a real run; follows the exact conventions of the two prior one-time scripts (`fix-drive-locations.js`, `migrate-docs-to-personal.js`) for env loading, Drive account token resolution, and per-doc try/catch tallying. The user ran the dry-run, reviewed it, then ran it for real against production Drive/Firestore data — this only needs to run once; it's idempotent (already-correct documents are skipped) but there's no need to run it again after this point.

**Lesson for future Drive-folder work:** `getOrCreateFolder()`'s search-then-create pattern has TWO independent failure modes that look identical from the outside (a duplicate folder appears) but have completely different root causes and fixes — a malformed/unescaped query (fixed with proper escaping) and a genuine concurrency race (fixed with a lock). When debugging "why do I have duplicate folders," check both before assuming it's purely a timing issue.

---

## 16. Stale Drive folder-lock cache self-heal + video streaming (2026-08-22)

**Two post-deployment bugs found and fixed:**

**1. Stale `drive_folder_locks` cache causing upload failures.** `getOrCreateFolder()` in `src/lib/driveFolders.ts` cached resolved folder IDs in Firestore (`drive_folder_locks` collection) and returned them immediately without re-checking Drive. When a folder was deleted (by the one-time migration script's cleanup pass in Transport #5, by hand in Drive's UI, or by any other path outside the app's own `deleteFolderIfEmpty`), the stale entry remained in the cache. Every subsequent upload to that folder path then failed with `Drive API 404: File not found` when Drive rejected the nonexistent folder ID as a file parent — requiring a manual `drive_folder_locks` collection wipe to recover.

Fix: before returning a cached folder ID, do a lightweight `GET /drive/v3/files/{id}?fields=id,trashed` against the Drive API. If the folder still exists and isn't trashed, return it (no behavior change for the happy path — one extra, tiny API call per cache hit). If it's gone (404) or trashed, delete the stale cache entry and fall through to the normal Firestore-transaction-based resolution path (which searches Drive and creates the folder if not found), caching the new correct ID for the future. Network errors during the verification check are handled gracefully — invalidate the cache and fall through rather than blocking the upload over a cache-validation call. The `drive_folder_locks` collection still self-populates; this fix just makes it self-healing too.

**2. Video "View" button stuck loading (hanging "…" spinner) for large videos.** `handleView` in `DocCard` (`src/app/media-files/page.tsx`) tried to fully download the entire video file as a Blob before the `<video>` element could even open — for a wedding video or any file larger than a few MB, this either took a very long time or effectively never finished, leaving the button stuck showing "…" indefinitely. The root issue: a `<video>` element is built to STREAM by requesting only a small chunk of bytes to start, then requesting more as playback progresses via HTTP Range requests — it was never designed to need the whole file up front.

Fix across three files:
- `src/app/api/drive/download/route.ts`: forwards the browser's `Range` header to Drive, passes back `206 Partial Content` with `Content-Range`/`Content-Length`/`Accept-Ranges` headers. Added `?inline=1` query param to switch `Content-Disposition` to `inline` for streaming (vs the default `attachment` for real file downloads, unchanged).
- `src/components/media/DocumentViewerModal.tsx`: added `videoStreamUrl?: string` prop; `blob` made nullable (PDFs/images always arrive via Blob; video online uses the streaming URL instead); `<video>` prefers `videoStreamUrl` when set; `handleDownload` falls back to downloading via the stream URL when there's no Blob.
- `src/app/media-files/page.tsx` (`DocCard`): added `viewerVideoUrl` state; `handleView` detects video mime types and, when online, sets a streaming URL directly (with `&inline=1`) and returns immediately — no Blob fetch at all for the normal online video case. Offline-cached videos fall through to the existing Blob path (no live server to stream from).

**Lesson:** Never route large binary files (video, audio) through a full-Blob download path before handing to a native media element. `<video>`/`<audio>` are designed for streaming via Range requests. The blob-URL pattern that works perfectly for PDFs and images (tens to hundreds of KB) was the wrong pattern for video (hundreds of MB to GB).
