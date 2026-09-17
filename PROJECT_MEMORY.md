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

- **Dependency upgrades (2026-08-02)** — Next.js 14.2.35→16.2.12, `firebase` 10.14.1→12.17.0, `firebase-admin` 12.3.1→13.10.0 all done, one package at a time with `npm run build` + `tsc --noEmit` as the gate per step. `firebase-admin` was deliberately capped at 13.x rather than the true latest (14.x) — 14.x requires Node ≥22, and this project's CI (`.github/workflows/*.yml`) and Vercel are on Node 20; revisit this cap if/when the project moves to Node 22. Vulnerabilities dropped from 25 to 8 (0 high, 8 moderate) as a result — the last high-severity ones (`postcss`, `sharp`) were nested inside `next@16.2.12`'s own dependency tree (pinned `postcss@8.4.31`, capped `sharp@^0.34.5`); `npm audit fix` wrongly suggested downgrading `next` to 9.3.3 to "fix" them, so they were forced to patched versions via `package.json`'s `overrides` field instead (`postcss` bumped directly since it's also a direct devDependency; `sharp` — unused, since this app has no `next/image` usage — via a plain override; both needed a full `rm -rf node_modules package-lock.json && npm install` to actually take effect, a partial reinstall left the stale nested copy in place). The remaining 8 moderate are all in `firebase-admin`'s transitive `@google-cloud/*` chain (`gaxios`, `google-gax`, `uuid`, `teeny-request`, etc.) — npm's suggested fix for those is the same kind of nonsensical downgrade (to `firebase-admin@10.3.0`), not yet investigated further. See §12 for the Next 16-specific gotchas this surfaced (Turbopack, ESLint 9, `next lint` removal, `middleware`→`proxy`).
- **Root folder sanitized (2026-08-02)** — removed gitignored build/test-run artifacts (`.next/`, `test-results/`, `playwright-report/`, `tsconfig.tsbuildinfo`, all regenerated automatically) and three genuinely stale files that predated the current architecture: `storage.rules` (Firebase Auth-gated Storage rules, hardcoding real family email addresses — this app uses Google Drive API for storage and custom OTP for auth, not Firebase Storage/Auth at all), plus the unused `storage`/`hosting` keys in `firebase.json` (hosting pointed at Firebase Hosting; actual deployment is Vercel). Also removed `SETUP_GUIDE.md`, `SETUP_GUIDE_ACCURATE.md`, and `RUNBOOK.md` — all three described a hardcoded `src/lib/users.ts` member list and Firebase email-link login, superseded by the Firestore-managed `authorised_users` + OTP system this document and `CLAUDE.md` already describe accurately. Follow-up the same day: `firestore.rules` and `firestore.indexes.json` moved from the project root into `firebase/`, with `firebase.json`'s `firestore.rules`/`firestore.indexes` paths updated to match — the rest of the root config files (`next.config.js`, `tsconfig.json`, `eslint.config.mjs`, `tailwind.config.js`, `postcss.config.js`, `playwright.config.ts`, `vercel.json`) stay at the root, since their tools require it there and moving them would mean reconfiguring each tool's own discovery path for no functional benefit.
- A Google Cloud budget alert has not yet been set (free tier only, but worth doing as real traffic grows)

For the full, granular history of every change — including exact commit-level detail on features and bug fixes across every version — see the companion **Activity Report** (`Dutta_Dashboard_Activity_Report_v7.xlsx` or later), maintained alongside this document.

---

## 12. Lessons worth remembering

- **TypeScript inference on spread Firestore data is unreliable in map/filter chains** — `{...doc.data(), id: doc.id}` inside a `.map()` sometimes loses arbitrary fields to inference, causing "property does not exist" errors on fields that are genuinely there at runtime. Fix: explicit `: any` typing on the callback when this happens.
- **A page rename needs a manual delete of the old path** before extracting new code on top (see §10).
- **Any new admin-privileged capability needs to ask "does System Admin bypass this, and should it?"** explicitly — several bugs came from a bypass shortcut (`if (role === 'admin') return fullAccess`) that stopped being safe once admins could have a *stored* restriction (Personal access) that shortcut was skipping past entirely.
- **The offline-cached pdf.js worker (`getPdfWorkerBlobUrl()` in `src/lib/offlineCache.ts`) must be looked up by a version-tagged cache key, not a bare path** — pdf.js hard-fails ("API version does not match Worker version") if the main library and worker aren't the exact same version, and the original code cached the worker under the plain `/pdf.worker.min.mjs` key with a cache-hit-short-circuits-forever lookup: once a browser cached it, that browser would keep serving the old worker after every future `pdfjs-dist` upgrade, forever, with no way to self-heal (Cache Storage isn't cleared by a hard refresh). Fixed 2026-08-02 by keying the cache entry on `pdfjsLib.version` (`?v=<version>` query string) so a version bump is simply a cache miss, which takes the normal re-fetch-and-cache path and cleans up the stale entry. The same staleness risk existed implicitly via the route's `immutable` HTTP `Cache-Control` header too (`src/lib/pdfDateExtractor.ts`, which fetches the worker directly, not through the Cache API) — fixed the same way, by appending `?v=${pdfjsLib.version}` to that fetch too. **Any future `pdfjs-dist` upgrade is safe as long as `pdfjsLib.version` keeps getting passed through — don't revert `getPdfWorkerBlobUrl()` back to a version-less signature.**
- **When npm audit flags a client-side-only dependency, check whether the specific CVE is Node.js-build-specific before assuming full exposure** — jsPDF's Critical file-inclusion CVE only affected its Node.js build; this app's usage is entirely browser-side. Still worth upgrading, but useful context for prioritization.
- **After the jsPDF 2→4 upgrade, image loading needed `HTMLImageElement.decode()`, not just the `onload` event** — `onload` can fire before an image is *fully* decoded and safe to use in canvas/PDF operations in some cases; jsPDF v4's stricter internal image handling (added for its own DoS fixes) surfaced this as "The deferred DOM Node could not be resolved to a valid node." `decode()` is the stronger, MDN-recommended guarantee. See `src/lib/imageToPdf.ts`.
- **Next.js 16 defaults to Turbopack, which does not read `next.config.js`'s `webpack()` function at all.** The existing `canvas: false` alias (needed because `pdfjs-dist` optionally references the native `canvas` package, which this app never uses) had to be duplicated under `turbopack.resolveAlias`, pointed at a stub file (`empty-module.js`) since Turbopack's `resolveAlias` doesn't accept `false` like webpack's did. The `webpack()` function was kept too, for anyone building with `--webpack`. See `next.config.js`.
- **`next lint` was removed in Next.js 16** — `npm run lint` now calls `eslint .` directly. This also forced `eslint-config-next` 16.x, which requires ESLint 9's flat config — added `eslint.config.mjs` (`import nextConfig from 'eslint-config-next'; export default nextConfig;`, matching the package's own scaffold). `next build` no longer runs ESLint as part of the build step either (unlike Next 14) — lint is now fully decoupled from build/deploy, so `npm run lint` needs to be run and checked independently.
- **`eslint-config-next` 16's new `eslint-plugin-react-hooks` v7 rules (`set-state-in-effect`, `refs`, `purity`) flag a lot of standard, correct React patterns as errors** — reading `localStorage` in a mount effect (SSR-safe pattern), `URL.createObjectURL`/cleanup in an effect, resetting form state on a dependency change, and ref writes inside event handlers all got flagged. These are prep rules for the React Compiler, not bug detectors, in this codebase. Resolved with targeted `eslint-disable-next-line` comments (not a blanket rule downgrade) so the rule stays active for genuinely new code. If touching any of `finance/page.tsx`, `media-files/page.tsx`, `members/page.tsx`, `travel/page.tsx`, `app/page.tsx`, `controller/page.tsx`, `ImageEditor.tsx`, `DocumentViewerModal.tsx`, or `AuthContext.tsx`, the existing disable comments explain why each is safe.
- **`middleware.ts` was renamed to `proxy.ts`** (Next 16 deprecated the `middleware` file convention; the exported function is now named `proxy`, not `middleware`). Same auth-gating logic, just the file name and export name changed — see `src/proxy.ts`.
- **A hand-rolled service worker must never intercept Next.js App Router's internal RSC fetches** — client-side navigation (`<Link>` prefetch, `router.push`) re-fetches the *same URL* as the page itself, but with different headers requesting an RSC payload, not full HTML. `public/sw.js`'s first version matched same-origin GETs by URL alone, which caught these internal fetches too and corrupted Next's client-side router — symptom was **normal online navigation silently hanging**, not just an offline edge case. Fixed by narrowing interception to only `request.mode === 'navigate'` (genuine full-document navigations) and `/_next/static/*` (content-hashed build assets) — everything else, including same-URL RSC fetches, passes through untouched. Don't widen this back to "any same-origin GET" without re-solving that problem.
- **This machine's local dev environment has a real, intermittent TLS certificate trust issue** — `firebase-admin`'s Firestore connection periodically fails with `unable to verify the first certificate` (classic corporate-proxy/antivirus SSL-inspection symptom), causing OTP send/verify and other Firestore-backed routes to hang for ~49s then 500. Confirmed fix: run the dev server with `NODE_OPTIONS="--use-system-ca"`. Not applied permanently to `package.json`'s `dev` script (machine-specific, would be a no-op on Vercel/other machines) — set it manually per session when this shows up. This likely explains some of the "OTP lockout" test failures earlier misattributed purely to lockout ordering — some were probably this instead.

---

## 13. Finance/Travel restricted to Personal-access identities (2026-08-09)

**What changed:** Finance and Travel are no longer visible/reachable to any identity — admin or general member — that lacks Personal-section access. Previously, Finance was gated on `role === 'admin'` alone (so a "Non-Personal admin," §3.2/CLAUDE.md rule 3, could still see it) and Travel had no restriction at all beyond being logged in. Now both pages follow the same rule as the Personal Media/Files section itself: `hasPersonalAccess(role, permissions)` — true for System Admin always, for admins with `adminPersonalAccess !== false`, and for general members with `'personal'` in `sectionAccess`.

**Why a new helper instead of reusing `canViewSection` directly:** `hasPersonalAccess()` (`src/lib/permissions.ts`) is a thin, explicitly-named wrapper around `canViewSection(role, p, PERSONAL_SECTION_NAME)` — added so call sites gating a whole *page* (not a documents section) read clearly, and so there's one obvious name to search for when auditing this rule later.

**Enforcement happens at three independent layers, deliberately not just one:**

1. **Fast-path edge redirect** — `src/proxy.ts` decodes a `personalAccess: boolean` field baked directly into the `dutta_session` cookie at login time (`verify-otp`, `admin-login`, and `test-login` routes all set it via `hasPersonalAccess()`). This is a UX optimization only (avoids a page-content flash before redirecting) — it's explicitly allowed to go stale between logins, exactly like the cookie's `role` field already does. A missing/malformed field fails **closed** (redirect), not open.
2. **Client-side page guard** — `finance/page.tsx` and `travel/page.tsx` both run a `useEffect` that redirects to `/controller?reason=restricted` with a toast ("This page is restricted to Personal-access members.") if `hasPersonalAccess(user)` (the client-side helper, `src/contexts/AuthContext.tsx`) is false, once `loading` is settled. Deliberately reads `user.personalAccess` — a field on `SessionUser` that IS persisted to `localStorage` — not the separate `permissions` object, which is fetched fresh on every mount and stays `null` through an offline cold launch. This was a real design mistake caught during implementation: an early version read from `permissions`, which would have silently hidden Finance/Travel from a legitimately Personal-access user reopening the app offline, regressing the offline-session-restore behavior documented in §3.6/§5. `SessionUser.personalAccess` is refreshed on every successful `whoami` poll (same cadence as the rest of `permissions`), same offline-safety pattern as everything else in `AuthContext.tsx`.
3. **Real server-side enforcement** — `isPersonalAccessRequest()` (`src/lib/authGuard.ts`) is checked by `/api/finance` (both GET and POST, in addition to its existing `isAdminRequest` check) and every Travel API route (`savings`, `utilised`, `additional-savings`, `plans`, `ai-assistant`) alongside their existing `isAuthenticatedRequest` checks. This is the actual security boundary — layers 1 and 2 are just UX; a restricted identity's browser genuinely cannot pull Finance/Travel data via direct API calls either.

**Offline behavior was a first-class constraint, not an afterthought** — the whole three-layer design above was shaped around not regressing the offline session-restore behavior in §5/§3.6: the service worker's cached-navigation path never runs `proxy.ts` at all (layer 1 is a no-op offline, correctly), and layer 2 only ever acts on a definitively-known value already restored from `localStorage`, never on a pending/network-failed check — mirroring the exact pattern `checkSession()` in `AuthContext.tsx` already used for session-expiry detection.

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

---

## 17. Investment Horizon Advisor — page scaffold + entry point (2026-08-28)

**Phase 1 of a phased build.** Only the route, its access gating, the Finance-page entry
point and the docs exist so far — no data layer, no API routes, no calculations.

### What was added

| File | Change |
|---|---|
| `src/app/investments/page.tsx` | **New.** Page scaffold + three-condition client guard |
| `src/app/finance/page.tsx` | Header now carries a "📈 Investment Horizon" button |
| `src/proxy.ts` | `/investments` added to **all three** route lists |
| `docs/pages/page-investments.md` | **New.** POM context doc |
| `docs/pages/page-finance.md` | Notes the new entry-point button |
| `CLAUDE.md` | Rules 23 + 24; POM doc tree entry |

### The standing guardrail (CLAUDE.md rule 23)

The user stated it verbatim: *"The app should only do a suggestion and manual entry.
There should not be any bank transactions involved. Real investment always stays
manually."*

So the feature **suggests and records, never transacts** — no order/transfer/payment
path, no stored broker credential, no auto-execution. Not confirmation-gated; **absent
from the codebase.** The broker *trading* APIs (Groww Trade API ₹7,068/yr, INDstocks)
were evaluated and declined: the same token that reads holdings can place orders, and
Groww's daily token expiry would force storing the TOTP seed — strictly worse than
storing a password. Read-only ingest is via after-the-fact statement upload instead.

### Access: identical to `/finance`, gated at three layers

Admin role **AND** Personal-access. Because the rules match Finance exactly, the
entry-point button needs no gating of its own — anyone who can see the Finance page can
see this one.

1. `src/proxy.ts` — added to `ADMIN_ONLY_ROUTES`, `PERSONAL_ONLY_ROUTES` **and**
   `PROTECTED_ROUTES` (cookie fast-path, not the security boundary)
2. `src/app/investments/page.tsx` — `useEffect` guard, mirroring Finance's three checks
3. `isPersonalAccessRequest()` — to be applied to every future `/api/investments/*` route
   (**the real enforcement**)

**Deliberately NOT in `AppShell` nav or the `/controller` CARDS grid** — reached only
from Finance. Rule 19's warning still applies if it is ever promoted to top-level:
update both surfaces together.

### Why the sections render "Not connected"

This is a financial-statement surface. The user's rule: *"as its financial statement
never guess any current valuation."* An unpopulated section therefore shows an explicit
"Not connected" pill rather than sample or placeholder figures, so a scaffold value can
never be mistaken for a real holding.

### Verification

- `npm run build` — clean; `/investments` registered as a static route
- `npm run lint` — the three touched files are clean. The 186 pre-existing errors live
  in generated `playwright-report/` trace assets (which arguably should be ignored by
  `eslint.config.mjs`) plus `media-files/page.tsx` and `DocumentViewerModal.tsx`.

### Still to come

Data layer (`src/lib/investments/*`), API routes, statement parsers and reconciliation,
the contribution planner, and charting via `recharts` — **already installed at ^2.12.7**,
so no new dependency is needed.

---

## 18. CORRECTION: the deployed app CAN call MCPs — INDmoney OAuth integration (2026-08-28)

### The wrong belief, and why it mattered

Planning recorded this as a load-bearing architectural fact:

> "MCP connects to a Claude client, not to a Vercel server. It is therefore **not** a
> background feed the deployed app can poll."

**This is false.** It shaped the entire ingest design — pushing everything toward manual
statement upload — on a premise that was never tested. Verified false on 2026-08-28.

A remote MCP server is **plain HTTP**: Streamable HTTP transport carrying JSON-RPC,
behind ordinary OAuth 2.1. Nothing about it requires a Claude client. Any HTTP client
can speak it, including a Next.js route handler on Vercel. No SDK is needed — `fetch`
plus JSON is sufficient.

### What was empirically verified

| Probe | Result |
|---|---|
| `GET /.well-known/oauth-authorization-server` | Standard OAuth 2.1 metadata; S256 PKCE; `grant_types: [authorization_code, refresh_token]` |
| `GET /.well-known/oauth-protected-resource/mcp` | `scopes_supported: ["portfolio:read"]` — **read-only, server-enforced** |
| `POST /mcp` unauthenticated | `401` + `WWW-Authenticate: Bearer` — correct challenge |
| `POST /register` (RFC 7591 DCR) | **`201 Created`** — open dynamic registration, arbitrary redirect URI accepted, no manual onboarding |
| `GET /authorize` with our client | `302` → `mcp.indmoney.com/auth-redirect` → **`200 www.indmoney.com/authx`**, the real login page |

**Dynamic client registration is open.** Posting a client name and redirect URIs returns
a usable `client_id` + `client_secret` immediately, with no partner agreement. That is
what makes this viable for a personal app.

**The credential step never touches this app.** At `/authorize`, INDmoney substitutes its
*own* internal `client_id` and its *own* redirect (`mcp.indmoney.com/auth-callback`) for
the login. Mobile number, OTP and MPIN are entered on `indmoney.com`. This app receives
only an authorization code.

### Why storing this token is acceptable (rule 23 re-scoped)

Rule 23 originally said "no persisted API tokens", full stop. That was too blunt — it
banned by mechanism rather than by capability. The distinction that actually matters:

| Credential | Can it move money? | Storable? |
|---|---|---|
| **INDmoney MCP token** (`portfolio:read`, server-enforced) | **No** | ✅ Yes |
| Groww Trade API key + TOTP seed | **Yes** — places orders | ❌ Never |
| Broker session JWT (community MCP) | **Yes** — full account | ❌ Never |
| Bank / UPI / payment credential | **Yes** | ❌ Never |

The INDmoney token **cannot** place an order, transfer funds, or change settings —
INDmoney enforces that at its own authorization server, on the correct side of the trust
boundary. The guardrail's *intent* ("no credential that can move money") is intact.

**`api.indstocks.com` remains DECLINED.** It is a *trading* API — the same token reads
holdings and places orders. That fails the guardrail's intent, not merely its wording.
Do not revisit.

### What was built

| File | Role |
|---|---|
| `src/lib/investments/indmoneyOAuth.ts` | PKCE, authorize-URL builder, code exchange, refresh, Firestore persistence |
| `src/app/api/investments/indmoney/authorize/route.ts` | Starts the flow; sets a 10-min httpOnly flow cookie |
| `src/app/api/investments/indmoney/callback/route.ts` | State check, code exchange, persist; redirects with a status flag only |
| `src/app/api/investments/indmoney/status/route.ts` | GET connection state (never the token); DELETE revokes + clears |

**Firestore:** `investment_connections/indmoney` — `{accessToken, refreshToken, expiresAt, scope, connectedAt, lastRefreshedAt}`. Server-only, Admin SDK.

**Env (`.env.local`, gitignored):** `INDMONEY_CLIENT_ID`, `INDMONEY_CLIENT_SECRET`, `INDMONEY_REDIRECT_URI`.

### Security properties to preserve

- **Scope is `portfolio:read` only.** The authorization server also offers `market:read`
  — do **not** widen it. Minimal scope is the entire basis for storing the token.
- Tokens are **never** returned by any route, nor embedded in a page. `status` returns
  metadata only.
- PKCE verifier + state live in an `httpOnly`, path-scoped, 10-minute cookie. `sameSite:
  'lax'` is required — the callback arrives as a top-level GET from `indmoney.com`, and
  `strict` would drop both this cookie and `dutta_session`.
- State mismatch, expiry, denial and exchange failure all redirect with a generic flag.
  **Never echo the code, verifier or secret** into a URL, log or error message.
- All four routes are gated `isAdminRequest` + `isPersonalAccessRequest`. Verified:
  unauthenticated `authorize` returns **403 rather than starting a flow**, and `callback`
  rejects a forged `code`/`state`.

### Known limits — this does NOT replace CAS

Re-confirmed, unchanged by this work: the MCP exposes **no acquisition dates, no lot
granularity**, and `xirr` returns 0. It is a **live-valuation** source only. FIFO tax,
ELSS lock-in and the exit engine still require CAS. The statement-upload pipeline is not
superseded.

**Value today is genuinely small** — the US sleeve is ~₹24,527, under 1% of ₹34.33L, and
is build-only until Aug 2028. This was built because DCR is architecturally interesting
and the correction needed recording, not because it closes a pressing gap. It earns its
keep once the US sleeve is material (~10%+).

### Verification

`npm run build` clean, all four routes registered. `npm run lint` — new files clean
(the standing 186 errors are pre-existing: generated `playwright-report/` assets plus
`media-files/page.tsx` and `DocumentViewerModal.tsx`).

**Not yet done:** no user has completed the consent flow, so no token has ever been
minted. The MCP `tools/call` layer (`tools/list`, `networth_holdings`) is not built.

---

## 19. US sleeve raised to 25%, and the Investment Horizon visual language (2026-08-28)

### Allocation change

The user set the US share of each monthly contribution to **25%**, replacing the earlier
21% (which was 5% stocks + 16% ETF):

| Sleeve | Share of monthly contribution | Preference |
|---|---|---|
| US ETFs | **15%** | existing holdings |
| US individual stocks | **10%** | existing holdings |
| **US total** | **25%** | |
| India | 75% | (allocated elsewhere) |

Defined once as `US_TARGET` in `src/lib/investments/usAllocation.ts`. **Do not hardcode
these percentages at call sites** — they are a neutral target the valuation tilt engine is
expected to modulate later, and the user has said more than once that the split must not
be fixed.

### Method: cash-flow rebalancing, never selling

`allocateSleeve()` directs each month's money at whichever holdings sit furthest **below**
target weight, so the book drifts toward target using new money only. This is the same
principle as the contribution-tilt design in §17's plan, applied per-symbol:

- Nothing is ever sold — preserves the US 24-month LTCG clock (US investing began Aug 2026,
  so the whole sleeve is short-term and **build-only until ~Aug 2028**), and sidesteps the
  rebalancing drag documented earlier.
- With no explicit targets supplied, **current weights ARE the target**, so the default
  behaviour is weight-preserving rather than opinionated. Supplying targets later (from the
  tilt engine) turns it into genuine drift correction with no code change.
- Rounding residue is pushed onto the largest row so each sleeve total is **exact**.

Verified against the recorded US book (VOO/QQQ/EWY, NVDA/TSM/AMZN — total ₹24,527) at a
₹70,000 monthly contribution: US ₹17,500 = ETF ₹10,500 + stocks ₹7,000, rows summing
exactly, India remainder ₹52,500. Eight assertions pass, including that USD is **null
rather than estimated** when no FX rate is available.

### Visual language — deliberately unlike every other page

The user asked for a professional look **different from the rest of the app**. Every other
page is white cards on light grey (`shadow-card`, `rounded-card`). `/investments` is a dark
institutional slab:

- `bg-navy-900` canvas; hairline `border-white/10` rules instead of card shadows
- `tabular-nums` throughout so figure columns align — this matters on a statement
- Uppercase micro-labels at `text-[10px] tracking-[0.18em]`
- `gold-400` reserved for **one** figure (the US sleeve total) and the primary action
- Figure strip uses `divide-x` hairlines, not boxes

Intent: a research terminal, not a household dashboard. **Keep it distinct if restyled.**

### Never guess a figure (standing rule, applied here)

Per the user's rule *"as its financial statement never guess any current valuation"*:
no holdings → a connect prompt, not sample rows; no USD/INR rate → an em-dash, not an
estimated conversion; unreadable holdings → excluded and surfaced in a warning.

### Two gotchas hit during this work

1. **`useSearchParams()` fails the build** — it forces the whole page into a Suspense
   boundary for static export (`missing-suspense-with-csr-bailout`). For a client-only
   effect, read `new URLSearchParams(window.location.search)` instead.
2. **`react-hooks/set-state-in-effect`** — the mount fetch originally called a `load()`
   helper that sets a busy flag synchronously. Restructured so `setData` only runs after
   an `await`, with a cancellation flag. Caught by `npm run lint`, **not** by `npm run
   build` (rule 12 — they are separate gates).

### Verification status

`npm run build` clean; `npm run lint` clean for all new files. All four API routes reject
unauthenticated callers with **403** — including `authorize`, which returns 403 rather
than starting an OAuth flow, and `us-allocation`.

**NOT yet verified:** the rendered page. It requires an authenticated Personal-access
session, and `TEST_LOGIN_SECRET` is correctly confined to `.env.test` (rule 21), so no
screenshot of the live page has been taken. The MCP response shape for `networth_holdings`
is also unconfirmed — `normaliseHoldings()` is written defensively and reports what it
could not read. **Tighten it into a typed parser once a real payload is observed.**

---

## 20. Life goals + FIRE corpus — pure calculation library (2026-08-28)

### What this is

Five goals were worked out with the user across a long conversation: **FIRE/retirement,
own house, marriage, contingency fund, and education**. `src/lib/investments/goals.ts`
is the pure calculation layer for all of them — no I/O, no Firestore, no UI wiring yet.
21 unit-test assertions pass (verified via an isolated `tsc`+`node` run, same discipline
as `usAllocation.ts`).

### The FIRE number was wrong before this, and the fix matters

The first FIRE figure given to the user (₹3.96Cr, 33× × ₹1L/mo×12) was **corpus-if-
retiring-today** — it never inflated 15 years forward to the actual retirement date. The
user caught this ("I guess the amount is not coming correctly"). Corrected:

```
futureAnnualSpend = monthlySpendToday × 12 × (1 + spendInflationRate)^yearsToRetirement
corpusForSteadySpend = futureAnnualSpend × multiplier
```

At ₹1L/mo, 33×, 6%/yr, 15 years → **₹9.49 Cr** (nominal, 2041), not ₹3.96Cr. **Any future
FIRE-adjacent code must inflate to the target date — never present a today's-₹ multiple
as if it were the answer.** This is the same class of error the project has hit before
with valuation/currency figures — see PROJECT_MEMORY §18's currency-adjustment section
for the parallel case.

### Decisions locked with the user, 2026-08-28

| Decision | Choice |
|---|---|
| FIRE multiplier | **33×** (~3.03% SWR), changed from an initial 25× |
| Monthly spend | **₹1,00,000** (also doubles as the contingency-fund base) |
| Education (₹2Cr by 2043 @10%/yr, already nominal) | **Folded into the FIRE corpus** as a scheduled 2043 lump withdrawal — not a separate pre-retirement pot |
| Existing fixed income | **₹60 Lakh** (FD/PPF/EPF/gratuity) — confirmed by the user after an "LPA vs L" ambiguity was flagged and resolved |
| Contribution model | **Single monthly pool**, app decides the per-goal split — not dedicated amounts per goal |
| House funding | **Dedicated monthly slice**, despite being a soft (undated-in-spirit) 10-year target |

### 🔴 Known simplification — told to the user plainly, not hidden in code

Routing the ₹2Cr education cost through the FIRE corpus as a **lump withdrawal 2 years
into retirement** (2043, vs a 2041 retirement date) introduces sequence-of-returns risk
that a flat "33× annual spend" multiple does not model — a large withdrawal early in
retirement is a very different stress than smooth monthly drawdown, especially in a down
market. `calculateFireCorpus()` does **not** simulate this; it treats the lump withdrawal
as additive. `totalCapitalRequired` explicitly sums nominal figures from **different
dates** (2041 retirement corpus + 2043 education withdrawal) — flagged in the code
comment as a stated simplification, not a true single point-in-time number.

### The mitigation: liability-matched glide path, asymmetric by design

The user's own words: *"I am not interested to gain much or lose much... if you find a
trend in the near future, the app should cautiously change the allocation."* Built as:

```
DEFAULT_GLIDE_SCHEDULE: 5yr out → 20% safe, 4yr → 40%, 3yr → 60%, 2yr → 80%, 1yr → 95%, 0 → 100%
safeAssetFraction(yearsToTarget)       — linear interpolation between breakpoints
cautiousSafeAssetFraction(years, signal) — 'elevated' pulls the glide 1yr forward
                                            (Math.max against the base — NEVER relaxes
                                            below the default schedule for 'normal')
```

**The asymmetry is the entire point** — mirrors the "hurdle-gated, never casual" selling
principle from the original tilt-engine design (§17's plan): this mechanism can only
ratchet toward caution when the same own-history valuation signal already designed for
the main portfolio reads elevated risk. It never relaxes safety to chase a rally. Applies
to every dated goal (house 2036, FIRE 2041, marriage ~2050), not just education.

**A real off-by-one was caught during testing**: at exactly the schedule's furthest
breakpoint (5 years out), `safeAssetFraction` returned 0% instead of the schedule's 20% —
the boundary check used `>=` where it needed `>`. Fixed; verified by an explicit test
(`safeAssetFraction(5) === 0.20`). Worth remembering if the schedule is ever extended.

### Verification

Isolated `tsc` + `node` test run: **21/21 assertions pass**, including the FIRE corpus
figures (₹9.49Cr steady-spend, ₹11.49Cr total incl. education, ₹1.54Cr fixed-income
future value, ₹9.95Cr net new investing needed), house/marriage future values, and the
glide-path monotonicity + asymmetry properties. `npm run build` and `npm run lint` both
clean.

### Still to come

No Firestore schema, no API route, no UI. This is calculation-only. Next step is wiring
`GOALS_CONFIG_2026_08_28` into an editable Firestore-backed store and surfacing it on
`/investments` (or a dedicated goals section) — not yet started.

---

## 21. Custom goals sub-page + a real Firestore transport bug found while testing it (2026-08-28)

### What was built

`/investments/goals` — a sub-page of `/investments`, reached by one button, same
relationship as `/investments` has to `/finance`. No proxy.ts change was needed:
`startsWith('/investments')` already covers `/investments/goals`.

- `src/lib/investments/goals.ts` extended with: `requiredMonthlySip()` (standard
  ordinary-annuity formula, solved for payment), `requiredMonthlyForExistingGoals()`,
  `CustomGoal`/`evaluateCustomGoal()`/`evaluateCustomGoals()` (a **waterfall** — custom
  goals are funded in the order added; once one can't be funded, nothing is assumed left
  for goals after it), and `estimateFireDelayYears()` (bounded forward search for how
  many extra years of contributions would make a reduced FIRE allocation sufficient).
- `src/app/api/investments/goals/route.ts` — GET (official goals + evaluated custom
  goals), POST (add), DELETE (remove). Firestore collection `investment_custom_goals`.
- `src/app/investments/goals/page.tsx` — table of the five life goals, a waterfall list
  of custom goals with achievable/not-achievable badges, an add form.

16 new unit-test assertions pass (isolated `tsc`+`node`, same discipline as before) —
including that `requiredMonthlySip()` correctly inverts the future-value-of-annuity
formula, that an easily-affordable goal clears with zero FIRE impact, that an expensive
one is correctly flagged with a computed delay, and that `estimateFireDelayYears`
degrades to `null` (not a wrong number) when unsolvable within its bound.

### 🔴 A real, load-bearing bug found in `firebaseAdmin.ts` — fixed for the whole app

Testing this page surfaced the true root cause of the ~43s "Firestore is slow" pattern
observed earlier (§19/20): **not latency — a TLS certificate verification failure
specific to gRPC**, the Admin SDK's default transport:

```
Error: 14 UNAVAILABLE: No connection established. Last error: Error: unable to verify
the first certificate; if the root CA is installed locally, try running Node.js with
--use-system-ca.
```

Plain `fetch()` calls in the same process (Yahoo Finance, INDmoney's OAuth endpoints)
never hit this — only gRPC's separate TLS stack did. Consistent with a sandbox
TLS-inspecting proxy whose CA isn't in gRPC's trust store, but IS trusted by Node's
regular HTTPS stack.

**Fix applied in `getAdminDb()`**: `adminDb.settings({ preferRest: true })`, forcing
Firestore onto REST (the same HTTPS path as `fetch()`) instead of gRPC. This is a
**shared, app-wide change** — every route using `getAdminDb()` benefits, not just
`/investments`. Confirmed: response time on the exact route that previously took ~43s
dropped to **~111ms** after the fix. Safe because this app only ever does one-shot
`get()`/`set()`/`delete()` calls — no realtime `onSnapshot()` listeners anywhere, which
is the one thing REST can't do that gRPC can.

**A second layer was still needed.** Even over REST, the SAME certificate error recurred
**intermittently** — first call in a session succeeded, the next two failed identically.
That inconsistency is the signature of flaky network infrastructure (not a deterministic
code fault), so `withFirestoreRetry()` was added to `firebaseAdmin.ts` — a short, bounded
retry (2 retries, 500ms backoff) wrapping any Firestore operation. Applied to all three
handlers in the new goals route.

**⚠️ Even 3 attempts is not always enough.** Verified live: two consecutive manual
"Add goal" clicks both failed with the identical error despite the retry wrapper — a
different, more persistent failure signature than the original single-request
intermittency, possibly a poisoned/reused connection in Node's HTTP keep-alive pool that
retries alone don't route around. **Not chased further** — tuning low-level HTTP agent
settings for what is very likely a sandbox-specific network quirk was judged
diminishing-returns. GET (read-only, pure computation for the five official goals) was
confirmed working reliably; POST (write, custom goals) was NOT successfully verified
end-to-end in this session.

**Every route now degrades gracefully rather than rendering nothing or crashing** — the
same lesson from §19 (the "Temporarily unavailable" pattern on `/investments`) was
applied here too: `officialGoalsSummary()` is pure computation and always renders even
if `loadCustomGoals()` fails; POST/DELETE return a clean caught JSON error instead of an
unhandled exception.

### Still unverified

Adding a custom goal end-to-end through the UI. The code path is believed correct — GET
reads the same collection and works, and the POST failure occurs at the identical
Firestore-write point already root-caused above, not in validation or route logic — but
this was NOT confirmed with a passing live test. **Retest once deployed to Vercel**,
where this sandbox-specific network path won't exist; if it still fails there, that
would indicate something genuinely different is wrong.

---

## 22. Contingency fund removed as a separate goal (2026-08-28)

The user pointed out the contingency fund (₹6-12L, ~₹71,293/mo required) was already
covered many times over by the ₹60L existing fixed income (FD/PPF/EPF/gratuity) —
carving out a **separate** dedicated monthly SIP for it would double-count money that
already exists. Removed from `GOALS_CONFIG_2026_08_28`, `requiredMonthlyForExistingGoals()`,
`officialGoalsSummary()`, and the goals-page table. **Now four goals, not five.**

**Confirmed this is NOT the same thing as the FIRE fixed-income netting** — the user
asked directly whether the ₹60L was already considered for FIRE, and it was, unrelated
to this removal: `calculateFireCorpus()` has netted the ₹60L against the FIRE corpus
(projected forward to ₹1.54Cr at 6.5%/yr, then subtracted from `totalCapitalRequired`)
since the corpus calculation was first built in §20. That logic is untouched. The two
facts together: the ₹60L reduces what FIRE needs from new investing, AND is large enough
that no separate contingency SIP is needed on top — neither claims the same rupee twice.

**Combined required-monthly dropped accordingly**: ₹3,80,538/mo → **₹3,09,244/mo**,
exactly the ₹71,293/mo contingency line removed. Verified live on `/investments/goals`.

Build and lint clean (same 186 pre-existing errors, unrelated to this feature).

---

## 23. One monthly-pool input, not two (2026-08-28)

The user pointed out `/investments/goals` had grown its own separate editable "Total
monthly investable pool" input, duplicating the one already on `/investments`
("Amount to invest this month"). Two independently-editable numbers for the same concept
is a real correctness risk — they could silently drift apart.

**Fixed by making the Goals page a consumer, not a second source of truth:**

- `/investments`'s Goals button now passes the current amount as a query param:
  `` `/investments/goals?monthly=${Number(monthly) || 0}` ``
- `/investments/goals/page.tsx` reads `?monthly=` on mount (`pool` state is
  `number | null` until resolved) and displays it **read-only**, with a "Refresh" button
  to retry the fetch and a "change on Investment Horizon →" link back to the one place
  it's actually editable.
- If the query param is absent (e.g. a bookmarked/direct link), falls back to
  `INITIAL_POOL` (₹70,000) — same default the page always had.

**Same lint fix needed a second time**: reading `window.location.search` and calling
`setState` synchronously as the first statement of a `useEffect` trips the
`set-state-in-effect` rule even for a legitimate one-time external read. Deferred via
`queueMicrotask(() => setPoolValue(resolved))` — third occurrence of this exact pattern
in the investments feature (see §19's `useSearchParams()`/mount-fetch fixes). **Worth
extracting into a shared helper if a fourth case shows up.**

### Verified live, end-to-end

Set ₹85,000 on `/investments`, clicked through to Goals, confirmed the URL carried
`?monthly=85000` and the page displayed `₹85,000` read-only with correctly recalculated
figures (four goals still summing to ₹3,09,244/mo, unaffected by the pool value since
that only feeds custom-goal headroom).

**Automation note, not a product bug**: while testing this, `computer` clicks using a
stale `ref` from an earlier `read_page` call resolved to the wrong coordinates after the
page layout shifted (post-typing reflow) — the click silently landed nowhere. Re-reading
the page (fresh `ref`) or clicking raw screenshot coordinates both worked. Purely a
browser-automation gotcha for future testing in this environment, not application code.

Build and lint clean (same 186 pre-existing errors, unrelated).

---

## 24. Shortfall tracking built; a real bug found and fixed live (2026-08-28)

Built the feature the user asked for: "if I invest less than expected, show a shortfall
that either rolls into next month or lets me extend the years."

### What was built

- `goals.ts`: `computeShortfall()`, `estimateCombinedDelayYears()` (extends FIRE's
  horizon — the dominant ~71% driver — until a reduced monthly contribution becomes
  sufficient on its own; house/marriage held fixed, documented as a deliberate scope
  limit, same spirit as `estimateFireDelayYears`), `MonthlyContributionRecord` type.
- **A real TypeScript bug caught before shipping**: `GOALS_CONFIG_2026_08_28` used
  `as const`, narrowing `yearsToRetirement: 15` to the literal type `15` — the compiler
  correctly refused an extension function trying to assign a computed `number` to it.
  Fixed with an explicit `GoalsConfig` interface (widened types) instead of relying on
  `as const` inference; `GOALS_CONFIG_2026_08_28` now typed as `GoalsConfig` explicitly.
  **Use `GoalsConfig` as the type everywhere a config is passed around — never
  `typeof GOALS_CONFIG_2026_08_28`,** which reintroduces the same literal-narrowing trap.
- `src/app/api/investments/goals/monthly/route.ts` — GET (this month's status), POST
  (record actual amount, or resolve a shortfall via `rolled_forward` | `years_extended`).
  A `fireYearsOverride` + running `carriedShortfall` live in
  `investment_goals_settings/config`; `applyFireYearsOverride()` is now shared between
  this route and the main goals route so both always agree on the effective FIRE horizon.
- UI: a "This month's actual vs. required" card on the goals page, with both resolution
  buttons showing the live-computed numbers (e.g. "Extend FIRE by 12 years instead").

### 🔴 A real bug found live, not caught by build/lint

The monthly route's **GET** handler was the one place in this whole feature that did
**not** wrap its Firestore read in try/catch (POST already did). When the sandbox's
now-familiar intermittent TLS flakiness (§21) struck, this handler crashed to an
**empty-body 500** instead of degrading gracefully — and because the client-side fetch
effect's `catch` block was deliberately silent (by design, so a status-check failure
doesn't block the rest of the page), the failure was **completely invisible**: "Required
this month" just showed "—" forever with no error, no toast, nothing. Caught only by
manually navigating and checking network requests + server logs.

**Fixed**: wrapped both Firestore calls (`loadSettings()`, the record lookup) in
try/catch, degrading to `settings = {}` (no override, no carried shortfall) and
`recordError` respectively — same resilience pattern as every other route in this
feature, now applied consistently everywhere. `recordError` is surfaced on the page as a
small amber note, never silently swallowed.

**This is the second time in this feature that "the one route missing the established
try/catch pattern" was the actual bug** (see §21's custom-goals GET for the first). Worth
treating as a checklist item: **every new Firestore-touching handler in
`src/app/api/investments/**` must wrap its Firestore calls, no exceptions** — the
pattern is proven necessary, not optional hardening.

### Also found: alternating `npm run build` and the dev server corrupts `.next`

A previously-fixed apostrophe-escaping bug (broken string literal from a Bash heredoc)
**reappeared** in the browser after a clean `npm run build` had already succeeded and the
file on disk was confirmed correct. Root cause: this session repeatedly ran `npm run
build` (production build, writes to `.next/`) while a `next dev` server was running or
had recently used the same `.next/` directory — the two write incompatible artifacts to
the same cache location, and a dev-server restart can end up serving stale/corrupted
Turbopack output even though the source file itself is correct.

**Fix**: `rm -rf .next` before starting the dev server, whenever a `npm run build` has
run since the last dev-server start in the same session. **Standing rule for future
sessions doing this same interleaved build+dev workflow**: don't trust a dev-server
restart alone to pick up post-build changes cleanly — clear `.next` first.

### Verified live

- GET reliably returns the correct live-computed requirement (₹3,09,244) even when the
  record lookup itself fails — confirmed the graceful-degradation fix works, with the
  `recordError` message correctly visible on the page.
- POST (recording an actual amount) hit the **same sandbox network flakiness** as
  custom-goals' POST did in §21 — three consecutive attempts, all cleanly caught (no
  unhandled server errors, no crash), all returning an honest 502. **Not chased further**,
  same reasoning as §21: this is sandbox-specific network flakiness, not an application
  bug, and the responsible fix (graceful degradation, clean error surfacing) is already
  in place. **The full record → shortfall → resolve flow remains unverified end-to-end**
  in this session. Retest once deployed, or once the sandbox's network settles.

Build and lint clean throughout (186/5 baseline, zero new issues).

---

## 25. Shortfall model REDESIGNED — automatic time-shift, not a manual choice (2026-08-28)

**§24's implementation was wrong and has been replaced.** The user corrected it: what was
built was a manual, discrete "pick one of two options" flow (roll the shortfall into next
month's target, OR extend the years). What was actually wanted is **automatic and
continuous** — the required ₹ never changes, and *time* silently absorbs every deviation.

### The correct model (user's own worked example)

> "If required was 100/month for a target of 12000 at the end of 10 years, and I invest
> 60, it should show a shortfall of 40/month and time shifts from 10 years to 10 years +
> some days. Next month if I give 140 instead of 100, it brings the duration back to 10
> years. If I invest 60 again it adds to the shortfall further and adds more time."

| Rule | Implementation |
|---|---|
| Required ₹ is a fixed **anchor** | Computed from baseline config every time; **never** inflated by a past shortfall. The old `carriedShortfall` concept is deleted. |
| Deviations accumulate | `cumulativeDeviation` = Σ(actual − required) over closed months |
| Shortfall → later, surplus → **earlier** | `deviationToTimeShiftYears()` is **symmetric**, deliberately not floored at zero — enough overinvestment genuinely finishes early |
| Only closed months count | `foldClosedMonths()` skips the current calendar month entirely |

```
deviationToTimeShiftYears(cumulativeDeviation, requiredMonthly)
  = -cumulativeDeviation / (requiredMonthly * 12)
effectiveFireYears = baselineYears + thatShift
```

### The "at least a month old" caveat, precisely

`isClosed()` returns true only when the calendar has moved **strictly past** a record's
month. A record for the current month is therefore never folded into the timeline no
matter how many times it's updated intra-month — the user can revise this month's number
freely and the FIRE horizon won't move until the month actually ends. The UI states this
explicitly ("Not applied to the timeline yet — a month only counts once it has finished").

**Folding is lazy and idempotent**: it runs opportunistically on every GET/POST (no cron
dependency), and each folded record is flagged `foldedIntoTimeline: true` so it can never
be double-counted. **Re-editing a past month resets that flag to false**, so the fold step
re-evaluates it with the corrected amount rather than leaving a stale deviation baked in.

### Verified against the user's exact numbers

18/18 assertions pass, reproducing the worked example step by step:
- invest 60 vs required 100 → horizon **+0.40 months** (40/100 of a month, exactly)
- then invest 140 → horizon returns to **exactly 10.0000 years** (perfect symmetry)
- then invest 60 again → compounds to **+0.80 months**
- one full year of surplus = exactly 1 year earlier; one full year of shortfall = exactly
  1 year later; `requiredMonthly === 0` is divide-by-zero safe

### Removed

`estimateCombinedDelayYears()`, `applyFireYearsOverride()`, the `fireYearsOverride` and
`carriedShortfall` settings fields, the two resolution buttons, and the `resolution`
field on `MonthlyContributionRecord` (replaced by `deviation` + `foldedIntoTimeline`).
`estimateFireDelayYears()` **is still used** — for custom-goal achievability, a different
question, and was left alone.

**Design note worth preserving**: only the FIRE horizon shifts; house and marriage stay
fixed. FIRE is ~71% of the combined monthly figure, so it's the highest-leverage single
lever — this is a documented scope choice, not a claim that every goal should move.

Build and lint clean (186/5 baseline). New UI verified rendering live: "Required per
month ₹3,09,244" as a fixed anchor, "FIRE horizon 15.00 yrs — on the 15-year target".

---

## 26. CORRECTION to §25's caveat + months/days formatting (2026-08-28)

### The caveat was misread — twice-corrected, now settled

The user's original words: *"don't change the time if its not atleast month old."*

**§25 read this as "wait until the calendar month closes."** Wrong. The user clarified:

> "if the amount difference is not substantial enough to increase over a month for the
> fire to reach, then don't change"

It is a **MAGNITUDE threshold, not an age gate**. The horizon moves in **whole months
only** — sub-month drift accumulates internally but is never applied, so a small gap
never jitters the retirement date.

```
rawShiftMonths(cumulativeDeviation, requiredMonthly)   // continuous, for display
quantizeShiftToWholeMonths(shiftYears)                 // Math.trunc toward zero
computeEffectiveFireYears() = baseline + quantized shift
```

`Math.trunc` (toward zero), not `floor`, so it is **symmetric** — 0.9 months of delay
applies as 0, and 0.9 months of *gain* applies as 0 too. Never overstates either way.

**Everything from the month-close misreading was deleted**: `foldClosedMonths()`,
`isClosed()`, the `foldedIntoTimeline` record field, and the stored `cumulativeDeviation`
settings doc. **Do not reintroduce any of it.**

### The route got simpler as a result

`cumulativeDeviation` is now **derived** by summing every record on read, not maintained
as a stored running total. This removed a whole class of bug — no fold flags, no
double-counting, and editing a past month just changes the sum. One row per month, so
summing is cheap. The `investment_goals_settings/config` doc is no longer used at all.

### Carry-forward — verified, and it was already correct

The user asked whether the remainder carries. It does, structurally: the applied
whole-month shift is **derived from** the running total, never **subtracted from** it —
so there is nothing to lose the remainder from. Proven with assertions, not asserted:

| Months @ ₹90,000 (req ₹3,09,244) | Drift | Applied |
|---|---|---|
| 1 | 0.71 mo | +0 |
| 2 | 1.42 mo (exactly 2×) | +1 month |
| 3 | 2.13 mo | +2 months |

**Also verified: catching up reverses accumulated drift, not just future months.** After
6 short months (2.40 drift, +2 applied), one payment covering the full accumulated gap
returns the horizon to *exactly* baseline with zero residue. Underinvesting is not a
one-way ratchet.

### Display: months and days, never decimals

User request — "+0.71 months" is not something anyone can feel; "+22 days" is.

- `formatDrift()` → `"+ 22 days"`, `"+ 1 month 13 days"`, `"none"` at zero
- `formatHorizon()` → `"15 years"`, `"15 yrs 1 mo"`; 12 months rolls to `"16 years"`
- `DAYS_PER_MONTH = 365.25 / 12` (30.4375) so leap years don't skew a 15-year horizon
- Rounding rolls up correctly — 0.99 months renders `"+ 1 month"`, **never**
  `"+ 0 months 30 days"`. Tested explicitly.

### Two UI failures found by actually looking at the page

1. **The required figure rendered as "—"** whenever the monthly-status call failed —
   even though it is *pure computation* the page already had from the goals endpoint
   (`totalRequiredMonthly`). Now falls back to that source. **A pure-computation value
   must never be gated behind a network call.**
2. **The page looked inert** when the amount changed: the horizon showed "15.00 yrs /
   on target" with nothing else moving, because the applied shift was under a month.
   Fixed by surfacing **Accumulated drift** as a first-class figure with an explicit
   explanation ("Under a full month, so the date has not moved yet — this carries into
   next month rather than resetting"). The threshold is the whole point of the caveat,
   so it has to be *visible*, not implicit.

Also removed the second duplicate amount input (§23's lesson, hit again): the Goals page
now shows the amount from `/investments` read-only and records *that*, with a live signed
`Gap`. Two editable fields for one concept can silently disagree.

### Test coverage

30 assertions across the model and formatters, all passing via isolated `tsc`+`node`:
whole-month threshold (both directions), carry-forward, full-catch-up reversal,
divide-by-zero safety, and every formatter rounding edge. Build and lint clean
(186/5 baseline).

---

## 27. Market outlook + tilt engine — the original Phase 1, finally built (2026-08-28)

### Status correction

"Phase 1" had drifted. The work up to §26 (INDmoney OAuth, 25% US split, goals/FIRE,
shortfall tracking) was all user-directed and **none of it was in the original Phase 1**,
which was: port the Python market-data/tilt libraries to TypeScript. That is what this
section builds — the valuation signal that makes this an *Investment Horizon Advisor*
rather than a goals tracker.

### `src/lib/investments/marketData.ts` — feeds with three defences

| Defence | Why it exists |
|---|---|
| **Failover chains** | One scraped page dying must not take the outlook offline |
| **Sanity bounds** | An early multpl parser returned the YEAR (2002) as a "P/E" — plausible-looking and silently corrupting. Bounds catch that class of bug |
| **Freshness assertions** | Yale's Shiller file loads fine, parses fine, and **ends Sept 2023**. It was nearly adopted as the US backbone. A confidently-wrong stale number is the worst outcome |

Fetched in **parallel** (`Promise.all`) — ~8.3s for all six. Sequential was >2min when one
source was retrying. A metric that fails returns `MetricFailure` listing every source
tried and why; the snapshot as a whole **never rejects**.

### 🔴 FRED is unreachable from some networks — do not make it a sole source

Verified 2026-08-28: `fred.stlouisfed.org` returns **connection refused after ~19s**
(`status=000`), not merely slow, from this environment. Fallbacks were added and verified
live:

| Metric | Working source | Status |
|---|---|---|
| US 10Y | **US Treasury daily curve CSV** (1s) | ✅ now primary; FRED demoted to fallback |
| INR REER | **BIS SDMX** `stats.bis.org/api/v2/.../WS_EER` (1.5s) | ✅ now primary |
| India 10Y | FRED `INDIRLTLT01STM` only | ❌ unavailable here — no free alternative found |

India 10Y is a **secondary** signal (feeds the India ERP only), so the engine degrades:
`indiaErp` becomes `null` and is listed in `unavailable[]` rather than fabricated. **The
headline gap does not depend on it.**

### `src/lib/investments/tiltEngine.ts` — pure, 17 assertions passing

The headline signal is the **relative** gap, never raw levels:

```
gap       = S&P P/E now      / Nifty P/E now
reference = S&P P/E 10yr avg / Nifty P/E 10yr avg   (25.27 / 23.37)
deviation = gap / reference - 1
```

**Why relative:** India trading cheaper than the US is *structurally normal* — sector mix
(S&P ~35% tech vs Nifty ~35% financials) and higher Indian rates justify a permanent
discount. Raw levels would flash "India is cheap!" forever. **Guard test:** feeding both
markets their own long-run averages returns band `neutral` and deviation ~0 — the
structural discount alone can never fire a false signal.

Live read (27-Aug-2026): S&P 29.79 / Nifty 20.37 → gap 1.462 vs reference 1.081 →
**deviation +35.2%, band `strong_india`**. Both legs contribute: S&P is +17.9% above its
own average while Nifty is −12.8% below its own.

**Two published constants replace ~300 NSE fetches**: `NIFTY50_PE_10Y_AVG = 23.37`,
`SP500_PE_10Y_AVG = 25.27`. A 25-year percentile was always weak evidence; comparing two
long-run means captures the same signal for ~1% of the effort. Refresh annually.

**CAPE is a footnote, not the headline** — it is 10yr cyclically-adjusted while NSE
publishes simple trailing P/E. Different metrics, never truly comparable. Retained as
long-horizon context because it carries the actual predictive research.

**Currency is derived from live REER, never a fixed constant.** At REER 90.37 →
**1.02 / 1.52 / 2.02%** per year. Using the trailing ~3.5% historical average would
overstate the US tailwind by ~2%/yr; at a flat 3.5% the India tilt would *invert* beyond
~7 years. Test asserts that at REER = 100 (fair value) depreciation equals the inflation
gap exactly.

**Segments scored against LARGE CAP, not "India".** Live: Midcap 150 at 1.47× and
Smallcap 250 at 1.67× Nifty 50's P/E — both flagged `richer`. A portfolio heavy in them
is making a far richer bet than the headline Nifty number suggests.

**Confidence is graded by horizon and 1yr returns NO directional call** (CAPE R² is
0.43-0.78 at 10yr, ~0.25 at 5yr, ~0.02 at 2-3yr). **Do not raise the 5yr rating to match
a 5-year goal** — the gap between the question and the validated horizon is real, and
disclosing it is the point.

### `/api/investments/outlook` + UI panel

Route gated as every other investments route; `revalidate = 900` so scraped sources
aren't hammered. Returns the outlook, per-metric **provenance** (which source, live vs
fallback, as-of date), and every failure with its attempts. The page panel sits **above**
the allocation deliberately — the split is a consequence of where markets are, so the
reasoning shows before the numbers it drives.

### ⚠️ Sandbox limitation, same signature as §21/§24

All six feeds work from **standalone Node** (verified with live data above), but every
one returns `fetch failed` from **inside the Next.js dev-server process** — the same
restricted-egress pattern already documented for Firestore gRPC and REST. These are plain
HTTPS `fetch` calls that will work on Vercel. **The route degrades correctly** (HTTP 200,
explicit `unavailable[]`, no crash), which is itself verified. **Not verified: the panel
rendering real numbers in a browser.** Retest on deploy.

Build and lint clean throughout (186/5 baseline). 47 assertions now passing across
goals, formatters, market data and the tilt engine.

---

## 28. `provenance.ts` — the last Phase 1 piece (2026-08-29)

### Phase 1 audit

Asked directly whether Phase 1 was complete, an audit showed **4 of 5** done:

| Phase 1 deliverable | Status |
|---|---|
| `datafeed.py` → `marketData.ts` | ✅ §27 |
| `currency.py` → `expectedDepreciation()` | ✅ §27 |
| **`provenance.py` → `provenance.ts`** | ❌ **was missing — built here** |
| `/api/investments/outlook` | ✅ §27 |
| `/investments` gated in `proxy.ts` | ✅ §17 |

The omission mattered: provenance is what enforces the user's standing rule — *"as its
financial statement never guess any current valuation. Being a fund manager app just
portray what you have and forecast the future."* That is a rule about **epistemics**, not
formatting, and nothing in the codebase was enforcing it.

### The three kinds, enforced by construction

```
ACTUAL   — observed (statement line, live NAV, recorded payment)
DERIVED  — computed from ACTUALs. MUST name its inputs.
FORECAST — a projection. MUST name its assumptions.
```

`value()` **throws** on a DERIVED with no inputs or a FORECAST with no assumptions. This
is deliberate: a derived number whose inputs nobody recorded is indistinguishable from a
guess later, and by then it is already on screen.

### `sumActuals()` — two guards, both learned from real incidents

1. **Duplicate labels throw.** The portfolio once listed "Non-ELSS MF ₹15,24,559" and
   "Hybrid ₹2,08,571" separately when the hybrid was *already inside* the MF total —
   ₹36,41,684 shown against a true ₹34,33,113, **overstated 6.1%**. Tested against that
   exact case.
2. **Non-ACTUAL values are refused.** A total that quietly absorbs a forecast into
   observed holdings is precisely the "guessed valuation" the user ruled out.

**`asOf` on a composite reports the OLDEST input date, not the newest** — a total is only
as current as its stalest part, and reporting the newest would overstate freshness.

### Refresh cadence, encoded

`SOURCES` records each feed's mode and cadence, matching the user's split ("every month
for manual ones and daily for automated ones"): NSE/multpl/Treasury/AMFI/INDmoney daily,
BIS 30d (published monthly), CAS and Groww exports 30d (manual upload). `isStale()`
compares a value's `asOf` against its source's cadence, and deliberately **never flags an
undated value** — crying wolf on unknowns trains people to ignore the warning.

### Wired into the UI

The outlook route now publishes a `kinds` map and `refreshPolicy`. On the page, the
relative gap carries a **computed** badge and expected INR depreciation carries a
**projected** badge — so a forecast can never be read as a measured figure. The
depreciation caption states explicitly it is "derived from live REER, not a historical
average", since using the trailing ~3.5% would overstate the US tailwind by ~2%/yr (§27).

### Verification

17 assertions passing (construction guards, the real double-count case, forecast
contamination, oldest-date freshness, staleness by cadence). Build and lint clean
(186/5 baseline). **Phase 1 is now complete.** Total across the feature: 64 assertions.

---

## 29. US sleeve distributed across the three buckets (2026-08-29)

The three-bucket structure (Part 1 / 2 / 3) had been discussed at length in planning but
was **never implemented anywhere in code** — a grep for `bucket|part1` across the whole
investments feature returned nothing. Now built into `usAllocation.ts`.

| Bucket | Horizon | US ETFs | US stocks |
|---|---|---|---|
| Part 1 | 15 years | 70% | **100%** |
| Part 2 | 5–10 years | 30% | 0 |
| **Part 3** | **2–3 years** | **0** | **0** |

At ₹90,000/month (US sleeve ₹22,500): **Part 1 ₹18,450 · Part 2 ₹4,050 · Part 3 ₹0**.

### 🔴 Part 3 holds ZERO US equity — deliberate, three independent reasons

Any one of these would be sufficient on its own:

1. **Tax.** US LTCG requires a **24-month** hold. Part 3's horizon is 2–3 years, so a
   meaningful share would be sold *inside* that window at **slab rate (up to 30%+)** —
   the harshest treatment anywhere in this portfolio, and far worse than India's flat 20%
   STCG. Note the sleeve only began Aug 2026, so it is build-only until ~Aug 2028 anyway.
2. **Cost.** Exiting a US position costs **~1–2%** once the FX round trip is counted,
   against **~0.1–0.15%** for an India position — an order of magnitude more. Short
   holding periods amplify that drag rather than amortising it.
3. **Volatility.** `goals.ts` already glides short-horizon money *into* safe assets
   (§20's liability-matched glide path). Putting US equity in the shortest bucket would
   directly contradict a rule already encoded elsewhere in this same feature.

**Part 3 is better served by Indian or fixed-income assets**, and the UI says so in plain
language rather than leaving a silent zero the user would have to interpret.

Individual stocks sit **entirely in Part 1**: they were specified as a long-horizon
satellite, and single-name risk is least defensible over short horizons.

`US_BUCKET_SPLIT` is an editable constant, not a law — but the doc comment says to
re-read the three reasons before putting anything in `part3`.

### Exactness

`splitAcrossBuckets()` rounds each bucket then pushes the residue onto the largest, so
**every row's buckets sum exactly to that row's rupees** and the bucket totals sum exactly
to the US sleeve. Verified for awkward amounts (1, 7, 33, 101, 9999, 12345) — no rupee is
ever created or lost by the split.

### UI

A three-column bucket strip above the holdings tables, plus **Part 1 / Part 2 columns on
every holding row** — so the split is visible per position, not just in aggregate. The
Part 3 zero carries its explanation inline.

8 assertions passing. Build and lint clean (186/5 baseline). **72 assertions** now across
the feature.

---

## 30. The valuation signal now actually modulates the US share (2026-08-29)

Asked whether a mechanism existed to vary the India/US split monthly, an audit found
**it did not**. `US_TARGET = 25%` was a hardcoded constant; `tiltEngine.ts` computed a
band that **nothing consumed**. The doc comment even claimed "the valuation tilt engine
may modulate them" — aspirational, never wired. Now built end to end.

### How it modulates

```
modulateUsTarget(band, neutralTarget = 0.25, currentUsWeight?)
```

| Band | US share (from 25% neutral) |
|---|---|
| `strong_india` | **18–22%** (base 20%) |
| `mild_india` | 20.5–24.5% (base 22.5%) |
| `neutral` | 23–27% (base 25%) |
| `us` | 29.3–33.3% (base 31.3%) |

**Hard bounds `US_TARGET_FLOOR = 0.15` / `US_TARGET_CEILING = 0.35`.** The research is
explicit that fine-grained tactical tuning clusters into overfitting — a signal validated
at 10-year horizons should nudge a destination allocation, never whipsaw it. The floor
encodes a *separate* argument: below ~15% the US sleeve stops being meaningful
diversification whatever valuation says.

**Always a range, never a point** — a point estimate implies precision this signal does
not have.

**The ETF/stock ratio stays fixed at 60/40** through any modulation
(`splitUsTarget()`). The signal changes HOW MUCH goes to the US, never the internal shape
of the US book — those are separate decisions and conflating them would let a
country-level signal silently restructure the sleeve.

### The tension note — signals that disagree are SHOWN, not resolved

On today's data the two defensible readings point opposite ways:

- **Valuation** (deviation +35.2%, `strong_india`): lean away from the US.
- **Diversification**: the US sleeve is **0.7% of the portfolio** — concentration risk,
  not a position.

`modulateUsTarget()` raises a `tension` string when the band leans India AND
`currentUsWeight < 5%` (and the mirror case when it favours the US above 40%). The
framing offered: *building toward the target is a diversification decision; the pace of
building is what valuation should influence.* **`currentUsWeight` deliberately does not
change any number** — it only decides whether the note appears. Letting the valuation
signal quietly absorb a diversification argument would hide exactly the conflict the user
needs to see.

The route leaves `currentUsWeight` undefined on purpose: it knows the US sleeve's value
but not the whole portfolio, so it cannot honestly compute a share. The page has that
context and raises the note.

### Degradation

If market data can't be reached, `targets` falls back to the neutral `US_TARGET` and
`tilt` is `null` — **a stale tilt is worse than no tilt.** The UI's sleeve labels now read
from the live `targets`, so a modulated month shows "US sleeve · 20.0%" rather than a
hardcoded 25%, with the neutral value shown alongside for comparison.

11 assertions passing (direction per band, floor/ceiling clamping, range-not-point,
tension raised and NOT raised, ratio preservation, exact split). Build and lint clean
(186/5 baseline). **83 assertions** across the feature.

---

## 31. Remaining-work checklist, audited (2026-08-29)

Audited against the codebase, not from memory. **There were 5 phases originally, not 3.**

### Phase 1 — Foundation ✅ COMPLETE (§27, §28)
`marketData.ts` · `expectedDepreciation()` · `provenance.ts` · `/api/investments/outlook`
· proxy gating. Plus `tiltEngine.ts` and its modulation (§30), which was ahead of schedule.

### Phase 2 — Holdings store ❌ LARGELY NOT BUILT
- [ ] **Holdings ledger in Firestore** — the accumulating record that IS the consolidated
      statement (per-field provenance, `folio_no + ISIN` dedupe, absence ≠ disposal)
- [ ] `/api/investments/holdings` (GET/POST)
- [ ] **Manual lot entry UI** — the permanent fallback that works when no import does
- [ ] `navFeed.ts` — AMFI NAV by ISIN (**not built**; `marketData.ts` has no AMFI fetcher)
- [x] Live US holdings via INDmoney MCP — but this is a *live read*, **not a stored ledger**

Firestore today holds only `investment_custom_goals`, `investment_monthly_contributions`,
`investment_connections`. **No holdings anywhere.**

### Phase 3 — Page & allocation ⚠️ PARTIAL
- [x] `/investments` page, dark institutional design, breadcrumb, gating
- [x] US 25% split (15% ETF / 10% stocks) across existing holdings
- [x] Three-bucket distribution (§29)
- [x] Valuation signal panel + tilt modulation (§30)
- [ ] 🔴 **INDIAN SLEEVE ALLOCATION — the single biggest gap.** 75-80% of every rupee is
      shown only as a remainder ("India sleeve ₹X"). It is **not distributed across the
      user's actual non-ELSS funds**, which was an explicit requirement ("distribute the
      amount available for my existing non-ELSS mutual funds and no new funds"). The
      majority of the money is the least-built part of the feature.
- [ ] KPI tiles (portfolio value · invested · unrealised gain · XIRR · 12mo return · SIP total)
- [ ] Portfolio value trend chart — **recharts is installed but used nowhere**
- [ ] Horizon selector (1/3/5/10yr) — the original spec's core interaction
- [ ] Instrument shortlist (expense ratio / tracking error) for whichever leg is favoured

### Phase 4 — Statement ingest ❌ NOT STARTED
- [ ] CAS parser (encrypted PDF, password prompted per-upload, never stored)
- [ ] Groww `.xlsx` parser (PII header block discarded, holdings rows only)
- [ ] `reconcile.ts` — N-way merge, units-not-values, coverage report
- [ ] `sipProjection.ts` — projected units between CAS uploads
- [ ] Upload UI + coverage report as a first-class output

### Phase 5 — Exit evaluator ❌ NOT STARTED (deliberately deferred)
- [ ] Lock-in gate first (ELSS 3yr per installment; SGB economically locked to 2028)
- [ ] Post-tax hurdle, FIFO lots, clock-proximity guard, ₹1.25L exemption tracking
- [ ] Asymmetric India/US hurdles (US exit costs ~10× India's)

Still reasonable to defer: the user has never sold, and it needs Phase 4's lot data.

### Phase 6 — Production verification ❌ NOT STARTED, and now the critical path
**Nothing in this feature has been verified on Vercel.** This sandbox's dev-server process
cannot reach Firestore (§21) or the market feeds from the route layer, so every write path
and several read paths are **unproven in production**. Specifically unverified end to end:
INDmoney OAuth consent, recording a month, adding a custom goal, and the tilt panel
rendering with real holdings.

### Is Phase 3 the last phase?

**No.** Phases 4 and 5 were always planned, and Phase 6 (production verification) is now
arguably more urgent than either — a feature that has never run against a working
Firestore is not finished regardless of how much of it is written.

---

## 32. Phase 2 — holdings ledger, NAV feed, manual entry (2026-08-29)

### `src/lib/investments/holdings.ts` — the ledger (20 assertions passing)

The canonical record is **not any uploaded file** — it is this ledger, accumulated across
imports. Five rules, each from a real failure, all tested against the actual statement
cases:

1. **🚫 ABSENCE ≠ DISPOSAL.** `mergeLedger()` has **no code path that removes a holding**.
   A row missing from an import was not sold; that source simply doesn't cover it. Tested:
   importing a Groww file covering 1 of 2 holdings leaves both intact.
2. **MERGE UNITS, NEVER VALUES.** `currentValue()` = `units × today's NAV`. A file-stated
   value is never persisted. A holding with no NAV returns `null`, never a stale figure.
3. **DEDUPE ON `folio|ISIN`, NEVER scheme name.** Tested both real failure modes: HDFC Mid
   Cap under folios `42619774` and `10202934` stays **two rows**, and CAS sub-codes
   (`10202934/33`) are stripped so they match Groww's bare form.
4. **PER-FIELD PRECEDENCE.** CAS wins units (registrar record); Groww wins cost basis for
   demat rows where CAS reports 0.00. Tested on the real SBI Small Cap case: newer CAS
   units (1708.103) kept over stale Groww (1696.942), while cost basis comes from Groww.
5. **CONFLICTS RECORDED, NEVER SILENTLY RESOLVED.** Only a *same-date* disagreement is a
   conflict — different dates are just staleness, which is expected. Tested on SBI
   Children's (219.237 vs 259.169): conflict stored with both sources, flag raised, CAS
   wins the tie on rank.

**ISIN pattern is `IN[0-9A-Z]{10}`, NOT `INE|INF`** — SGBs use `IN0`, and the narrow regex
once silently dropped ₹2.8L of gold and produced a wrong "increase gold" recommendation.

**Completeness detector**: CAS is lot-level, the Groww export holding-level, so
`sum(lots) < units` identifies exactly which folio lacks history. Reports it in words —
*"Lots sum to 610.000 units against a holding of 652.777 — 42.777 units of history
missing"* — rather than as a silent flag.

**Idempotent**: re-importing the same file does not double units.

### `src/lib/investments/navFeed.ts` — 🔴 AMFI CHANGED THEIR FORMAT

The parser was written for AMFI's documented 6 columns. The live file now has **8** —
`Plan` and `Option` were inserted before NAV and Date. A positional 6-column parser
silently read **Plan** as the NAV and produced **zero usable rows**.

**This was caught only by the `< 100 schemes parsed` guard in `fetchNavSnapshot()`.**
Without it the app would have shown an empty portfolio with no error. That guard earned
its place on the first live run.

**Fix: NAV and Date are read from the END of the row** (`parts[length-2]`,
`parts[length-1]`), which is stable across both layouts and any future middle column.
Tested against both formats simultaneously. **Do not "simplify" this back to fixed
indices.**

Live: **17,737 schemes in 2.6s** from `portal.amfiindia.com`. `www.amfiindia.com` fails
from this egress path — the source ordering is not arbitrary. Both growth and
dividend-reinvestment ISINs are indexed, since a CAS row may cite either.

### `/api/investments/holdings` + `/investments/holdings` page

GET (ledger + live values + coverage), POST (**merge**, never replace), DELETE (one key,
explicit). Firestore `investment_holdings`. Batch validation before touching the ledger —
a partial merge of half-valid rows is worse than rejecting the batch. NAV failure degrades
to "no value shown" rather than a guess.

Page reached from the Investment Horizon header (📒 Holdings), same gating and dark
language. Shows portfolio value marked **computed**, NAV provenance, the coverage report
as a first-class panel, per-holding flags, and manual entry.

### Phase 2 status

- [x] Holdings ledger + Firestore store
- [x] `/api/investments/holdings`
- [x] `navFeed.ts` (AMFI, ISIN-keyed)
- [x] Manual entry — **holding-level**
- [ ] Manual **lot-level** entry (date + units + NAV per purchase). Holding-level entry
      gets units and cost basis, but **not acquisition dates**, so tax and ELSS lock-in
      still can't be computed from manual entry alone. Either add per-lot entry or let
      Phase 4's CAS import supply it.

### Unverified

Dev-server restart logged the session out, so **the holdings page has not been seen
rendered** and no write has been exercised. The pure logic is proven (29 assertions incl.
the live AMFI fetch), but the Firestore path shares the sandbox limitation from §21/§24.

**121 assertions** now across the feature.

---

## 33. Phase 3 — the India sleeve, finally allocated (2026-08-29)

The biggest gap in the feature is closed. **75-80% of every contribution** was previously
shown only as a bare remainder ("India sleeve ₹52,500") and never distributed across the
user's actual funds — the majority of the money was the least-built part.

`src/lib/investments/indiaAllocation.ts`, pure, 15 assertions passing.

### The user's constraints, honoured literally

| Constraint (verbatim) | Implementation |
|---|---|
| "existing non-ELSS mutual funds and no new funds" | Allocates only to funds in the ledger |
| "don't change name — give as is from Groww and CAMS" | Classification is **internal only**; the displayed name is the recorded string, untouched. Asserted in test. |
| "you can always add one fund suggestion every month" | A segment with no vehicle is reported as a **gap**, never auto-added |

**ELSS is excluded from NEW money but still reported as held** — the SIP is stopped, which
does *not* mean the units were sold; that corpus keeps compounding. The exclusion is about
where the next rupee goes, and the UI says exactly that.

### 🔴 Two real classifier bugs, caught only by testing against the REAL fund names

1. **`HDFC Mid-Cap Opportunities` → `unknown`.** The regex required `mid cap` or `midcap`
   and missed the **hyphen**. The portfolio's largest mid-cap holding was silently
   excluded from all contributions.
2. **`ICICI Prudential Equity & Debt` → `debt`.** The debt check ran *before* hybrid and
   matched the word "Debt" inside a hybrid fund's name, cutting it out of equity
   allocation entirely.

**Fixes:** normalise `-`, `&`, `/` to spaces before matching, and **check hybrid BEFORE
debt**. Both were invisible against invented names and only appeared against the real
list — the test now pins all 14 actual scheme names. **Order in `classifyScheme()` is
load-bearing; do not reorder.**

`Large & Mid Cap` is classified as **mid**, deliberately: the richer half drives its
behaviour, and counting it as large cap would mask the large-cap gap below.

### The large-cap gap surfaces automatically

Neutral weights are large 40% · flexi 25% · mid 15% · small 10% · hybrid 10%, each scaled
by a live NSE valuation multiplier (0.7 richer / 1.3 cheaper, bounded for the same
anti-overfitting reason as the US tilt), then renormalised over segments that actually
have a fund.

Because **no large-cap or index fund is held**, its 40% is orphaned and redistributed —
and reported as: *"the largest target weight has no vehicle. This is the single fund worth
considering adding — it is also currently the cheapest Indian segment."* That is the
long-standing finding ("the strategy's core conclusion has no vehicle") now produced by
the app itself rather than living in a planning document.

At ₹67,500 (75% of ₹90,000) against the real portfolio: HDFC Flexi Cap ₹32,143 · ICICI Pru
MidCap ₹13,500 · ICICI Pru Equity & Debt ₹12,857 · SBI Small Cap ₹9,000. Rows sum
**exactly** to the sleeve; residue lands on the largest row.

**Valuation tilt verified to bite**: mid cap gets ₹13,500 when flagged richer vs ₹19,500
when cheaper, and both still total exactly ₹67,500.

### Wiring

`/api/investments/us-allocation` now reads the holdings ledger + live AMFI NAVs and
returns `indiaPlan` alongside the US plan, failing soft (`indiaError`) so a ledger or NAV
problem never takes down the smaller US half. The page gives India **equal billing** with
the US split — table of fund, amount, share and reason, plus the gap callout and a
"held, but not topped up" list.

### Phase 3 remaining

- [ ] KPI tiles (invested · unrealised gain · XIRR · 12mo return)
- [ ] Portfolio trend chart — **recharts still installed and unused**
- [ ] Horizon selector (1/3/5/10yr)
- [ ] Instrument shortlist (expense ratio / tracking error) for the suggested gap fund

**136 assertions** across the feature. Build and lint clean (186/5 baseline).

---

## 34. Real statement loaded; name→ISIN resolution built and measured (2026-08-29)

### The ledger now holds the real portfolio

Read from the actual Groww export (`Mutual_Funds_1785571424_23-08-2026.xlsx`), 18
holdings, seeded via `scripts/seed-holdings.cjs`.

**🔐 PII**: that export's header block carries **name, mobile number and PAN**. Only the
holdings rows are read; none of the identity block is stored, logged, or written to
Firestore. Keep it that way for any future importer.

**Every ISIN was proven, not assumed.** After name-matching to AMFI, each was checked by
`units × live NAV` against Groww's own stated value — all 18 agree within **1.5%** (NAV
drift since the 23-Aug export). That check caught two genuinely wrong matches:

| Groww name | Naive match | Actually |
|---|---|---|
| ICICI Prudential **Equity & Debt** | ICICI **PSU Equity** Fund | **Aggressive Hybrid Fund** (`INF109K01Y07`) — the AMC **renamed** it |
| ICICI Prudential **Midcap** | Nifty Midcap 150 **Index** Fund | the **active** fund (`INF109K011N7`) |

A wrong ISIN is worse than none: it silently attaches another fund's NAV to your holding.

**Also cleaned up**: 5 placeholder rows from an earlier seed were still in Firestore,
inflating the portfolio to ₹40.8L. Removed; ledger is exactly 18.

### 🔴 Two real bugs in `navFeed.ts`, both found by testing against ground truth

1. **`NavRecord` stored only AMFI column 3** (base scheme name) and discarded **Plan** and
   **Option**, which live in separate columns. Every plan-aware match therefore failed —
   no stored name ever contained the word "Direct". Fixed by adding **`fullName`** (name +
   plan + option), built from `parts.slice(4, length-2)` so it works on both the 6- and
   8-column layouts. **Match on `fullName`, never `schemeName`.**
2. Consequence of (1): the resolver scored **0/15** before the fix and **13/15** after.

### `resolveIsinSafely()` — name matching alone is provably insufficient

Measured against the real portfolio, plan/option-aware name matching gets **13/15**, and
**both misses are 100%-confidence wrong**. So resolution is a two-step:

```
1. resolveIsinByName()   — plan (Direct/Regular) and option (Growth/IDCW) are HARD
                           filters; they are different ISINs with different NAVs
2. verifyByStatedValue() — units × NAV must land within 12% of the source's own value
```

Both bad matches deviated by **~95%** and are **refused**, returning `needsReview` with a
plain-language reason rather than a silent best guess. A fund renamed by its AMC can
*never* match by name, so the arithmetic is the only honest arbiter. 5/5 behavioural tests
pass, including a fictional fund correctly finding nothing.

**This is the shared resolver for every future importer** — INDmoney MF, CAS, or a pasted
statement. Do not reintroduce name-only matching anywhere.

### Fund names follow Groww, with the registrar name in brackets

`IndiaHolding.altName` carries AMFI's name and is rendered as `Groww Name (AMFI Name)` —
but only when `namesDifferMaterially()` says so. That helper strips case, punctuation and
boilerplate ("Fund", "Plan", "Option", "Growth", "Direct"), so cosmetic differences don't
clutter the table while a genuine rename shows up.

### 🔴 India sleeve was gated behind INDmoney — fixed

`/api/investments/us-allocation` returned early when the INDmoney MCP was unreachable,
so the **75%-of-the-money India split vanished whenever the 25% US half failed**. The
route now resolves valuation and the India plan **first and unconditionally**; the US
block can fail without taking the rest down. This would have been a live production bug
on any INDmoney outage.

### INDmoney mutual funds — not yet automated

The user reports INDmoney now holds their MF details. Worth automating (it would keep the
ledger current between CAS uploads), but **not attempted**: the MCP needs an authorised
session this environment does not have, and earlier testing showed MF returning empty for
this user. When attempted, route it through `resolveIsinSafely()` — INDmoney's MF payload
is not known to carry ISINs, and it will still lack acquisition dates, so **CAS remains
the only source for tax and lock-in**.

Build and lint clean (186/5 baseline). **154 assertions** across the feature.

---

## 35. INDmoney MF import wired (2026-08-29)

`/api/investments/holdings/import-indmoney` (POST) + an "Import from INDmoney" button on
the holdings page.

### Two refusals, both deliberate

1. **Never merges an unverified row.** INDmoney's MF payload is not known to carry ISINs,
   so most rows arrive as a scheme name — and §34 measured name matching at **13/15 with
   both misses at 100% confidence**. Every name-resolved row goes through
   `resolveIsinSafely()`; anything failing the `units × NAV` cross-check is returned as
   `needsReview` for a human and **not written**. A wrong ISIN attaches another fund's NAV
   to a real holding, which is worse than an unresolved row.
2. **Never deletes.** A fund absent from INDmoney's response was not sold — INDmoney may
   simply not cover it. Goes through `mergeLedger()`, which has no removal path (rule 1).

An ISIN supplied *by* INDmoney is trusted only if AMFI actually knows it; otherwise that
row also goes to review.

### Shape-tolerant on purpose

The MF payload has **never been observed** — it returned empty for this user in earlier
testing — so the route tries several tool/argument combinations in order
(`networth_holdings` with `MUTUAL_FUNDS` / `MUTUAL_FUND` / `MF`, then `mf_sips`, then
unfiltered) and takes the first that yields rows. `extractRows()` walks the tree looking
for name+units anywhere rather than assuming a layout. Every attempt and its result is
returned, so a failure says *what* was tried.

**⚠️ INDmoney has no acquisition dates and is not lot-level.** This keeps units and value
current between statement uploads; it does **not** enable tax or ELSS lock-in. CAS remains
the only source for those, and the route says so in its response.

### Not verified

**The OAuth connection was never completed** — that requires the user's own credentials on
indmoney.com, which is exactly the trust boundary the design keeps the app on the far side
of. So the import path is built and type-checked but has never run against a real payload.
Two things to expect on first real use: the MF tool/argument combination may need
adjusting from the `attempts` list the route returns, and the extracted field names may
need widening.

Build and lint clean (186/5 baseline).

---

## 36. One "Sync from INDmoney" button; INDmoney is no longer US-only (2026-08-29)

### 🔴 The connect button had disappeared entirely

The user reported not finding it, and they were right — it was rendering **nowhere**. §30's
route restructure renamed the error field to `usError` while `page.tsx` still checked
`data.error`. When Firestore is unreachable, `getValidAccessToken()` throws a generic
error (not `NotConnectedError`), so the route reported `connected: true` with a `usError`
the page never read: the "connected + error" branch was false because `data.error` was
undefined, and the "not connected" branch was false because `connected` was true.
**Both panels silently vanished.**

Two fixes, and the second matters more than the first:

1. **`connected` is now TRI-STATE.** `true` / `false` / **`null` = unknown**. If Firestore
   is down the app *cannot know* whether a token is stored — reporting `false` would tell
   the user to reconnect something already working. The UI says "status unknown".
2. **A control the user needs must not depend on getting a status read right.** The action
   is now unconditional rather than living inside mutually-exclusive branches.

### Connect + Import merged into one button, on the Holdings page

Two buttons on two pages asked the user to understand an OAuth distinction that is not
their problem. `syncIndmoney()` tries the import first; only a **409 (not connected)**
opens the sign-in popup, and the import then runs **automatically** when the popup reports
success. One press, whatever the starting state.

`/investments` keeps a status line only — "INDmoney not connected — live holdings are not
shown · set it up in Holdings →" — so the absence is still explained where it is noticed.

### Popup, not iframe — and this is not a workaround

The user asked for an iframe. It cannot work: INDmoney sets `X-Frame-Options` /
`frame-ancestors` on its login page, as every credible OAuth provider does, **precisely so
a wrapping page cannot observe what is typed**. That is the protection functioning, not an
obstacle. A popup keeps sign-in on indmoney.com's own origin.

`/investments/indmoney-done` is what the popup lands on: it `postMessage`s the result to
the opener and closes itself, so the user returns to the page they started from with its
state intact. Opened directly (no opener) it forwards to `/investments` instead. The
listener **checks `e.origin`** — a "connected" message from anywhere else is ignored.

### INDmoney now covers Indian mutual funds too

Per the user, INDmoney holds their Indian MF details as well as US stocks/ETFs. Copy and
comments across the app described it as a US-only source; that is now corrected in
`page.tsx`, `provenance.ts` (`SOURCES`), the `us-allocation` warning, `indmoneyMcp.ts` and
the holdings page header. **Older notes in this file describing INDmoney as US-only are
superseded.**

The architecture already supported this: the import merges into the same ledger with
`source: 'indmoney'`, and `mergeLedger()`'s per-field precedence handles it without change.

**Unchanged and still important**: INDmoney carries **no acquisition dates** and is not
lot-level. It keeps units and values current; **CAS remains the only source for tax and
ELSS lock-in**, and both the route response and the UI say so.

Build and lint clean (186/5 baseline).


## 37. Groww seed retired; INDmoney is the sole MF source — and two silent-corruption bugs found on the way (2026-08-29)

The user's call: *"I no longer need to track them from Groww as INDmoney has it all."* Replacing the
18 Groww-seeded rows was straightforward in principle and turned up three findings that were not.

### 37.1 INDmoney does NOT aggregate across folios — the import route's core premise was wrong

`import-indmoney/route.ts` refused any scheme held under more than one folio, on the stated grounds
that INDmoney *"AGGREGATES a scheme across folios into one row"* which *"cannot be split back"*.

Tested against the live payload: **false.** INDmoney returns **one row per folio** — it simply does
not label them. Three of this portfolio's schemes are held under two folios each, so the refusal
path was silently skipping **6 of 18 rows** — a third of the ledger, reported as a clean success.

### 37.2 Nothing in the payload identifies a folio — assignment is by unit count

Probed every candidate key. All fail:

| Candidate | Result |
|---|---|
| `folio_no` / any variant | **absent entirely** |
| `investment_code` | per **scheme**, not folio — `3097`, `3446`, `2694` each appear twice |
| `broker` | repeats — two `Groww` rows for the same fund |

The user asked directly how the same-name/same-broker pairs are separated. **By units, against the
existing ledger**, nearest-first, each folio claimable once:

| INDmoney | Ledger | → |
|---|---|---|
| HDFC Mid Cap 202.16 | folio 10202934 holds 202.162 | 10202934 |
| HDFC Mid Cap 779.29 | folio 42619774 holds 652.777 | 42619774 (SIP drift) |

Two rules make this safe, and both were bugs first:

1. **Identify the scheme by NAV, choose the folio by units — in that order.** ICICI MidCap moved
   `5.263 → 15.58` units (Groww's row was two months stale, exactly as the CAS showed). Any
   units-drift threshold rejects that; the NAV proof identified it at 0.08%.
2. **Claim folios per `ISIN|folio`, never per folio.** A folio is per **fund house**: HDFC
   `10202934` holds both the ELSS *and* the Mid Cap; SBI `47354218` holds both the Gold Fund *and*
   Healthcare. Claiming globally let the first scheme block the second, which then fell through to
   a `broker` fallback and collided. Fixing this alone took the result from 11 folios to 18.

Where two folios of one scheme hold *similar* units the assignment is a coin flip, so the route
flags it for review (`AMBIGUOUS_DRIFT_GAP_PCT = 5`) rather than guessing. It does not arise today —
the pairs are 202 vs 779 and 185 vs 13.

### 37.3 🔴 The 12% value tolerance was admitting wrong funds

`verifyByStatedValue()` defaulted to a **12%** tolerance on `units × NAV` vs the source's stated
value. That band is far too wide, and it let two confidently-wrong matches through:

| Holding | Wrongly matched to | Deviation | Verdict |
|---|---|---|---|
| ICICI Prudential Equity & Debt | ICICI Prudential **Money Market** Fund | 8.9% | passed at 12% |
| ICICI Prudential MidCap | ICICI Prudential **Liquid** Fund | 5.1% | passed at 12% |

Both would have been written to the ledger as verified, attaching a money-market NAV to an
aggressive-hybrid holding. **Both numbers derive from the same published NAV, so a genuine match
lands at 0.0–0.5%** — every correct row in this portfolio does. Slack does not buy tolerance here,
it buys wrong funds. `DEFAULT_VALUE_TOLERANCE_PCT` is now **1.5**.

Two further fixes in the same resolver:

- **`resolveIsinSafely()` now walks the ranked candidates** instead of testing only the top name and
  giving up. The AMC renamed "Equity & Debt" to "Aggressive Hybrid", so the correct scheme can
  *never* win on name similarity — it sat further down the list and was reachable all along.
  `resolveIsinByName()` is retained for showing a human a suggestion; anything that reaches the
  ledger must go through `resolveIsinSafely()`.
- The ledger's own ISINs are **better evidence than a fresh name search** (they were verified when
  seeded), so the migration anchors on them first and only falls back to AMFI by name.

### 37.4 Result

`scripts/migrate-to-indmoney.cjs` (dry-run by default, `--commit` to write). **18/18 rows, all 18
folios carried across, 0 skipped**, every NAV check ≤ 0.54%. Portfolio ₹29,90,879.

Folios were preserved rather than discarded even though the user asked to clear-and-import: the
Groww seed was the **only** place they existed, and CAS import merges on `folio + ISIN` while ELSS
lock-in is tracked per folio. The pre-delete state is backed up to
`backups/holdings-before-indmoney-<date>.json` (gitignored).

### 37.5 `npm run lint` was reporting 186 errors from generated files

Every one came from `playwright-report/` — Playwright's HTML reporter ships minified copies of its
own trace-viewer bundles, and `eslint .` was linting them (rules-of-hooks against React nobody here
wrote). Real findings in this project's source were drowned out. `eslint.config.mjs` now ignores
`.next/`, `out/`, `coverage/`, `backups/`, `playwright-report/`, `test-results/` and the pdf.js
worker. Now: **0 errors**, 5 pre-existing warnings in unrelated files.


## 38. CORRECTION to §37: identity by unit count was wrong — ledger rekeyed to the scheme (2026-08-29)

§37 landed a folio-assignment scheme that matched INDmoney's unit counts against the ledger's.
The user rejected the premise outright, and was right:

> *"your theory is not correct as the unit number is a variable that will change for every SIP. For
> uniquely determining the fund take something that is constant."*

Units are a **measurement, not an identifier.** §37's approach worked on the data of the day only
because the paired holdings happen to be far apart (202 vs 779 units) — luck, not a property.

### 38.1 Exhaustive probe: there is no constant identifier in INDmoney

| Probe | Result |
|---|---|
| All 14 payload fields | Every one is **shared across the folio pair** (`investment_code` is per *scheme*, `broker`, `unit_price`, `asset_type`, `assetclass_l2`, `xirr`=0, `market_cap`="") or a **measurement that moves** (`total_units`, `invested_amount`, `market_value`, `total_pnl`, `pnl_per`, `holding_percent`) |
| `mf_sips` | **Empty**, and no folio field in its schema |
| Row order, 3 consecutive fetches | **Randomised every time** — position is not a key |
| Any folio field, any tool | **Absent** |

One nuance: the ICICI ELSS pair *is* separable by a constant — `broker` reads "Sikha Bhattacharjee"
vs "Sukanta Bhattacharjee". Only the two `Groww` pairs (HDFC Mid Cap, SBI Healthcare) are genuinely
ambiguous.

### 38.2 The fix: key on the scheme, not the folio

INDmoney's per-folio split carries **no usable information** — two unlabelled rows tell you nothing
actionable. What is exact and needs no guessing is the scheme total: `202.16 + 779.29 = 981.45`.

And the things folios are *for* — ELSS per-installment lock-in, FIFO tax lots — need acquisition
dates, which INDmoney does not carry either. It was never able to serve folio-level use cases;
making it pretend to is where the error entered.

`holdings.ts` rule 3 rewritten: **the ledger key is the ISIN.** Folio detail moves into a
`folios[]` breakdown inside each scheme row, and rule 6 was added — `FOLIO_CAPABLE` excludes
INDmoney **in code**, so it cannot contribute a folio even by accident. `aggregateBySchemeAndSource()`
collapses any source's rows (CAS per-folio, INDmoney per-unnamed-folio) to a scheme total by
addition, which identifies nothing.

### 38.3 The checksum this buys

`folio_units_stale` fires when the folio slices stop summing to the scheme total
(`FOLIO_UNITS_TOLERANCE_PCT = 0.5`). Result after rekeying — **15 scheme rows from 18 INDmoney
rows, 7 flagged stale**:

| Scheme | Scheme total | Folio sum | Drift |
|---|---|---|---|
| ICICI Pru ELSS (2 folios) | 996.010 | 996.015 | **0.0%** |
| HDFC Mid Cap (2 folios) | 981.450 | 854.939 | 12.9% |
| ICICI Pru MidCap | 15.580 | 5.263 | 66.2% |

The ELSS row lands on 0.0% across both folios with **no identification performed at all** — the
clearest evidence the approach is right. And where §37 silently attributed HDFC Mid Cap's whole
126-unit gap to one folio, the ledger now says plainly that the Groww folio split has aged and a
fresh CAS is due.

Portfolio value unchanged at ₹29,90,845 — as it must be, since only the keying changed.

### 38.4 Files

- `scripts/migrate-scheme-level.cjs` — the rekey (dry-run default, `--commit` to write). Folio units
  are recovered from the **pre-INDmoney backup**, not from the current ledger, because the current
  ledger's split *was* the guess being removed.
- `scripts/migrate-to-indmoney.cjs` — **deleted.** It implemented the units-matching assignment; a
  runnable script that reintroduces a rejected data model is a hazard, not documentation.
- Backups: `backups/holdings-before-indmoney-<date>.json` (pre-migration, the folio source of truth)
  and `backups/holdings-before-scheme-rekey-<date>.json`.


## 39. "INDmoney returned no mutual-fund holdings" was a lie — and the status message is now four lights (2026-08-29)

The user, looking at a page that had just rendered their portfolio correctly:

> *"portfolio details are shown. Although INDmoney is connected then why this message 'INDmoney
> returned no mutual-fund holdings. It may not expose them for this account.'"*

Two separate defects, one behind the other.

### 39.1 🔴 The root cause: INDmoney double-encodes its tool output

`callTool()` returned `result.structuredContent` as-is. But INDmoney's `structuredContent` is not
the payload — it is:

```
{ "result": "{
  \"holdings\": [ { \"investment_code\": \"21099\", ... } ] }" }
```

— the real object **serialised into a string**. `extractRows()` then walked an object whose only
value was a string, matched nothing, and returned zero rows. The route's zero-row branch printed a
confident claim about INDmoney's *coverage*.

This is why every standalone script in this repo worked while the app did not: the scripts all
carried the extra `JSON.parse(p.result)` step and `callTool()` didn't.

Measured against the live payload:

| Path | Rows found |
|---|---|
| Old — return `structuredContent` as-is | **0** |
| New — `unwrapDoubleEncoded()` | **18** |

`unwrapDoubleEncoded()` is deliberately narrow: only a lone `result` property holding a JSON string
is parsed; anything else passes through untouched.

**The transferable lesson:** a parse failure was rendered as a claim about a third party's data
coverage. The app had no basis for that statement. A failure to read something must never be
reported as the thing not existing.

### 39.2 One sentence was describing four independent things

Even with the parse fixed, the design was wrong: a single prose line had to cover connection,
fetch, coverage and freshness simultaneously, so it could always be right about one and wrong about
another. Replaced with `indmoneySignal.ts` — pure, no I/O, four facets:

| Facet | Question |
|---|---|
| `connection` | Is there a usable authorisation? |
| `fetch` | Did the last attempt return rows? |
| `coverage` | Were the rows that came back all provable? |
| `freshness` | How old is what we're showing? (`FRESH_DAYS` 2, `STALE_DAYS` 14) |

Overall level is the **worst** facet, never an average. Two rules inside it matter:

- **`connected: null` is amber, not red.** Firestore being unreadable means *unknown*. Rendering a
  confident "disconnected" from missing data is the same error as §39.1.
- **Zero rows is amber and states no diagnosis.** The app cannot tell whether the provider lacks
  the data, the scope is narrow, or a parse failed — so it says what happened and stops.

Outcomes persist to `investment_sync/indmoney` via `indmoneySyncStore.ts` (counts plus an error
string — never holdings, never a token) so the light survives a reload and a cold start. The store
returning null on a read failure renders as amber, never as a failed sync.

Verified across 8 scenarios (healthy / partial coverage / zero rows / 5 days / 30 days /
disconnected / unknown / failed): every one resolves to the intended level.

### 39.3 UI

The prose block on `/investments/holdings` is now a lamp grid. Colour is never the only cue — every
lamp carries an `aria-label` and sits beside its own text label, so it reads identically without
colour vision.


## 40. Three bugs behind one banner, and a correction to §39's diagnosis (2026-08-29)

The user: *"INDmoney status unknown — live holdings are not shown. why this comes as soon as I open
investment horizon"*, then, decisively: *"Just reload the page … you can see the message for 4-8
sec."*

### 40.1 ❌ My first diagnosis was wrong

I inferred a Firestore cold-start timeout in `loadConnection()` (8s cap, no retry) and hardened it.
That hardening is a genuine improvement and was kept — but it was **not the cause**. Checking the
API from the live session settled it:

```
connected: true,  usError: null,  status: 200,  ms: 6390
```

The connection was fine the whole time. **The lesson: the "4–8 seconds" detail was the entire
diagnosis, and it came from the user, not from me.** I had the server log open and drew a
conclusion from an *absence* of evidence rather than waiting for the actual signal.

### 40.2 The real bug — a loading state rendered as a failure

```
{(data?.connected !== true || data?.usError) && ( … )}
```

`data` is `null` until the fetch resolves, so `undefined !== true` is **true** and the banner
painted immediately on mount — announcing a verdict on INDmoney before the request had even been
sent. Fixed by guarding with `data &&`. Loading, unknown and failed are three states, not two.

### 40.3 Second bug — 0 of 6 US holdings parsed

`normaliseHoldings()` looked for `symbol`/`ticker`/`scrip`/`code`/`us_symbol`. **INDmoney's US rows
contain none of them.** They share the MF shape exactly: `investment`, `investment_code`,
`market_value`, `total_units`, `unit_price`, `broker`. So it found nothing and the page reported
"INDmoney returned no US stocks or ETFs" — against a real ₹24,660 US portfolio. Same root error as
§39.1: **asserting something about the provider when the fault was our own parsing.** Third time in
this feature.

### 40.4 Third bug — a regex mangled into backspace bytes

The name-based ETF classifier was written via a Python heredoc as
`/\betfs?\b|\bindex fund\b|\btrust\b/i`. On disk, `od -c` showed the `\b` sequences had become
**literal backspace bytes (0x08)**. The regex compiled fine and matched nothing, so all six
holdings were filed as `stock` — **silently**, because a regex that never matches raises no error.
Replaced with plain `String.includes()` (no escapes at all), and `grep -rlP '[\x08\x0b\x0c]'`
confirmed no other file in the repo carries the same damage.

### 40.5 Verified end to end

```
ETF   iShares MSCI South Korea ETF     STOCK Taiwan Semiconductor
ETF   Vanguard S&P 500 ETF             STOCK NVIDIA Corporation
ETF   Invesco QQQ Trust, Series 1      STOCK Amazon.com, Inc.
```

6 holdings, ₹24,660, zero warnings, and no INDmoney banner anywhere on the page. The US sleeve now
renders and splits across the three horizon buckets.

### 40.6 The pattern worth remembering

Three of the four bugs in §39–40 are the same mistake: **a local failure reported as a claim about
a third party.** A parse bug said INDmoney had no mutual funds; a field-name bug said it had no US
stocks; a null-state bug said its status was unknown. When this app cannot read something, it must
say *it could not read it* — never that the thing does not exist.

### 40.7 Skeleton states (added same day)

Fixing §40.2 stopped the *false* banner but left the real problem it had been
masking: 4–8 seconds of near-empty page. `SectionSkeleton` + `Bar` in
`investments/page.tsx` now hold the space.

- **Two independent skeletons**, because there are two independent fetches:
  the valuation signal (~1.2s) and the allocation (~6s). Each clears on its own
  rather than waiting for the slower one.
- **The section LABEL renders for real** — only the values are shimmer bars — so
  the wait says what is coming instead of being anonymous grey.
- **`motion-safe:animate-pulse`**, not `animate-pulse`. A pulsing block is
  precisely what `prefers-reduced-motion` exists to suppress, and the skeleton
  reads fine as a static block.
- **`role="status"` with `aria-label`**, bars `aria-hidden`. The label is NOT
  lower-cased: `toLowerCase()` announced "loading india sleeve" and "loading
  this month's us share", flattening the proper nouns.
- A refresh or Recalculate keeps the EXISTING data on screen (`busy`, not
  `data === null`) rather than flashing skeletons over content already shown.

Verified in-browser: 3 skeleton sections and 38 bars during load, 0 of each
after, with the real content present and no INDmoney banner.

### 40.8 "Which is the actual amount I need to invest?"

A direct user question, and a straight UI failure. The US tables read:

```
HOLDING              INR      USD      PART 1    PART 2
Vanguard S&P 500     Rs.4,234  $44.39   Rs.2,964  Rs.1,270
```

Three rupee columns side by side with nothing saying that **Part 1 + Part 2 = INR**.
They are one amount tagged by horizon, not three amounts — but nothing on screen said so.
Verified on every row: 2964+1270=4234, 2015+863=2878, 902+386=1288.

Fixes:
- A spanning header **"of which, by horizon"** over Part 1 / Part 2, so they read as a
  subdivision rather than as peers of the total.
- The actionable column renamed **"Invest"** and brightened, in BOTH panels. India said
  "Amount" and the US said "INR" for the same kind of number — different words for the
  same concept is its own source of doubt.
- A note under each US table: *"Invest is the amount to put in. Part 1 and Part 2 split
  that same amount by when you'll need it — they add up to Invest, they are not extra."*

Note the India rows carry NO buckets at all (`buckets: null`); only the US sleeve is
horizon-split, because the Part 3 exclusion is a US-tax argument (24-month LTCG, ~1-2% FX
round trip).

**Also observed, not yet fixed:** one load returned `indiaError` — "Could not build the
India split right now" — while three immediate retries all succeeded. `buildIndiaPlan()`
has no retry, unlike `loadConnection()` after §40.1. Same latent weakness, same fix
available if it recurs.


## 41. US holdings moved into the ledger — Holdings is for what you own, Investment Horizon for fresh money (2026-08-29)

The user: *"why the US holdings are shown in investment page. It should be under holding page"*, then
*"only fresh investment comes in investment page"*.

### 41.1 The real problem was structural, not cosmetic

Checked before changing anything: the ledger held **15 rows, every one an Indian MF**
(`forms: ["SOA"]`, zero US). The six US positions existed **only inside the allocation
route's response** — fetched live by `us-allocation`, rendered on `/investments`, and
persisted nowhere. The portfolio was split across two pages by an accident of plumbing.

So the answer was not to hide them on `/investments` (those tables are the fresh-money
plan, which belongs there) but to get US holdings into the ledger, where holdings live.

### 41.2 Two structural differences from mutual funds

- **No ISIN exists for a US instrument.** The ledger key is a synthetic
  `US:<investment_code>` — INDmoney's per-instrument id. Unlike the MF case this is
  unambiguous, because US rows are not split by folio. The import **asserts** that
  (duplicate code → `needsReview`) rather than assuming it, since assuming exactly this
  is what went wrong on the MF side (§37).
- **No free feed prices US equities.** AMFI is Indian MFs only, and with no ticker in the
  payload even Yahoo is unreachable. So `Holding.lastPrice` stores INDmoney's `unit_price`.
  **This does not violate rule 2**: rule 2 forbids persisting a source-stated *value*; a
  price is an observed ACTUAL with its own as-of date — the same status as an AMFI NAV —
  and value stays DERIVED as `units × price`. `currentValue()` prefers the live AMFI NAV
  and falls back to `lastPrice`.

`no_folio_detail` is now suppressed for `form: 'US'` — a US stock has no folio and never
will, so flagging it would be permanent, unactionable noise. The Holdings table shows
`n/a` rather than an em-dash for those rows, plus a `US` badge.

### 41.3 A coupling bug caught while adding it

The route returned early when the MF pass found zero rows. With the US pass appended
below, a quiet mutual-fund result would have **silently skipped US holdings too** — two
independent sleeves coupled through a control-flow shortcut. The early return was removed;
each sleeve now fails on its own, and a US failure is caught separately so it cannot take
the funds down with it.

### 41.4 Ledger anchoring, added to the route

The first import left ICICI Prudential Equity & Debt in `needsReview` — the AMC renamed it
to "Aggressive Hybrid", so it can **never** win on name similarity, and its units would have
silently stopped refreshing on every future import. The migration script already anchored on
already-verified ledger ISINs (§37.3); the route did not. It does now: an ISIN in the ledger
whose AMFI NAV reproduces the stated value within 1.5% wins before any name search runs.

### 41.5 Result

```
import : found 24, imported 24, usImported 6, needsReview 0, signal GREEN
ledger : 21 rows — SOA 15, US 6 — Rs.30,16,307, 0 unvalued
```

Holdings page renders all 21, US rows badged and valued
(Vanguard Rs.9,783 · QQQ Rs.6,679 · iShares Rs.2,970 · NVDA Rs.2,353 · TSM Rs.1,818 · AMZN Rs.1,077).


## 42. Fixed-income sleeve — a deposit/withdrawal ledger on the Holdings page (2026-08-29)

The user: *"built one segment to manually enter my total fixed holding (FD/PPF/RD etc) and consider
6% return annually … It should have 2 columns (deposit and Withdraw). Once withdrawn, the total
amount from holding should decrease."*

### 42.1 A ledger, not a single number — and why that is better than the original plan

The plan called for *"one field, one yield"*: a single manually maintained figure. The user asked
for movements instead, and that is the stronger design: **a single overwritten number has no
history, so a ₹5L withdrawal and a ₹5L typo are indistinguishable.** Recording movements makes the
balance DERIVED and auditable — the same discipline the holdings ledger follows.

`src/lib/investments/fixedIncome.ts` (pure) + `fixedIncomeStore.ts` (Firestore) +
`/api/investments/fixed-income` + a section on `/investments/holdings`.

- Amounts are ALWAYS positive; direction lives in `kind`, never in the sign. Mixing the two is how
  a double-negative silently inflates a balance.
- Instrument is an enum (FD/RD/PPF/EPF/NPS/Gratuity/Other), not free text — free text fragments the
  same instrument across spellings and breaks the per-instrument breakdown.
- A withdrawal larger than the balance is **rejected at entry**, checked against a balance the
  server re-reads rather than one the client sent.
- `overdrawn` is surfaced, never clamped to zero. Flooring it would hide the error AND quietly
  overstate the FIRE position.

### 42.2 One source of truth for FIRE

`GOALS_CONFIG_2026_08_28.fire.existingFixedIncomeToday` was a hardcoded ₹60L. It is now a
**fallback only**: the goals route reads the live ledger balance when any entry exists, and reports
`fixedIncomeIsLive` so the UI can say which it used. This matters because the sleeve nets directly
off the FIRE corpus — a hardcoded ₹60L sitting beside a ledger the user actually maintains would
make the headline figure wrong the moment they recorded a withdrawal.

### 42.3 Rate changed 6.5% → 6%

`fixedIncomeGrowthRate` now references `FIXED_INCOME_GROWTH_RATE = 0.06`, per the user's
instruction here. It was 0.065 (§"one field, one yield"). Sharing one exported constant is what
stops the Holdings page and the FIRE projection drifting apart.

**The 6% is a FORWARD projection rate, never applied to the recorded balance.** The balance is
deposits less withdrawals — an ACTUAL. Interest that has genuinely accrued is entered as a
deposit, keeping observed and projected money on opposite sides of the line (provenance.ts).

### 42.4 Verified

```
deposit 25L FD  -> 25,00,000     withdraw 5L      -> 55,00,000
deposit 15L PPF -> 40,00,000     withdraw 9.9Cr   -> 400 "larger than the balance"
deposit 20L EPF -> 60,00,000     deposit -5       -> 400 "greater than zero"
FIRE: fixedIncomeToday 55,00,000, isLive true, future value 1,31,81,070 (= 55L x 1.06^15)
```

Test entries were deleted afterwards — fabricated figures must not be left in a real financial
ledger. The sleeve is back to empty and FIRE correctly fell back to ₹60L / `isLive: false`.

### 42.5 Also fixed while here

The mount effect first depended on the `user` OBJECT and called an async loader directly — both
already-documented traps on `/investments`: AuthContext's whoami poll returns a new object every
60s (refiring the effect every minute), and a synchronous setState in an effect cascades renders.
Rewritten to depend on `user?.email` with an inline IIFE and a cancellation flag.


### 42.6 Interest now accrues automatically (user's decision, same day)

Reversing §42.3's "never added to the balance". Each movement compounds from **its own date**:

```
balance(d) = Σ ±amount × (1 + rate) ^ years(entry.date → d)
```

Per-entry compounding is the only correct model once deposits land at different times — a single
"total × one rate" cannot express ₹10L held five years plus ₹10L held one. A withdrawal removes the
cash **and** the interest it would have gone on to earn, so it compounds forward too and is
subtracted.

**The derived part stays visible.** `contributed` (cash that moved, ACTUAL) and `accruedInterest`
(computed, DERIVED) are reported alongside `balance`, and the Balance tile is tagged `computed`.
Combining the figures did not mean fusing them into one unexplainable number.

**⚠️ The double-count trap this creates:** a real interest credit must NOT also be entered as a
deposit, or it counts twice. The UI footnote was inverted accordingly — it previously *instructed*
the user to enter interest as a deposit, which became actively wrong advice the moment accrual went
in. Reversing behaviour means auditing the copy that described the old behaviour.

### 42.7 Two precision bugs found by testing the arithmetic

1. **`days / 365.2425` does not land on anniversaries.** 2025-08-29 → 2026-08-29 is 365 real days,
   scoring 0.9993 years and paying ₹59,959 on ₹10L instead of ₹60,000. Replaced with a calendar
   count — whole anniversaries plus a pro-rated stub — so an exact year is exactly 1.0 (verified
   across normal, leap and 5-year spans). A ₹41 gap is trivial until it is why a balance won't tie
   to a bank statement.
2. **The running-balance column was recomputed client-side** and drifted ₹87 from the headline,
   because the page still used the average-length year after the module moved to anniversaries.
   Now computed once on the server (`withRunningBalance()`). Two implementations of one financial
   calculation always diverge eventually, and a column that doesn't tie to the total above it is
   worse than no column.

Verified: 1yr → ₹60,000 exactly; 5yr+1yr, deposit-then-withdrawal, future-dated-ignored, and
per-instrument-sums-to-headline all match hand-computed figures to the rupee. Test entries deleted
afterwards; the sleeve is empty and FIRE is back to the ₹60L fallback.


## 43. Portfolio shown as three independent sleeves, total first (2026-08-29)

The user: *"Holding from MF (india) + holding from US + a separate column Holding from Fixed income
(FD, RD, PPF, PF etc) = Total portfolio. These categories should be distinctly shown. Holding or
interest from FD should not change MF and vice versa. Only total Portfolio value should change."*
Then: *"Do it opposite — first Total Portfolio, followed by MF, US and fixed."*

### 43.1 The independence is structural, not just visual

The three sleeves were already separate by construction — different collections
(`investment_holdings` vs `fixed_income_entries`), different `form` values (SOA/US), and three
different valuation sources: **AMFI NAV** for Indian MFs, **INDmoney `unit_price`** for US, and
**contributions compounded at 6%** for fixed income. Nothing in one can move a figure in another.
The block makes that visible instead of leaving it implicit in a single blended total.

Proven, not asserted — recording a ₹5L PPF deposit against a warm baseline:

| | India MF | US | Fixed income | Total |
|---|---|---|---|---|
| before | 29,91,625 | 24,681 | 10,00,000 | 40,16,307 |
| after | **29,91,625** | **24,681** | 15,00,000 | 45,16,307 |

MF and US byte-identical; only the sleeve touched and the total moved, by exactly ₹5,00,000.

### 43.2 Split computed server-side

`/api/investments/holdings` now returns `indiaMfInr`, `usInr`, `fixedIncomeInr`, `marketInr`
(MF+US) and `totalInr` (all three). Computed in the route, not the page — the same lesson as
`withRunningBalance()` in §42.7: two implementations of one financial calculation eventually
diverge.

Fixed income is read inside the holdings route but allowed to fail on its own. When it does,
`totalIsPartial` is set and the UI says the total is **incomplete** rather than silently reporting
a smaller portfolio than the user has — the same rule as §39.2's "unknown is not failure".

### 43.3 Order: total first (user correction, same message)

Built parts-then-total; the user reversed it. They are right — the total is the number being
looked for and the sleeves explain it, so leading with the parts made the reader assemble the
answer themselves. Layout is now: **Total portfolio** (3xl) with the `a + b + c` line beside it,
then "Broken down by sleeve" underneath.

Adding or removing a fixed-income entry refreshes BOTH the sleeve table and the portfolio block
(`Promise.all([loadFi(), load()])`) — refreshing one alone left the headline contradicting the row
just added.

The old "Portfolio value" tile was renamed **Market holdings** and now shows `marketInr`, so it no
longer competes with the grand total for the same name.


## 44. Client-side retry, and "unreadable" stopped rendering as "empty" (2026-08-30)

Observed twice while checking something else: the Holdings page showed *"Nothing recorded yet"*
while `/api/investments/holdings` returned all 21 rows a second later. Two separate defects behind
one symptom.

### 44.1 The dangerous one — a failed read rendered as an empty portfolio

```
{!data || data.holdings.length === 0 ? <p>Nothing recorded yet…</p> : …}
```

The route answers **200 with a `ledgerError` field** (a partial page beats a blank one), so a failed
Firestore read arrives as `holdings: []` — indistinguishable from a genuinely empty ledger by that
condition. The page then told the user their portfolio was empty.

**Absence of data and failure to read it are different states, and only one is safe to state as
fact.** Now three explicit branches: `ledgerError` → "this is a loading problem, not an empty
portfolio"; `!data` → "Loading…"; empty → the original invitation. Same class as §39.2 (unknown is
not failure) and §40.2 (pending is not failed) — third occurrence of this pattern in the feature.

### 44.2 The retry — `src/lib/retryFetch.ts`

`fetchJsonWithRetry()` — 2 extra attempts, 400ms doubling. Applied to the initial GETs on both
pages (holdings, fixed-income, us-allocation, outlook).

Two design points:
- **`isSoftFailure` is a caller-supplied predicate**, because these routes deliberately return 200
  with an error field — the status code alone cannot distinguish success from failure.
- **4xx returns immediately.** A permission error is a real answer; retrying only delays the page.
- **`usError` is deliberately NOT retried** on the allocation route: "INDmoney not connected" is a
  true answer, unlike `indiaError`, which fired once while three immediate retries all succeeded.
- ⚠️ **Reads only.** A retried POST/DELETE can apply twice; the header says so.

### 44.3 Verified by fault injection

Overriding `window.fetch` to force the failure, rather than waiting to catch it naturally:

| Scenario | Attempts | Result |
|---|---|---|
| First call soft-fails, second succeeds | 2 | **21 rows rendered**, no false "empty" |
| Every call soft-fails | 3 (1 + 2 retries) | Honest *"Could not load your holdings right now."*, no false "empty" |
| Normal | 1 | 21 rows, ₹30,16,307 |


## 45. False "units conflict" from floating-point addition (2026-08-30)

Found while auditing what manual data the portfolio still needs. Two schemes — **exactly the two
that INDmoney returns as multiple rows** — carried a `units_conflict` flag:

```
HDFC Mid Cap    981.45  vs  981.4499999999999    same source, same date
SBI Healthcare  199.04  vs  199.04000000000002   same source, same date
```

### 45.1 Cause

`mergeHolding()` compared units with `!==`. That is wrong for a value produced by **addition**:
`aggregateBySchemeAndSource()` sums INDmoney's per-folio rows (202.16 + 779.29), and the result
lands on a different last bit depending on ordering. So every import recorded a conflict between a
source and **itself**.

Worse, `conflicts` was only ever APPENDED to — four identical entries had accumulated on each row,
growing by one per import. Unbounded, and each one raised a flag the user was invited to
investigate.

### 45.2 Fix

- **`UNITS_EPSILON = 1e-6`** with `unitsDiffer()` replacing `!==`. Far below anything a statement
  reports (3dp for MFs) and worth a fraction of a paisa even on a US fractional share, so no real
  change can hide beneath it.
- **`pruneConflicts()`** drops pairs agreeing within epsilon and collapses exact duplicates. It runs
  on the EXISTING array at the start of every merge, so rows written before the fix heal themselves
  the next time anything touches them — necessary because nothing else ever removed a conflict.

### 45.3 Verified

| Case | Result |
|---|---|
| Two rows summed, then 4 re-imports | **0 conflicts** |
| Genuine disagreement (CAS says 1050.5) | **1 conflict**, and CAS outranks INDmoney |
| Legacy row carrying 2 bogus entries | pruned to **0** |
| Firestore after re-import | 21 rows, **0 conflicts, 0 `units_conflict` flags** |

### 45.4 The general lesson

**Never compare derived floating-point quantities with `===`/`!==`.** The ledger already had
tolerances for folio drift (`FOLIO_UNITS_TOLERANCE_PCT`) and value proof
(`DEFAULT_VALUE_TOLERANCE_PCT`) — units were the one comparison left exact, and they were the one
quantity being produced by summation. Also: an append-only diagnostic array needs a prune path, or
it becomes noise that trains the user to ignore the flag.


## 46. CAS import built — parsed in the BROWSER, and asked for only twice a year (2026-08-30)

The user asked for an upload control beside the CAS prompt, and for the prompt to appear only once
in six months. No CAS parser existed (Phase 4 was unbuilt), so an upload button would have been a
dead control — flagged, and the user chose to have the parser built.

### 46.1 🔐 Parsed client-side — a deliberate deviation from the plan

The plan specified **server-side** parsing with elaborate password-handling rules: POST body only,
never logged, never a query string, never written to disk, minimal lifetime.

Parsing in the browser makes each of those rules **unnecessary rather than merely obeyed**:

| | Server-side (planned) | Client-side (built) |
|---|---|---|
| Password | transmitted, must never be logged | **never leaves the device** |
| PDF (name, PAN, address, nominee) | uploaded | **never leaves the device** |
| Sent to server | whole statement | allowlisted rows only |

The strongest guarantee about a secret is that it was never sent. `pdfjs-dist` is already a
dependency and already runs client-side in this app (`pdfDateExtractor.ts`), so no new dependency
and no Node/pdfjs compatibility risk either.

### 46.2 The parser (`casParser.ts`, pure)

- **🔴 The concatenation trap.** Real rows fuse numbers: `2,000.0027.8071.942`. The naive read
  gives NAV 27.807 / units 1.942 — plausible and wrong; the truth is NAV 27.80 / units 71.942.
  Decimal places vary by fund, so no positional rule works. Every candidate split is enumerated and
  the one satisfying `amount ÷ nav ≈ units` wins. No match → row rejected, never guessed.
- **Numeric tail read from the END, not the first digit.** Scanning forwards broke on
  `SIP Purchase - Instalment 9/362` — the `9` read as the start of the amount. Tokens containing a
  slash or letter stay description, which also keeps reference numbers out of the arithmetic.
- **`opening + Σunits = closing` is a CHECKSUM.** A scheme block that fails it is **refused with
  the arithmetic shown**, not partially imported — a wrong lot table produces confidently wrong tax,
  which is worse than no lot table. A block with no stated balances is also refused: unverifiable is
  not the same as fine.
- **PII is an ALLOWLIST**: folio, ISIN, scheme, date, units, NAV, amount. Nothing else is even
  looked at, because a blocklist silently leaks whatever a future format adds. Verified: a fixture
  containing name, PAN, address, nominee and mobile produced zero hits in the parsed output.
- Text repairs for the known extraction corruptions (GROVTH, NIFTX, INDEW, FLEWI, DIR PL) and folio
  sub-code stripping (`10202934/33` → `10202934`).

### 46.3 The cadence (`casReminder.ts`, pure)

At most once per **182 days** — a CAS is reissued half-yearly at minimum, so asking more often than
the document changes is pure noise, and a prompt that never changes is one the user stops seeing
(the same failure as §45's append-only conflicts and the removed token-expiry line).

Uploading AND dismissing both reset the clock: if the user has decided not to do it now, repeating
the request tomorrow does not change the answer, it just spends the prompt's credibility.
`holdingsMissingDates === 0` suppresses it entirely — asking for a document that would change
nothing is worse than not asking. When suppressed, a quiet one-liner still states the gap and
offers "upload one now", so the absence never looks like the app forgot.

### 46.4 Also fixed while here

The page's **initial** holdings fetch was a separate inline IIFE that bypassed the retry added in
§44 — so the one path most exposed to a cold Firestore read was the one without protection. It now
uses `fetchJsonWithRetry` too.

### 46.5 Verified

Parser: the fused row, the instalment-counter row with trailing stamp-duty columns, a
non-reconciling block (refused, arithmetic shown), a redemption (negative units), and a PII fixture
(zero leakage). Cadence: never-asked → show; dismissed → hidden, 182 days, **survives reload**;
181 days → hidden; 182 days → shown again; nothing missing → never shown.

⚠️ **Not yet tested against a real CAS** — no statement file was available. The parser is built to
the formats recorded in §"Parser requirements learned from real files" and refuses anything it
cannot verify, so the failure mode is "imports nothing and says why", not "imports wrong lots".
First real upload should be treated as the actual test.


## 47. Importer extended to three statement formats — and a correction (2026-08-30)

The user supplied two real files and asked which to upload. Neither worked with the CAS parser from
§46, so both were examined and the importer extended.

### 47.1 ❌ Correction: the Groww export DOES contain redemptions

I first reported both files as purchases-only. Wrong. My check filtered for `REDEMPTION` and the
file writes **`REDEEM`**:

```
Quant Large and Mid Cap | REDEEM   | 202.64 | 120.82 | 24,482 | 09 Feb 2026
Quant Large and Mid Cap | PURCHASE | 202.64 | 123.36 | 24,998 | 15 Apr 2024
```

The parser's own regex covers `redeem`, so it nets Quant to **0.00 units** — matching the zero held.
That single row changes the file's standing: for Groww-transacted funds it is a COMPLETE history,
not a partial one. **A negative result from a hand-written filter is not evidence; the filter has
to be checked against the data's actual vocabulary.**

The ELSS statement genuinely is purchases-only — it says so itself ("lists the details of
investments made").

### 47.2 Three formats, three genuinely different shapes

| | Date | Column order | Balances? | Identity |
|---|---|---|---|---|
| CAS | `06-07-2026` | description **before** numbers | yes — reconcilable | folio + ISIN |
| CAMS ELSS | `11-Jul-2017` | numbers **before** description | **none** | folio + ISIN (line-wrapped) |
| Groww `.xlsx` | `12 Aug 2026` | fixed columns | none | **neither** |

Assuming one layout would have silently produced zero rows from the other two — the §39 failure mode
exactly. Two traps needed specific handling: the ELSS ISIN is **split across a line break**
(`ISIN: INF209` / `K01108`), healed by `healWrappedIsins()`; and Groww has no ISIN at all, so
schemes are matched against **the user's own ~15 holdings** rather than AMFI's 13,000 — a small
closed set does the work the NAV proof does in §37.3.

### 47.3 Verified against the real files

**ELSS PDF** — 4 schemes, **424 lots**, folios `1019282079` / `10202934` / `7771035` / `9945379`,
dates 2015-09-04 → 2026-08-05. Audited for silent drops: 428 date-leading lines, 424 matched, the
4 unmatched being stamp-duty rows (₹0.10) and the period header. **Zero arithmetic rejects.**

**Groww .xlsx** — 10 schemes, 146 lots, 2019-07-22 → 2026-08-12, all 9 held schemes matched to an
ISIN at 100% (ICICI at 80%, still decisive). Seven reconcile exactly against held units; three show
external purchases (HDFC NIFTY Midcap +998.97, HDFC Mid Cap +126.51, SBI Healthcare +1.14).

**PII, both files** — name, PAN, email and mobile all absent from parsed output.

### 47.4 The rule that keeps this safe

🔴 **Only a CAS may set unit counts.** The ELSS statement and the Groww sheet contribute LOTS
only; units keep coming from INDmoney. Both files can legitimately miss transactions that happened
elsewhere — proven by the three schemes above — so overwriting units from them would corrupt the
portfolio. `computeFlags()` then raises `incomplete_lot_history` wherever lots don't sum to held
units, which excludes that scheme from tax rather than computing it wrongly.

### 47.5 `.xlsx` read without a dependency

`xlsxClient.ts` — ~60 lines walking the ZIP central directory, inflating via the platform's
`DecompressionStream('deflate-raw')` and parsing with `DOMParser`. No SheetJS. Same argument as
`indmoneyMcp.ts` hand-rolling MCP over adding an SDK: ₹0/month and one less supply-chain surface.
Reads the first worksheet's cell text only. (Note: entity decoding matters — a regex-based test
harness left `&amp;` in "ICICI Prudential Equity &amp; Debt" and dropped the match to 80%;
`DOMParser` decodes it properly.)


## 48. Duplicate React keys, a phantom ISIN, and a format guess that imported nothing (2026-08-30)

The user hit `Encountered two children with the same key, INF179K01XQ0`. Chasing it surfaced three
separate defects, the third being why their upload had silently imported zero lots.

### 48.1 Duplicate keys — a statement block is per FOLIO, not per scheme

`casReport.refused` was keyed on ISIN alone. But a parsed block is one FOLIO of one scheme, so a
fund held under two folios yields two blocks sharing an ISIN — HDFC Mid Cap (`10202934`,
`42619774`) and ICICI ELSS (`7771035`, `9945379`) both do. React then drops or duplicates a child.

Keys are now `ISIN|folio|index`, and the folio is **displayed**, since without it the reader cannot
tell which of two identical-looking messages refers to which folio. Two further lists keyed on
`schemeName` had the same latent bug — INDmoney repeats a scheme name across folios — and were
fixed with it.

### 48.2 🔴 `INZ000208032` was being read as an ISIN

The console also showed a duplicate key for `INZ000208032`. That is not an ISIN at all — it is a
**SEBI registration number printed in the statement footer**, and `IN[0-9A-Z]{10}` matched it
happily, creating a phantom scheme block with no transactions.

`ISIN_PATTERN` is now `IN[EF0-9][0-9A-Z]{9}`: E (equity/debt), F (mutual funds) or a digit
(government securities, incl. SGBs). This pattern has now been wrong in **both** directions —
originally `INE|INF` only, which silently dropped ₹2.8L of SGB gold (§"Parser requirements"), then
too loose, which invented a scheme. **A pattern must be judged on what it wrongly matches, not only
on what it correctly matches.** Verified against INF/INE/IN0 (accept) and INZ/INA/short (reject).

### 48.3 The real failure: a format guess imported nothing

The ledger showed **0 lots across all 21 holdings** — the upload had refused every block. Cause:
`detectStatementFormat()` returned `cas`, so only `parseCasText()` ran, and a CAMS-issued CAS looks
far more like their ELSS statement (`dd-MMM-yyyy`, numbers BEFORE the description) than like the
layout the CAS parser was written for (`dd-mm-yyyy`, description first).

Measured on the real ELSS file:

| Parser | Usable lots |
|---|---|
| `parseCasText` | **0** |
| `parseElssText` | **424** |

Fix: for any PDF, **run both parsers and keep whichever yields more usable lots.** Detection now
only seeds a label. The cost is milliseconds on already-extracted text, and the outcome is
self-checking — whichever parser read the file correctly wins on evidence rather than on a guess
about the vendor's layout. This is the §39 lesson once more: a wrong assumption about a payload's
shape presents as "there was nothing in it".

The failure message now also reports what was found (`Found N scheme section(s) but none produced
usable transactions`) instead of asserting the format was unrecognised.


## 49. "0 lots imported" was never the PDF — a missing required field, hidden by a generic error (2026-08-30)

The user re-uploaded the ELSS statement, still got 0 lots, and reasonably concluded the PDF reader
was at fault: *"Do you feel the Issue is with PDF render tool then upgrade it."*

**It was not.** Re-running the current code against the same file: `detect: elss`, 4 ISIN hits,
**424 usable lots**. pdfjs and both parsers were working the whole time.

### 49.1 The actual cause

Posting one synthetic row to the write endpoint returned it immediately:

```
400  Row 1: asOf must be YYYY-MM-DD.
```

`/api/investments/holdings` requires `asOf` per row, and the CAS upload never sent it. Every upload
was rejected before a single lot was written.

`asOf` is now the statement's **latest transaction date** — what the file actually knows about,
rather than when it happened to be read.

### 49.2 Why it took a round to find: the client buried the server's message

```js
setCasReport({ message: json.error || 'The statement was read but could not be saved.', ... })
```

That reads fine, but the visible outcome was "0 lots", which pointed suspicion at parsing — the one
part that was working. The report now leads with what was READ and then quotes the server verbatim:
*"Read 4 scheme(s) and 424 transactions, but saving failed: Row 1: asOf must be YYYY-MM-DD."*
That sentence would have ended the investigation immediately.

**An error from a lower layer must be shown, not replaced.** Same family as §40.2 (the swallowed
`catch`) and §39 (a parse failure reported as the provider having no data): the app kept describing
a symptom instead of the fault.

### 49.3 A second bug found while tracing — unit doubling

A statement block is per FOLIO. ICICI ELSS appears twice in this file (folios `7771035` and
`9945379`), and each row carried the SCHEME total, which `aggregateBySchemeAndSource()` then SUMS —
996.01 + 996.01 = **1,992.02 units**. It never fired only because the request was rejected first.

Rows are now grouped by ISIN client-side: one row per scheme, lots from all its folios merged.
Folio numbers are deliberately NOT sent from these files — their per-folio counts come from
purchases only, so writing them into `folios[]` would replace registrar figures with understated
ones. Folio detail stays with the CAS.

Verified end-to-end: POST 200, units correctly **unchanged at 996.01**, lots stored, scheme flagged
`incomplete_lot_history`. Synthetic test lots were then cleared — the ledger is back to 21 rows, 0
lots, awaiting the user's real upload.


## 50. First real CAS import — it worked, and revived a fund the user had sold (2026-08-30)

The user's CAS imported **678 transactions across 15 schemes**, every Indian MF now carrying
acquisition dates. Three defects surfaced in the result.

### 50.1 🔴 A statement revived a CLOSED position

The ledger went from 21 rows to **22**: a new `INF966L01648` **quant Large and Mid Cap**, 202.641
units, ₹28,461 — a fund bought in Apr 2024 and fully redeemed in Feb 2026. The portfolio total rose
to ₹30,44,768 against a true ₹30,16,307.

Cause: `units = b.closingBalance ?? held ?? b.netUnits`. The scheme was absent from the ledger
(correctly — nothing is held) and the block carried no closing balance, so units fell through to
`netUnits` = **everything ever purchased**.

**Purchases alone can never establish what is currently held.** A scheme absent from the ledger is
now admitted only when the statement STATES a closing balance; otherwise its transactions are
refused with that reason. Statements list closed positions, and an importer that treats every
historical folio as a current holding will inflate the portfolio every single time.

### 50.2 The most valuable result of the import was invisible

Coverage reported only the INVERSE — "Units only 6" — so 678 imported transactions had no positive
representation anywhere, and the user asked where the update actually was. Added: a
**"With transactions"** tile, and a per-row line reading e.g.
`236 transactions · 2015-09-04 → 2026-06-15`. **State what succeeded, not only what remains.**

### 50.3 One message contradicted the page it was on

"20 holdings still have no acquisition dates" — while 15 of them visibly listed transactions.
`taxUnavailable` merges two different states. Split into `missingDates` (6, all US) and
`partialHistory` (14), which also need different actions: the first wants any statement, the second
wants a longer one. Now reads *"6 holding(s) have no acquisition dates; 14 have partial history."*

### 50.4 Also fixed

Registrar product codes leaked into scheme names — `PP001ZG-Parag Parikh…`, `166HYDGG-quant…`. The
prefix stripper allowed 2–6 characters; these are 7 and 8. Widened to 10, with a lookahead so it
only fires before a letter.

### 50.5 Result

21 rows, ₹30,16,307, **15 of 15 Indian MF schemes with acquisition dates** (678 lots), the 6
remaining date-less rows being US holdings, which INDmoney cannot date. `Full lot history 1` — only
HDFC Mid Cap reconciles exactly; the rest are flagged `partial history` because redemptions predate
the statement window, which is the correct and safe state: they are excluded from tax rather than
computed wrongly.


## 51. HDFC Sky MCP — tested, real, and deliberately NOT persisted (2026-08-30)

The user asked for an HDFC Sky connection "just like INDmoney". Tested first, as asked. It exists
and works — but it is not like INDmoney in the one respect that decides whether a credential may be
stored.

### 51.1 What the probe found

`https://api.hdfcsky.com/mcp` responds. 18 tools, including `fetchHoldings`, `fetchPositions`,
`fetchOrders`, `fetchMargin`, and research/quote tools. `fetchHoldings` correctly refuses without a
session (*"Your session has expired. Please login again using the login tool"*).

Its `serverInfo.name` is literally **"HSL MCP, This requires no authentication"** — transport-level
auth is absent; sign-in happens through a `Login` TOOL that takes no arguments and returns:

```
https://developer.hdfcsky.com/oapi/v1/login?api_key=…&token_id=…
```

### 51.2 🛑 Why the session is never stored

| | INDmoney | HDFC Sky |
|---|---|---|
| Auth | OAuth 2.1 + PKCE + DCR | `Login` tool → browser page |
| Declared scopes | **`["portfolio:read","market:read"]`** | **none — every `.well-known` 404s** |
| Session issued by | `mcp.indmoney.com` | **`developer.hdfcsky.com/oapi`, the TRADING API** |
| Write tools exposed | none | **`createPriceAlert` writes to the account** |

The scope declaration is the ENTIRE basis on which rule 23 permits persisting the INDmoney token —
the cap sits on INDmoney's side of the trust boundary, so there is no order authority to mishandle.
HDFC Sky offers no such cap, its session comes from the API that documents Place Order, and the MCP
demonstrably performs writes. That is rule 23's ❌ row: *broker session JWT — never store.*

Presented with the evidence, the user chose to build it **without persistence**.

### 51.3 The session lives in the BROWSER, not the server

React state, one sync, gone when the tab closes. Server-side memory was considered and rejected:
on Vercel the login and the import can land on different lambda instances, so a module-level cache
would be **both unreliable and a place where an order-capable credential quietly accumulates**. The
session id is posted per request, used once, and written nowhere — no Firestore, no cookie, no log.

Only `fetchHoldings` is ever called. `createPriceAlert` and every other write is never invoked.

### 51.4 Indian equities are their own sleeve

`indiaMfInr` was computed as `form !== 'US'`, which would have swept equities into the mutual-fund
figure the moment the first stock imported. Split into `indiaEquityInr` / `indiaEquityCount`
(`form === 'EQUITY'`), and the portfolio block is now four sleeves: Indian MF · Indian stocks · US ·
Fixed income. Verified the MF total held at ₹29,91,625 after the change.

Equities carry `lastPrice` like US holdings do — AMFI publishes mutual funds only — so value stays
DERIVED as `qty × price`, never a broker-stated total.

⚠️ **The holdings response shape has not been seen signed in.** `extractStocks()` is deliberately
shape-tolerant and reports what it could not read rather than asserting the account is empty — the
§40.3 mistake, where guessed field names returned 0 of 6 US holdings. First real import is the test.


## 52. Exit evaluator built — and the default nearly recommended liquidating half the portfolio (2026-08-30)

`exitEvaluator.ts` (pure) + `/api/investments/exit` + an Exit review panel on `/investments`.
Unblocked by §50's CAS import: without acquisition dates none of this could be computed at all.

### 52.1 The order of gates IS the design

Each can end the evaluation, and the sequence matters:

1. **Incomplete history → refuse.** FIFO over lots that don't account for the units held is
   arithmetic on a fiction. Fires for 10 of 21 holdings today, and a refusal is the correct output
   for every one.
2. **Legal lock → refuse.** ELSS units inside 3 years cannot be sold at any price; a hurdle
   calculation for them is advice the user physically cannot follow. Locks are **per instalment**,
   so a SIP has a rolling frontier — treating the folio as one unit is wrong in both directions.
3. **Economic lock → hold.** An original-issue SGB CAN be sold and shouldn't: it forfeits an
   exemption worth more than any plausible signal.
4. **Clock proximity → wait.** Selling at month 23 of a 24-month gate pays slab instead of 12.5%.
5. **Hurdle** — only now does any market view matter, and only net of tax and cost.

### 52.2 🔴 The default that had to be changed

The route first defaulted to `edge=0.02` over 5 years. On the real portfolio that produced **nine
"consider exit" verdicts out of 21 holdings** — because an invented 2% compounded over 5 years
trivially clears a few thousand rupees of tax on almost any position. The app would have been
advising liquidation of half the portfolio on the strength of a number nobody measured.

`edge` now defaults to **0**. No measured advantage means no case for exiting; only the trigger-free
findings surface. Result on the same data:

| | with invented edge | default |
|---|---|---|
| consider exit | **9** | **0** |
| reasoned hold | 0 | 9 |
| timing (gate) | 2 | 2 |

A what-if still works, but the caller must state the edge it is assuming. **A plausible default is
not a neutral one when the output is a financial recommendation.**

### 52.3 Verified against every fixture the plan required

no lots · partial history · ELSS fully locked · ELSS partly free (100 free / 100 locked, unlock
2028-06-15) · US at month 23 (**waits 46 days, saves ₹3,500**) · US past 24 months · India straddling
the ₹1.25L exemption (tax ₹3,125 with headroom vs ₹18,750 without — 6×) · SGB original issue · hurdle
not cleared → explicit reasoned hold · FY boundary (2026-02-10 → FY 2025-26).

And the asymmetry assertion the plan demanded — same gain, same edge:

```
India hurdle ₹234   clears = true
US    hurdle ₹8,125 clears = false      US exit costs 8.0× India's
```

### 52.4 Live output

`9 hold · 2 timing · 10 need more history`, with the two timing findings being genuinely
actionable: HDFC Flexi Cap is **3 days** from the 12-month gate, SBI Healthcare **89 days**.


## 53. HDFC demat import — two files, neither complete alone (2026-08-30)

Added to the existing upload control on the Holdings page. These are HOLDINGS
SNAPSHOTS, not transaction histories: they set units, cost basis and price, and
never produce lots.

### 53.1 Both exports of the same account are needed

| | Portfolio Holding Statement (.xlsx) | Invest Right Demat (.csv) |
|---|---|---|
| Rows | 16 equities | 17 |
| ISIN | ✅ every row | ❌ none |
| Cost basis | ✅ ₹1,09,923 total | ❌ none |
| Short/long-term split | ✅ stated per row | ❌ |
| **SGB** | ❌ **absent** | ✅ **₹3,14,914** |

The xlsx is strictly better for equities; the CSV exists to carry the gold. A
row without an ISIN gets a readable synthetic key (`DEMAT:GOVT-OF-INDIA-2-5-SGB-…`),
not a hash — an opaque id in a ledger nobody can read back is its own problem.

🔐 The xlsx header block holds Customer Name, Trading ID and PAN. Parsing starts
at the column-header row (found by searching for Name + ISIN, not a fixed
offset, since the identity block's length varies). Verified: zero PII in output.

### 53.2 Three bugs found by running it end to end

1. **The POST route rejected the synthetic key.** `isValidIsin()` only accepts
   real ISINs, so the SGB row 400'd and took all 17 with it. Added
   `isValidHoldingKey()` — a real ISIN or one of a short CLOSED list (`US:`,
   `DEMAT:`). Deliberately not a general escape hatch: any other shape is still
   a bug and still refused. (US rows had only ever entered via a different
   route, which is why this never surfaced before.)
2. **`lastPrice` was not carried through manual entry.** 17 holdings imported
   and the sleeve showed **₹0** — `currentValue()` finds no AMFI NAV for an INE
   ISIN and had nothing to fall back on. AMFI publishes mutual funds only, so
   anything else MUST supply a price.
3. **Spreadsheet detection was extension-based.** Any `.xlsx` returned
   `groww_orders`, sending HDFC's holdings statement to the transaction parser,
   which found nothing. Now decided on COLUMN HEADERS: Groww has
   `Scheme Name | Transaction Type`, HDFC has `Name | ISIN | … | Qty`.

### 53.3 ⚠️ Escape mangling struck twice more

`\b` in the detection regex reached disk as backspace bytes (third occurrence),
and `
?
` in a split pattern reached disk as a literal CR+LF, breaking the
file outright (fourth). Both are now **regex-free** — plain `includes()` and
cell-by-cell comparison. A mangled pattern compiles and silently matches
nothing, which is exactly how detection returned `unknown` for a file it had
every reason to recognise.

### 53.4 Result

38 rows. **Indian stocks ₹4,69,920** (16 equities ₹1,55,006 + SGB ₹3,14,914),
portfolio **₹30,16,307 → ₹34,86,227**.

⚠️ **The SGB sits in the "Indian stocks" sleeve and is not a stock.** It is
₹3.14L of gold — 67% of that sleeve — and the plan treats gold as its own
allocation band (7.5–15%). Flagged to the user rather than silently left
mislabelled; a gold sleeve is the obvious fix if they want it.


### 53.5 SGB split into its own sleeve (same day)

Flagged in §53.4 and then requested: the Sovereign Gold Bond was sitting in the
"Indian stocks" figure at ₹3,14,914 — 67% of that sleeve, and not a stock.

Given a real `HoldingForm` of **`SGB`** rather than detected by name at render
time. An SGB is a government bond tracking gold: different asset class,
different tax regime (exempt at maturity for an original-issue holder), and its
own allocation band — so the form field should carry it, and every consumer gets
the right answer for free. `no_folio_detail` is also suppressed for it, as for
US rows: a bond has no folio and never will.

The HDFC import now classifies on the name at ingest (`sgb` / `sovereign gold` /
`govt of india` + `gold`) and writes the form once; the exit evaluator prefers
`form === 'SGB'` and keeps its name check only for rows written before the form
existed. The one stored row was migrated.

Five sleeves, verified against Firestore + live AMFI NAVs:

```
Indian mutual funds     Rs.29,91,625 (15)
Indian stocks            Rs.1,55,006 (16)
Sovereign Gold Bonds     Rs.3,14,914 (1)
US stocks & ETFs           Rs.24,681 (6)
                      --------------
TOTAL                   Rs.34,86,226 (38 rows)
```

Gold is **9.0%** of the portfolio — inside the 7.5–15% band the plan cites, and a
figure that was invisible while it was filed as equity.


## 54. "14 partial" was mostly a reporting error — and the rest was recoverable (2026-08-30)

Asked to complete data completeness. Diagnosed before building, which changed the task entirely.

### 54.1 Eleven of fifteen already reconciled

Per-scheme, `lots` vs `units`: **11 of 15 mutual funds matched to within 0.004 units** — rounding,
not missing history. Only 4 had a real gap, and every one was the SAME shape:

| Scheme | Purchased | Held | Difference |
|---|---|---|---|
| Aditya Birla ELSS | 3,493.863 | 2,120.890 | 1,372.973 |
| SBI Small Cap | 2,239.671 | 1,718.850 | 520.821 |
| HDFC ELSS | 425.148 | 243.100 | 182.048 |
| ICICI ELSS | 996.201 | 996.010 | 0.191 |

Lots EXCEED units. These are not missing purchases — they are missing REDEMPTIONS, from a
purchases-only source (the CAMS ELSS statement says so in its own header).

### 54.2 🔴 One flag was hiding two opposite conditions

`incomplete_lot_history` fired on `Math.abs(lotUnits - units) > 0.001`, so both directions looked
identical. They are not:

- **lots < units** → purchases missing. The cost of the unexplained units is unknowable. Genuine
  dead end; refuse.
- **lots > units** → a redemption is missing. Indian MFs are taxed **FIFO** and units are fungible,
  so *which* lots survive is **determined, not guessed** — the oldest ones went.

Split into `incomplete_lot_history` and `redemptions_inferred`. Conflating them wrote off three
schemes whose tax was fully derivable.

### 54.3 `survivingLotsFifo()`

Consumes the excess from the oldest lots, splitting a partially-redeemed lot and scaling its
`amountInr` so cost basis stays consistent. **The stored lots are never modified** — this is a
derived view; a purchase is an immutable historical fact.

Verified on the Aditya Birla shape: 3,493.863 purchased → 2 surviving lots totalling exactly
2,120.890, oldest fully consumed, second partially (1,200 → 827.027 @ ₹32, cost ₹26,465). The
evaluator then returns a real verdict (`hold`, LT gain ₹46,806, tax ₹0 — inside the ₹1.25L exemption)
instead of refusing.

⚠️ What it does NOT recover: the redemption's own date and proceeds, so the realised gain is still
unknown — and it assumes the excess is a redemption rather than a bonus issue or transfer out. Both
are stated in the evaluation's `assumptions`, and the holding carries `redemptions_inferred`.

### 54.4 Result

```
evaluable: 11 clean + 4 reconstructed = 15 of 38
refused  : 23 — ALL of them "no acquisition dates" (6 US, 17 HDFC demat)
           0 — missing purchases
```

Every Indian mutual fund is now tax-evaluable. The remaining 23 need documents that do not exist in
the app yet: an INDmoney Tax Centre statement for the US rows, and HDFC contract notes or a demat
transaction statement for the equities and the SGB.


### 54.5 US holdings settled without dates — a stated acquisition WINDOW

The user: *"for US stocks these are bought only this year."* Probed INDmoney first:
`us_stocks_sips` returns **empty** and `networth_holdings` carries no dates, so the MCP genuinely
cannot supply them. That statement is the only source.

It turns out to be enough, because the question is **determinate**:

- The US long-term gate is **24 months**.
- If the EARLIEST possible acquisition is 2026-01-01, the oldest unit is 241 days old.
- So every unit is short-term, whatever the exact dates were — and stays so until 2028.
- INDmoney already supplies a holding-level **cost basis**, so the gain and tax are computable
  without per-lot detail.

Added `Holding.acquiredWindow` — `{ earliest, latest, source, note }`. It is **not** a substitute
for lots and never generates one. It fires only when the answer cannot depend on the exact date:
if `daysBetween(earliest, asOf) < gate`, everything is short-term, full stop. A window whose
earliest date is already PAST the gate falls through to `cannot_evaluate`, because then the split
between long and short genuinely does need real lots.

Live output for Vanguard S&P 500 ETF:

> **Everything here is short-term until at least 2028-08-29.** Acquired during 2026 (stated by
> you), so even the oldest unit is 241 days old against a 24-month gate — the exact dates cannot
> change that. Long-term treatment begins 2028-08-29 at the latest.

This is the §52 principle applied in the other direction: no measured edge means no exit
recommendation, but a determinate fact means a real answer is owed rather than a refusal.

### 54.6 Where completeness now stands

```
EXIT VERDICTS across 38 holdings
  hold              18
  wait_for_gate      3
  cannot_evaluate   17     ← was 23
Evaluable: 21 of 38
```

Every Indian mutual fund and every US holding is now evaluable. The remaining 17 are the HDFC demat
rows (16 equities + the SGB): the holdings statement has no dates, and unlike the US case their
purchases span years, so a window cannot settle the long/short split. They need HDFC contract notes
or a demat TRANSACTION statement — the holdings statement already imported does not carry dates.


### 54.7 CDSL BO Details — a third demat format, and the SGB's real ISIN

The user supplied a CDSL "BO Details" statement. A third demat layout, and the
best of them for identity: it carries a **real ISIN on every row**, including
the Sovereign Gold Bond's **`IN0020200146`**, which neither HDFC export has.

```
Sr.No., ISIN, ISIN Name, ISIN Listing, Paid Up Value, Balance, Last Closing Price, Value
```

Parsed: 17 rows, every one with a real ISIN, total **₹4,67,806** against the
file's own stated ₹4,67,806.35. No PII in the output — the preamble's DP ID,
Client ID and holder name sit above the column-header row, which is where
parsing starts.

⚠️ **`Paid Up Value` is deliberately NOT read as cost basis.** On 16 of 17 rows
it is the face value (₹1, ₹2, ₹5) and has nothing to do with what was paid. It
happens to equal the SGB's issue price (₹4,852/g), which is exactly the sort of
plausible-looking coincidence that this codebase has repeatedly had to undo —
so it is left alone and surfaced to the user instead.

**The re-key had a double-counting trap.** The SGB was keyed
`DEMAT:GOVT-OF-INDIA-2-5-SGB-…` from the HDFC CSV. Importing a row keyed
`IN0020200146` creates a NEW row — the ledger keys on ISIN — so both would have
sat there, double-counting ₹3.13L. The superseded synthetic row is deleted as
part of the merge, not left hidden. Verified: 38 rows before, 38 after, one SGB
row, zero `DEMAT:` keys remaining.

Portfolio after (prices are now the fresher 28-Aug closes):

```
Indian mutual funds     Rs.29,91,625 (15)
Indian stocks            Rs.1,55,128 (16)
Sovereign Gold Bonds     Rs.3,12,678 (1)
US stocks & ETFs           Rs.24,681 (6)
TOTAL                   Rs.34,84,112 (38 rows)
```

32 of 38 rows now carry a real ISIN; the 6 exceptions are the US `US:` keys,
where no ISIN exists at source.

**It does not close the date gap.** A BO Details statement is a holdings
snapshot; 17 rows still have no acquisition dates.


## 55. CDSL transaction statements — 36 of 38 holdings now tax-evaluable (2026-08-30)

Five CDSL "DPC9" transaction statements (FY2018-19, 2020-21, 2022-23, 2023-24, 2024-25). 34
movements parsed, every one with a unit count, zero PII — the header's DP ID, Client ID, name,
address, email and mobile all sit above the ISIN blocks where parsing begins.

### 55.1 🔴 A TRANSFER-IN IS NOT A PURCHASE

The transaction types tell the real story:

```
21  INTDEP-CR          inter-depository transfer IN
 4  INTDEP-DR          transfer out
 2  CA-Split           2  CA-Bonus       2  CA-Listed Bonus
 2  CA-Rearrangement   1  CA-GSec Allotment
```

**There is not one market purchase.** Every equity arrived by transfer from another demat account
(counterparty `IN511084`, an NSDL DP) — so the shares were bought earlier, elsewhere, and the
INTDEP-CR date is NOT the acquisition date.

Using it as one would understate the holding period. That sounds harmless because it over-taxes,
but it produces actively wrong ADVICE: "wait 90 days for long-term" on a position long-term for
years.

### 55.2 What a transfer date IS — the mirror of §54.5

Shares were bought BEFORE they were transferred, so the transfer date is an **upper bound on
acquisition** and therefore a **lower bound on holding period**. Latest credit across the whole
account is 2024-12-31, against a 12-month Indian gate — so every equity is long-term whatever the
true dates were.

`exitEvaluator` gained the mirror of the US case: where §54.5 proves SHORT-term from
`window.earliest`, this proves LONG-term from `window.latest`. Same principle — answer when the
answer cannot depend on the unknown, refuse otherwise.

**Corporate actions set the bound too.** They are not acquisitions, but a split or demerger mints a
new ISIN and the units appear on that date — an upper bound just like a transfer. Excluding them
first left five holdings unbounded (Tata Steel post-split, ITC Hotels and Jio Financial
post-demerger among them).

### 55.3 The SGB is fully resolved — a real lot, not a bound

`18-07-2020  CA-GSec Allotment  CREDIT 20.000` — an allotment mints units here, so the date IS the
acquisition and a real lot was written. Cost ₹4,852/g × 20 = **₹97,040**, which the BO Details
"Paid Up Value" independently states and the user had separately confirmed. Added
`Holding.sgbInfo` (`acquisitionRoute`, `maturityDate`) so the exemption rule fires from data rather
than a name guess.

Verdict now:

> **economically_locked — Hold to maturity, selling early forfeits a full tax exemption.**
> Subscribed at original issue and held to 2028-07-14 the entire gain is exempt. Selling now makes
> roughly **₹2,15,638** of gain taxable. 23 months remain.

### 55.4 Result

```
hold                32          Evaluable: 36 of 38
wait_for_gate        3
economically_locked  1
cannot_evaluate      2
```

From 17 blocked to **2**: CG Power and Tata Motors, whose credits fall in the FY gaps not covered by
these five statements (2019-20, 2021-22, 2025-26, 2026-27). Two more statements close it.

## 56. Inference from absence was wrong, and a demerger nearly hid a second error (2026-08-30)

The last two equities — CG Power and Tata Motors — had no documented acquisition
bound, because the CDSL statements in hand covered every financial year *except*
the one their credits fell in. The user had said FY2019-20 and FY2025-26 were
blank, so I reasoned: every other year is accounted for, the FY2018-19 statement
shows no holding, therefore these units entered during **FY2026-27**. I wrote
that to both rows as `acquiredWindow: { earliest: '2026-04-01', … }` and the
evaluator went to 38 of 38 evaluable.

**The seventh statement arrived and FY2025-26 was not blank.** It contained
exactly those two credits:

```
CG Power     2025-07-21  INTDEP-CR         8 units
Tata Motors  2025-10-16  CA-Rearrangement 10 units
```

CG Power had been held 405 days, not 61 — **long-term, not short-term**. The
inference produced a confident, wrong tax answer, and nothing in the system
could have flagged it: the reasoning was sound, one of its premises was not.

🔴 **A bound derived from absence is a hypothesis, not a record.** Where a real
one is obtainable, get it. Where it genuinely is not, `cannot_evaluate` is the
honest verdict — the same principle as §28 and §29, applied to our own
reasoning rather than a provider's payload. The user's recollection of what a
document contains is not a substitute for the document.

### The demerger, which would have been a second wrong answer

With the real date applied, Tata Motors read `cannot_evaluate` — 318 days, and a
`CA-Rearrangement` credit, so neither long nor short could be proven. That was
*correct behaviour*, and it would have been easy to accept and stop.

But **a demerger does not restart the holding period** (s.2(42A)(g) — the
demerged shares inherit the predecessor's acquisition date). The chain is in the
statements:

```
2024-11-18  INE155A01022  INTDEP-CR         10  TATA MOTORS PASSENGER VEHICLES LIMITED - NEW
2025-10-16  INE1TAE01010  CA-Rearrangement  10  TATA MOTORS LIMITED # EQUITY SHARES
```

So the bound is the **parent's** credit date, 2024-11-18 — 650 days, long-term.
Reading the corporate-action date as the acquisition date would have overstated
the tax on this position by the full short-term/long-term spread.

`CA-Split` and `CA-Rearrangement` are recorded by `boundsFromMovements()` (§48)
because they bound *when units appeared*. That is right for the general case,
but where the movement is a **demerger with an identifiable predecessor in the
same statements, the predecessor's bound is the correct one and it is strictly
earlier.** This lineage is not derived automatically — matching parent to child
across ISINs on unit count alone is exactly the kind of coincidence-matching
rejected in §26 — so it is recorded manually with the chain written into
`acquiredWindow.note`. If a future corporate action appears, trace it by hand
the same way.

**Final state: 38 of 38 evaluable on documented dates** — 34 hold, 3
wait_for_gate, 1 economically_locked (the SGB), 0 cannot_evaluate. `npm run
build` and `npm run lint` both clean (5 pre-existing `media-files` warnings).

## 57. The INDmoney banner on /investments was a layering error, not a bug (2026-08-30)

`/investments` kept showing *"Couldn't check INDmoney on this load"* and *"Could
not reach INDmoney just now."* The `data &&` loading guard from §30 was present
and correct, so this was a genuine `usError` — not the old pending-state bug.

Diagnosis, in order:

- The MCP itself was **fine**: a standalone `callTool('networth_holdings',
  {asset_type:'US_STOCK'})` returned 6 rows in 0.8–2.4s across three runs.
- The dev server had **no `[us-allocation]` log and no errors at all**, so the
  catch was not firing on every load — it was intermittent.
- The live request took **9,464 ms**, against an `MCP_TIMEOUT_MS` of 10,000.
  That is the real mechanism: a slow round trip trips `AbortSignal.timeout`.

And the abort was then **misattributed**. `AbortSignal.timeout` throws
`TimeoutError: "The operation was aborted due to timeout"`, while the classifier
tested `/Firestore|timed out/i` — "timeout" is not "timed out", so our own abort
fell through to *"Could not reach INDmoney"*. Same class as §36/§41: a local
failure rendered as a claim about a third party.

### The user's question was the better fix

*"even if MCP error, why its coming under investment page. INDmoney is only for
holding and not for current investment."*

Correct, and it makes the timeout moot. **INDmoney is a HOLDINGS source; this
page is fresh money only (rule 33).** The route was calling a broker to learn
current US weights — data that has been in the ledger since §41. The India
sleeve already read from the ledger (and had a comment saying it must never be
gated behind the broker); the US sleeve simply never got the same treatment.

`buildIndiaPlan` is now `buildLedgerPlans`: **one** Firestore read and one NAV
fetch produce both sleeves, and the route makes **no broker call at all**.
`connected`, `NotConnectedError`, `callTool` and `normaliseHoldings` are gone
from it, as is the status banner on the page. Response time **9.5s → 4.6s**.

🔴 **A page that cannot show a thing should not depend on the source of that
thing.** The dependency, not the error message, was the defect — fixing the
classifier would have left a contribution plan still able to fail for a reason
unrelated to contributions.

### A second bug found while reading that code

`buildIndiaPlan` mapped **every** ledger row into the India mutual-fund split,
filtering only on `valueInr > 0`. Measured against the live ledger:

```
SOA      15 rows   Rs 29,91,625     <- the only ones that belong
EQUITY   16 rows   Rs  1,55,128
SGB       1 rows   Rs  3,12,678
US        6 rows   Rs    24,681
```

All 38 passed, because a US row values fine off its stored `lastPrice` (rule
45). Fresh Indian MF money was being spread across US equities and a gold bond.
Now filtered to `SOA`/`DEMAT`. Verified after: India returns 4 Indian MFs, US
returns 3 ETFs + 3 stocks, and ₹56,000 + ₹14,000 = the ₹70,000 entered.

The portfolio is separate sleeves valued from separate sources (rule 35) and
rule 43 says the same of equities — so **every consumer of
`investment_holdings` must branch on `form`.** Two of them now have failed to.

## 58. Six of fifteen funds vanished from the contribution plan (2026-08-30)

The user asked: *"Why only 4-5 funds shown in invest horizon page. Where are
other funds like HDFC Mid cap"*. The ledger holds 15 Indian mutual funds; the
page accounted for 9 — 4 funded and 5 in "Held, but not topped up".

Cause, in `planIndiaContribution()`:

```ts
const amount = segAmount * share;
if (amount < 1) continue;   // <- silently drops the fund
```

The India split is **cash-flow rebalancing**: within a segment, the fund
furthest BELOW its equal share gets the most. A fund already at or above its
share therefore computes to a gap of 0, an amount under ₹1, and was dropped
with no row, no exclusion and no reason. Six disappeared:

```
HDFC Mid Cap · HDFC Flexi Cap · HDFC NIFTY Midcap 150 Index
SBI Small Cap · Parag Parikh Flexi Cap · ICICI Aggressive Hybrid
```

🔴 **The one the user noticed was the LARGEST holding in its segment.** It gets
nothing precisely *because* it is biggest — the allocation working exactly as
designed — but the page read as though the fund were not held at all. A correct
computation with an absent explanation is indistinguishable from a bug, and the
user is right to read it as one.

Now pushed to `excluded` with *"Already at or above its share of mid cap — this
month's money goes to the funds in that segment sitting below their weight"*.
`excluded` also gained an `isin` (it carried none, which is what made the six
hard to diff against the ledger in the first place).

**The arithmetic did not change** — 4 funded rows still sum to exactly ₹56,000.
Only the reporting did. Same duty as §42: report what received nothing and why,
not just what succeeded.

### The check that stays

```ts
const accounted = rows.length + excluded.length;
if (accounted !== opts.holdings.length) warnings.push(...)
```

Every holding must leave the function either funded or explained. A silent drop
is invisible by definition, so only an explicit count surfaces it — this stays
even though the known cause is fixed. Verified: 4 + 11 = 15, no warnings.

## 59. Manual override of the India and US splits (2026-08-31)

The engine's suggested per-fund figure is not always what the user will place —
they have active SIPs on some funds. `redistribute()` (`manualSplit.ts`, pure)
pins an edited fund; everything unpinned re-splits **in proportion to what the
engine suggested for it**, not equally, because that split already encodes
segment weights and distance-below-target. The sleeve total never moves.

Verified, including the user's own worked example:

```
50,30,15,5              pin a=55  ->  55,27,14,4              sum 100
26666,11200,10667,7467  pin jio=30000 -> 30000,9927,9455,6618 sum 56,000
```

Edge cases all sum exactly: a pin above the sleeve clamps to it (others -> 0,
flagged `saturated`); two pins exceeding it clamp cumulatively; a pin of zero
redistributes everything else.

**Nothing downstream is affected** — the valuation signal, US sleeve, exit
evaluator, ledger and FIRE projection are functions of *holdings* or of the
*sleeve total*, and an override changes neither (rule 33: this page writes
nothing).

Load-bearing details, all now in CLAUDE.md rule 52:

- **Largest-remainder apportionment**, because a split that visibly fails to add
  up reads as a calculation error even when every figure is right.
- **An overridden row shows "Set by you."**, never the engine's rationale — that
  sentence explains a number the app chose.
- **Overrides are not persisted.** A stale one silently re-anchoring next month
  while still looking like a suggestion is the §30 failure mode.
- **ELSS is filtered out of the "add a fund" picker entirely** — the SIP is
  stopped and the user has ruled the class out. Gold and sectoral remain,
  being excluded for *sizing* reasons rather than by choice. An added fund
  enters at ZERO and pinned: inventing a suggestion for a fund the engine
  deliberately left out would put a recommendation in the app's mouth.
- **US differs in shape.** ETFs and stocks are SEPARATE sleeves, each
  redistributing within its own total. USD and the Part 1/Part 2 buckets are
  DERIVED and must follow: `rescaleBuckets()` preserves the horizon proportions
  (a property of the 24-month gate, not of what the user typed), USD is
  recomputed from the live rate, and a null rate stays null. `bucketTotals` is
  recomputed from the DISPLAYED rows or the headline contradicts the table.

Two traps found here, both silent failures:

- **An unknown Tailwind class emits nothing and raises no error.** `bg-navy-800`
  (the palette has only 50/100/500/700/900) left the picker as a white box on a
  dark page — the same shape as the mangled regex in §32.
- **`min-w-[620px]` inside a horizontal scroller** is tolerable for a figure you
  only read and not for one you must tap; the editable column sat off-screen on
  a 375px phone.

Later refinements to this panel are recorded in §59.1-59.6 below.

### 59.1 Adding a zero-amount fund — ELSS excluded outright

The user's active SIPs are partly on funds the engine leaves at ₹0 (§58), so
overriding only the suggested rows was half a feature. A picker now offers the
"held, but not topped up" funds.

🔴 **ELSS is filtered out of the picker entirely, not merely defaulted to zero.**
The SIP is stopped and the user has said they will not invest there again, so
offering it is offering something they have ruled out. Gold and sectoral remain
— those are excluded from the AUTOMATIC split for *sizing* reasons, which is a
different thing. Verified: 8 addable, 0 ELSS.

An added fund enters with a suggested figure of **zero** and pinned. The engine
did not propose it, so inventing an amount would put a recommendation in the
app's mouth; pinning stops it silently drawing from the funds the engine chose.
Its control reads "remove", and it drops out of the "not topped up" list.

Verified: adding HDFC Mid Cap at ₹8,000 rescaled the other four to
22,857 / 9,600 / 9,143 / 6,400 — still exactly ₹56,000.

### 59.2 The same override extended to the US tables

Two shape-driven differences from the India sleeve:

- **Two sleeves, not one.** ETFs (₹8,400) and stocks (₹5,600) have separate
  targets, so `redistribute()` runs once per sleeve. Verified: VOO 4,229 ->
  6,000 rescaled QQQ/EWY to 1,661/739, ETF sleeve still ₹8,400, stocks
  untouched.
- **Buckets and USD are DERIVED and must follow.** `rescaleBuckets()` preserves
  the row's horizon proportions; USD is recomputed from the live rate, not
  scaled, so it stays a true conversion and a null rate stays null. Verified
  every row: parts sum exactly to the row amount, 70/30 for ETFs, 100/0 for
  stocks.

🔴 `bucketTotals` had to be recomputed from the DISPLAYED rows, or the headline
contradicts the table beneath it the moment anything is overridden. It happens
to be unchanged when reallocating *within* the ETF sleeve — a coincidence of
this data (all three ETFs share a 70/30 mix), not a reason to skip it.

### 59.3 Segments table removed from the page — the SIGNAL was not

"Indian segments — priced against large cap" was removed at the user's request
as irrelevant on a contribution page.

🔴 **The display went; the input stayed, and must.** `segmentStanding` from the
same NSE read still drives the India weights through
`segmentValuationMultiplier()` — a segment trading rich against large cap
receives less new money (bounded 0.7-1.3). Deleting the table is presentation;
deleting the fetch would silently flatten the allocation to neutral weights
while every number still looked plausible. Verified after removal: the split is
byte-identical at 26,666 / 11,200 / 10,667 / 7,467.

### 59.4 "Is the valuation signal live?" — yes, with one qualifier

Checked rather than asserted. `marketData.ts` fetches with `cache: 'no-store'`;
two back-to-back calls returned distinct `fetchedAt` stamps, and CAPE read
**42.17** against the 41.96 recorded when this was designed. Anything that fails
is named in `unavailable` rather than silently defaulted.

**The qualifier:** the *current* readings are live, but the *baselines they are
scored against* are hardcoded — `NIFTY50_PE_10Y_AVG = 23.37` and
`SP500_PE_10Y_AVG = 25.27`, published long-run means intended for roughly annual
refresh. So "+34.5% vs its own norm" is a live numerator over a static
denominator. That is by design (it replaced ~300 historical NSE fetches) but it
is not the same claim as "fully live".

## 60. "Could not login" was every API route 404-ing — a stale `.next` (2026-08-30)

The user could not log in on localhost. The symptom pointed at auth; the cause
was not auth at all. The dev log showed **every** API route returning 404 while
pages returned 200:

```
GET  /api/auth/whoami            404
POST /api/auth/admin-login       404
GET  /api/investments/outlook    404
GET  / (page)                    200
```

The route files were all present on disk. `.next/` contained **both** a `build/`
and a `dev/` tree: I had run `npm run build` between dev-server restarts, and the
production output left the dev server unable to resolve the App Router's route
handlers. `rm -rf .next` and a restart fixed it — routes went from 404 to 401
(present, unauthorised), which is the correct answer to an unauthenticated call.

🔴 **CLAUDE.md warns that building *while* the dev server runs corrupts `.next`.
Building *between* dev runs does it too.** I stopped the server first every time,
which felt like enough and was not. After any `npm run build` in this working
copy, delete `.next` before starting `next dev` again.

🔴 **Diagnostic point worth keeping: a 404 and a 401 mean opposite things here.**
404 = the route does not exist (a build/tooling problem). 401 = the route exists
and rejected the caller (an auth problem). Reading "could not login" as an auth
failure would have sent the investigation into credentials, OTP and Firestore —
none of which were involved. Check the status code before the subsystem.

## 61. The contribution ledger — saving a month, and the reconciliation clock (2026-08-31)

The user asked whether saving adds to holdings, and asked for a floating Save
button plus a 6-month warning and a 1-year hard error requiring a statement
upload.

### Saving does NOT touch `investment_holdings`, and that is the design

A saved plan records an INTENTION. It is not evidence money moved, that units
were allotted, or at what NAV. Writing it into the holdings ledger would state,
in the same field and with the same authority as a registrar's figure, something
the app merely hopes happened — the exact fusion rules 34, 39 and 42 exist to
prevent. So contributions get their own collection,
`investment_contributions`, and holdings units still come only from a statement.

What this buys is real: the app gains a record of what was *intended*, which is
precisely what a later statement can be checked against. Reconciliation is the
step that turns intent into fact, and until it runs the two stay separable.

### The clock

`reconcileState()` in `contributions.ts` (pure, injected `now`): `ok` →
**`due` at 182 days** (matching the CAS reissue cadence) → **`required` at 365
days**, anchored to the OLDEST unreconciled record. 🔴 Anchoring to the newest
would let the warning be deferred forever simply by continuing to use the app.
Verified across 8 cases including "saving a new month does not reset an old
one" (still `required` at 400 days).

### Re-saving: server-enforced confirmation, merge-only-changed

A month is saved once; saving again is deliberate. The POST returns **409
`already_saved`** unless `allowExisting: true` — enforcement lives on the server,
not only in the dialog, so a double-click, a retry or a stale tab cannot rewrite
a month silently. The dialog is then driven by the server's own description of
the stored record rather than what the tab last saw.

On confirm it MERGES: only rows whose `amountInr` or `source` changed are
written. A fund present in the record but absent from the submission is KEPT —
absence means the engine no longer suggests it, which is not evidence the user
withdrew a contribution they already recorded (the ledger's "absence is not
disposal", again). `savedAt` survives, so the reconciliation clock is not reset.
Any change flips the month back to `unreconciled`.

Verified end to end: first save 200 (10 rows, ₹70,000, all three sleeves) →
repeat 409 → confirm with one edit wrote 4 rows (the edit plus the three India
funds the fixed-sleeve rebalance moved), 6 untouched → no-op re-save wrote 0 →
omitting a fund kept it → `savedAt` stable throughout.

**Note for the user-facing message: "only the changed fund" is usually more than
one row.** Editing one India fund forces the others to re-split against a fixed
sleeve, so their amounts genuinely differ and are genuinely written.

### Three bugs found while building this

1. **400 on every save.** US rows sent `key: r.symbol` — a display name
   ("Vanguard S&P 500 ETF"), not a valid holding key. The ledger key
   (`US:<code>`) was never threaded through `UsHolding` → `AllocationRow`. Now
   carried end to end. The route's own error named it exactly, which is why it
   took one look — rule 41 earning its place.
2. **Hooks after an early return.** `saveMonth` was a `useCallback` placed after
   `if (loading || !user) return`, so React saw the hook count change and threw
   "Rendered more hooks than during the previous render". It is only called from
   onClick and sits in no dependency array, so it did not need to be a hook.
3. 🔴 **`position: fixed` did not work.** Both the floating button and the modal
   rendered at y≈2711 in an 812px viewport. `AppShell`'s `<main class="… fade-in">`
   carries `transform: matrix(1,0,0,1,0,0)` — an **identity** transform, which
   still makes that element the containing block for fixed descendants. Fixed by
   rendering both through `createPortal(…, document.body)`; removing the
   animation would have changed every page in the app.

### 61.1 This month's contribution shown under the sleeve breakdown (2026-08-31)

A sub-segment on the Holdings page, directly beneath "Broken down by sleeve" —
the reader is already asking what is in each sleeve, and this answers what was
just added to them. Grouped by sleeve, with the month's total.

Heading switches on `revision`: **"Added this month"** on the first save,
**"Modified since last save"** once a later save has changed something. Changed
rows show `₹26,666 → ₹30,000` in small type with an **ignore** control, and a
"Show N hidden changes" link restores them.

🔴 **The label the user asked for was "Modified from last month", and it is
deliberately "Modified since last save".** The comparison is against the
previous *version of the same month's record*, not the previous month — the
stored `previousAmountInr` is captured at merge time from the row being
overwritten. Naming it "last month" would describe a comparison the code does
not perform. Flagged to the user rather than changed silently.

Three points that keep this honest:

- **These are CONTRIBUTIONS, not holdings**, and the panel says so: *"what you
  decided to invest, not yet confirmed against a statement. It is not counted in
  the sleeve figures above."* A rupee figure under a portfolio breakdown is
  otherwise read as owned — the whole reason contributions live in their own
  collection (§61).
- **`previousAmountInr` is cleared on rows a save did not touch.** Otherwise the
  previous save's arrow lingers and reads as a change that just happened.
- **`revision` only increments when something actually changed**, so a no-op
  re-save cannot make a record look edited.
- **"ignore" is display-only and session-scoped** — it never writes. Verified:
  after ignoring, the stored `previousAmountInr` was still 26,666.

Verified end to end: first save -> revision 1, 0 deltas, heading "Added this
month", ₹70,000. Edit one fund, re-save, confirm -> revision 2 with four exact
deltas (the edit plus the three the fixed-sleeve rebalance moved), heading
"Modified since last save", 4 ignore controls, arrow hidden on click with the
current value retained.

**Debugging note:** `innerText` returns CSS-**transformed** text, so a
case-sensitive search for "Broken down by sleeve" found nothing while the
element rendered "BROKEN DOWN BY SLEEVE" via the `Micro` component's `uppercase`
class. Match case-insensitively when asserting against rendered text.

## 62. Refresh for the valuation signal — and what "unavailable" actually means (2026-08-31)

The user reported intermittent *"The valuation signal is unavailable — key
inputs could not be fetched."* and asked for a refresh button. Added to the
Valuation signal header.

🔴 **The cache-buster is load-bearing.** `outlook/route.ts` sets
`revalidate = 900`, so a plain re-request can be served **the same cached
failure for fifteen minutes**. The button sends
`?refresh=${Date.now()}` with `cache: 'no-store'`; verified two calls return
distinct `fetchedAt` values. A refresh button that cannot refresh is worse than
none, because it makes a stale failure look confirmed. The toast reports the
OUTCOME, not the act — "Still could not reach the market data sources" when the
gap is still null, never a bare "Refreshed".

### What the diagnosis actually found

Reproduced live. Measured each upstream directly:

```
multpl CAPE        805ms  HTTP 200
multpl S&P PE      837ms  HTTP 200
NSE segments      1139ms  HTTP 404   <- weekend URL; trading-day fallback handles it
FRED DGS10       20030ms  FAIL timeout
FRED India10Y    20027ms  FAIL timeout
FRED REER        20034ms  FAIL timeout
```

**A hypothesis I formed and then disproved:** that six concurrent fetches were
breaching the 8s per-source timeout together. Sequential FRED calls failed
identically, so it was not concurrency — FRED alone was unreachable from this
machine (DNS resolved; the connection did not), while multpl and NSE returned
200 throughout. No timeout change or serialisation was made, because the
evidence did not support either.

**And the system degrades correctly.** The headline gap needs only S&P P/E and
Nifty P/E, and with FRED down it still computed +34.5%, reporting just "India
equity risk premium (needs Nifty P/E and India 10Y)" as unavailable. So the
full "signal unavailable" message means one of the two FAST sources
(multpl scrape / NSE) failed on that particular load — genuinely transient, and
exactly the case a manual retry addresses.

Worth remembering: three of six inputs can be down without the headline signal
being lost. If the whole panel disappears, suspect multpl or NSE, not FRED.

### 62.1 Collapsible detail on the two reference sections (2026-08-31)

"Held, but not topped up" and "Exit review · post-tax" now collapse, closed by
default. Both are reference rather than action — the first explains why funds
show ZERO (§58), and the exit review is deliberately quiet because nothing is
recommended without a measured edge (§52/rule 44) — so their per-row detail is
the part worth folding away.

🔴 **The summary line stays visible while collapsed.** The exit review's
"34 hold · 3 timing · 0 need more history" IS the finding; hiding it behind the
toggle would leave the section saying nothing at all, which is a worse default
than the verbose one it replaced. Same for the fund count on "Held, but not
topped up". Only the rows collapse.

`aria-expanded` is set on both toggles. Verified: 2 toggles, both reading
"show" with detail absent on load; clicking flips each to "hide", reveals the
rows, and sets `aria-expanded="true"`.

**Testing note:** the Browser pane reported `window.scrollY = 2107` while its
screenshot still rendered the top of the page — a capture quirk, not a
rendering fault. Assert against the DOM when the pane and the page disagree.

### 61.2 The contribution panel needed an empty state (2026-08-31)

The user asked where "Added this month" had gone. It was working correctly —
the section only renders when a contribution exists for the current month, and
the test records had been deleted after verification. But the question IS the
defect: **an absent section is indistinguishable from a feature that does not
exist**, and the reader has no way to learn it is there.

Now, on a successful read with no record for the month, the heading renders with
a prompt naming the exact action ("press Save this month" on the Investment
Horizon page) and a link to it.

🔴 **Gated on a tri-state, not on `thisMonth === null`.** "Nothing saved yet" and
"could not read the ledger" are different answers (rule 36) and only the first
may invite a save — prompting after a failed read would tell the user to redo
work they may already have done. `contribState: 'loading' | 'ok' | 'error'`.

**JSX whitespace trap:** `Nothing saved for {monthKey(new Date())} yet.` rendered
as **"2026-08yet"** — the literal space after the expression was dropped. The
source looked correct, so this is only visible by reading the DOM. Use an
explicit `{' '}` after an expression that is followed by text, as the rest of
this file already does.

## 63. Reconciliation, built on INDmoney cost basis — no CAS required (2026-08-31)

The user's proposal, and it was the right call: **INDmoney can reconcile
contributions; a CAS is not needed for it.** Reconciliation asks "did the money
land", which needs the cost basis NOW against the cost basis THEN — not
acquisition dates. Verified before building: all 15 MF holdings already carry
`costBasis` with `source: 'indmoney'`.

CAS is now required for one thing only: **dates**, for FIFO tax and ELSS
per-instalment lock-in (rule 39). That drops it from a monthly chore to roughly
annual.

### Cost basis, never market value

🔴 `invested_amount` moves only when money is actually put in. `market_value`
moves with NAV, so a fund can gain ₹11,200 in value without a rupee being
invested — reconciling against it would confirm contributions that never
happened. This single distinction is the basis of the whole check.

### The baseline had to be captured at save time

The ledger stores only the CURRENT cost basis and overwrites it on every
import, so after the next sync there is no record of the figure the plan was
made against. `ContributionRow.baselineCostBasisInr` / `baselineUnits` are
therefore written when the month is saved. **A re-save deliberately does NOT
refresh the baseline** — otherwise re-saving after the money landed would move
the goalposts and the contribution would reconcile against itself.

### Verdicts (`reconcileContribution.ts`, pure, injected `now`)

| Δ cost basis | Verdict |
|---|---|
| ≈ planned | `matched` |
| ≈ 0 | `no_movement` |
| 0 < Δ < planned | `short` |
| Δ > planned | `over` |
| Δ < 0 | `redemption_suspected` |
| baseline or current missing | `cannot_check` |

Tolerance is `max(₹1, 0.5%)`. A FALL in cost basis is called out rather than
netted, because a redemption would otherwise hide a contribution.

🔴 **The route REFUSES to mark a month reconciled when any row is unverified**
(`no_movement`, `redemption_suspected`, `cannot_check` → 409 `not_verifiable`).
Stamping a month verified while part of it was never checked converts "not
checked" into "confirmed" — the exact claim this feature exists to prevent.
`short` and `over` DO allow it: those are measured outcomes, not gaps.

`reconciledSource` records `'INDmoney cost basis'` — naming the evidence,
because that is a weaker claim than a CAS and a later reader needs to know which
one settled it.

### Verified end to end

Saved a real plan (10 rows, ₹70,000, all baselines captured), then simulated the
money landing by raising each holding's cost basis by exactly its planned
amount:

```
before landing : 10 no_movement, canMark=false, POST -> 409 not_verifiable
after landing  : 10 matched, planned 70,000 = actual 70,000, POST -> 200 reconciled
mixed case     : 9 matched + 1 short, with "Cost basis rose by 11,200, less than the 15,200 planned"
```

Ledger cost basis was then restored to its exact pre-test values and the test
contribution deleted (verified: JioBlackRock 17,699.13, ICICI ELSS 471,837.53,
38 holdings, 0 contributions).

### Two bugs caught during verification

1. **The settlement caveat attached to the wrong outcome.** With all 10 rows
   matched the summary still led with "purchases take a few days to appear" —
   doubt cast on a result not in doubt. Now only shown when something is
   actually missing; a caveat on the wrong outcome is noise, and noise is what
   stops warnings being read when they matter.
2. **The preview had no retry** and a cold Firestore read 502'd on the first
   click, which looked like a reconciliation failure. It now uses
   `fetchJsonWithRetry` — a READ. The commit deliberately does not retry, since
   a retried write can apply twice (rule 36).

### 63.1 Copy corrected after reconciliation stopped needing a statement (2026-08-31)

Building §63 made five user-facing strings wrong, all asserting that a CAS or
holdings statement is what confirms a contribution. Reconciliation now runs off
INDmoney's cost basis, so every one of them overstated the requirement:

| Where | Was | Now |
|---|---|---|
| Holdings, empty state | "until a statement confirms it" | "until you reconcile it against INDmoney" |
| Holdings, saved panel | "not yet confirmed against a statement" | "not yet checked against what actually went in" |
| Reconcile warning (due) | "Upload a CAS or holdings statement…" | "Sync INDmoney, then reconcile from the Holdings page…" |
| Reconcile warning (required) | "Until you upload a statement…" | "Until you reconcile them…" |
| Investment Horizon banner | "upload a statement in Holdings →" | "reconcile in Holdings →" |

🔴 **A feature change is not finished until the copy that described the old
behaviour is found and fixed.** Each of these would have sent the user to fetch
a document they no longer need for that purpose — the app confidently
instructing them to do unnecessary work. `contributions.ts`'s header comment was
updated for the same reason.

**Process note:** a Python `str.replace` that does not match silently changes
nothing, and the script printed "corrected" unconditionally — so it reported
success on a no-op. Only a follow-up `grep` caught that one of the five was
untouched. Verify the result, never the intent to act.

## 64. The month lifecycle — reconciled, then topped up (2026-08-31)

The user asked for the panel to become "This month reconciled" once INDmoney
confirms it, and for a later addition to show only the DELTA, repeating every
month. Building that surfaced the real requirement underneath: **once a month is
reconciled, the confirmed money is inside the holding's cost basis, so the next
check must measure from there.**

### Five states

| State | Heading | Figure shown | Rows |
|---|---|---|---|
| nothing saved | Added this month | — | empty-state prompt |
| saved | Added this month | month total | all |
| edited | Modified since last save | month total | all, with from → to |
| reconciled | **This month reconciled** | confirmed total | **none** |
| topped up after | **Added since reconciled** | **outstanding delta** | outstanding only |

### Re-basing is what makes it repeatable

On a successful reconcile the route writes, per row, `reconciledAmountInr =
amountInr` and re-bases `baselineCostBasisInr` to the CURRENT cost basis.
Reconciliation then measures `amountInr − reconciledAmountInr` — the outstanding
delta — against movement from the new baseline.

🔴 Without re-basing the arithmetic breaks in a way that looks plausible.
Measured directly:

```
1 first reconcile   matched | outstanding 26,666
2 re-reconcile      matched | outstanding 0      "already confirmed"
3 topped up 30,000  no_movement | outstanding 3,334
4 delta lands       matched | outstanding 3,334 | actual 3,334
5 if NOT re-based   over    | actual 30,000 vs outstanding 3,334  <- phantom
```

Row 5 is the bug this prevents: the old baseline still sits below the whole
month's money, so a ₹3,334 top-up reports a ₹30,000 "over".

A related trap: `reconciledAmountInr` must be **carried forward through the save
merge**. The merge spreads the incoming row, which does not carry it, so
spreading alone erased what an earlier reconciliation had proven and sent the
next check hunting money already counted.

### Verified against the live ledger

Saved ₹70,000 → simulated landing → reconciled (baseline re-based 17,699.13 →
44,365.13, confirmed 26,666) → raised the plan to ₹80,000 → record returned to
`unreconciled` with **confirmed ₹70,000, outstanding ₹10,000**, the panel
reading "Added since reconciled · ₹10,000" and listing only the deltas. Ledger
cost basis restored exactly afterwards (JioBlackRock 17,699.13, ICICI ELSS
471,837.53) and the test record deleted.

### A display bug worth remembering

The delta rows first rendered **"₹26,666 → ₹3,811"** — the previous FULL amount
paired with the outstanding DELTA. It reads as the contribution being cut when
it had actually risen. Two different quantities must never share one arrow; the
delta view now carries no `previousAmountInr`.

## 65. The escalating reconciliation warning was removed (2026-08-31)

Decided with the user after §64. Their argument, and it is correct: INDmoney
syncs every month, so the ledger is always current and the reported figures are
right whether or not a contribution was ever reconciled. A month picker for past
months is therefore unnecessary.

Verified before agreeing: `investment_contributions` is read by **exactly two
routes** — the contribution ledger and the reconcile endpoint. The portfolio
total, the sleeve figures, the exit evaluator and the tax figures all derive from
`investment_holdings`. An unreconciled month cannot corrupt a single displayed
number.

🔴 **Which made the old warning indefensible on two counts.** It escalated to a
red "Reconciliation required" at one year, asserting that "no figure derived
from them can be trusted" — false of this app, as above. And with no UI to
reconcile a past month, that banner **could never be cleared**. A permanent
un-clearable warning is worse than none: it trains the reader to ignore that
region of the screen, including whatever legitimately appears there later. Same
failure as the append-only conflicts list in §37.

`reconcileState()` now returns `'ok' | 'due'` only, and:

- anchors to the **latest record**, not the latest unreconciled one. Sorting the
  unreconciled set meant a settled August still surfaced an unreconciled
  February by name — exactly the nag being removed. If the most recent plan is
  reconciled, it says nothing.
- stays quiet inside `SETTLEMENT_LAG_DAYS` (3), since the money may simply not
  have appeared yet.
- reports `olderUnreconciledCount` for information and never escalates on it.

Verified across six cases: nothing saved → ok; saved 2 days ago → ok; 3 days →
due; latest reconciled → ok; latest reconciled with an old unreconciled month →
**ok, older=1**; old months with the latest unreconciled → due on the latest.

`SETTLEMENT_LAG_DAYS` moved to `contributions.ts` and is re-exported from
`reconcileContribution.ts` — the latter imports the former, so defining it there
would have been a cycle, and two copies would drift.

## 66. House and marriage folded into FIRE; accumulated balances netted (2026-08-31)

Two changes to the Goals page, at the user's request.

**1. House and marriage now sit INSIDE the FIRE allocation.** "Separate line,
but the total should be the FIRE allocation." Both became
`additionalLumpWithdrawals` alongside education, produced by
`foldedGoalWithdrawals(config)` — derived from their own config entries, each
inflated at its OWN rate over its OWN horizon. Their separate monthly SIPs are
gone: one requirement, one contribution, with the rows reading "within FIRE".

🔴 **The corpus target therefore ROSE, and that is correct.** ₹11,49,03,704 ->
₹14,39,46,752. Money withdrawn for a house at year 10 cannot also fund 33x
annual spend, so the capital requirement genuinely grows; presenting the goals
as "already covered" by an unchanged number would have been arithmetic that does
not hold.

```
Steady spend (33x)          Rs 9,49,03,704
Education          yr 17    Rs 2,00,00,000
Own house          yr 10    Rs 1,79,08,477
Daughter's marriage yr 24   Rs 1,11,34,570
                            --------------
                            Rs 14,39,46,752
```

**2. "Accumulated so far" — the field that did not exist.**
`calculateFireCorpus` netted fixed income forward at 6% but **never netted the
market portfolio at all**, so the required SIP was quoted as though nothing were
invested. The goals route did not even READ `investment_holdings`.

Shown as ONE total with its legs beside it, but **projected as two legs** —
market at the equity rate, fixed income at 6% (rule 35). Blending them into one
rate would misstate both. A failed holdings read sets `marketPortfolioIsLive:
false` and says the figure below is higher than it should be, rather than
netting zero silently (§36).

**The ₹60L that was never real.** `existingFixedIncomeToday` carried a
hardcoded ₹60,00,000 as a "fallback while the ledger is empty" — but empty means
the user has recorded no fixed income, and the placeholder then inflated
accumulated savings and understated the SIP:

```
              with placeholder    corrected
accumulated   Rs 94,84,049        Rs 34,84,049
still to fund Rs 11,28,97,659     Rs 12,72,77,008
monthly       Rs 2,48,296         Rs 2,79,921
```

Understated by ~₹31,600/month. It is now **0**, and the route distinguishes
**empty** (a real answer) from **unreadable** (`fixedIncomeIsLive: false`).

Refinements in §66.1-66.3 below, including the two-route desync that produced
₹3,16,582 and ₹2,79,921 on the same page.

### 66.1 The ₹60L fixed-income figure was fabricated — removed

The user asked where ₹60,00,000 of fixed income came from. It was an
illustrative figure carried as a "FALLBACK ONLY … while that ledger is empty".
Verified `fixed_income_entries` held **0 documents** — pure placeholder.

🔴 **An empty ledger means the user has recorded no fixed income**, and standing
in ₹60L inflated what they had accumulated and REDUCED the SIP the app asked
for. An error in the user's favour is the worst kind: it under-saves silently.

Three changes: the config value is now **0**; the route separates **empty**
(`entries.length === 0` -> a real `0`) from **unreadable** (a thrown read ->
`null`, reported as `fixedIncomeIsLive: false`); and the page states which it is.
The required SIP had been understated by ~₹31,600/month.

### 66.2 Goals page reviewed for data consistency

Two desyncs found; one suspected difference was nothing.

**Not a bug:** the Holdings total and the Goals "accumulated" figure appeared
~₹64 apart. They agree exactly — the gap was the US leg's INDmoney price moving
between two reads.

**Desync 1 — the marriage row showed a range the corpus does not use.** The
table printed ₹1,01,22,337–₹1,21,46,804 while the FIRE target folds in the
MIDPOINT, ₹1,11,34,570. The figure the total is built from appeared nowhere.
Now shows the funded midpoint with the range beneath.

**Desync 2 — the monthly pool fell back to a hardcoded ₹70,000** whenever the
page was reached directly rather than via the Goals button, so the whole
headroom calculation ran on a placeholder while a real figure sat in the
contribution ledger. Source order is now `?monthly=` -> **the saved contribution
for this month** -> `INITIAL_POOL` as the last resort.

### 66.3 Two "required per month" figures on one page

The user spotted ₹3,16,582 and ₹2,79,921 both labelled "required per month".

Cause: **the same calculation lived in two routes.** `/goals` had been updated
to net the accumulated balances; `/goals/monthly` still computed it without them
— twice, once in GET and once in POST. The page prefers the monthly endpoint and
falls back to goals, so it rendered both.

🔴 **Two numbers that should be identical disagreeing is worse than either being
wrong alone** — the reader has no way to know which to act on.

Fixed by extracting `loadAccumulatedBalances()` (now in `investmentStore.ts`),
which returns both legs with `marketIsLive`/`fixedIncomeIsLive` flags separating
an empty ledger from a failed read. Both routes call it; the local loader was
deleted rather than left as a second implementation. Verified: all three sources
return **₹2,79,921**.

**Process note:** the edit asserted `count == 1` and FAILED, which is what
surfaced the second copy in the POST handler. An unchecked `str.replace` would
have fixed GET and silently left POST wrong.

## 67. "Record this month" removed — one action, both records (2026-08-31)

The user asked what the button did, then agreed it was a duplicate.

It logged a single total to `investment_monthly_contributions` (which drives the
FIRE-horizon drift) using the amount from Investment Horizon — the same figure
that page's "Save this month" already stores as `monthlyAmountInr`. Two buttons,
two collections, one fact, and nothing kept them in step.

🔴 **The dangerous case was not double-recording, it was the omission.** A user
who saved their plan but never pressed Record would watch the FIRE date drift as
though they had invested nothing that month — the app punishing them for
contributions it had already written down elsewhere.

`upsertMonthlyContribution()` (`monthlyContributionStore.ts`) is now the single
writer, called by BOTH the monthly route's POST and the contributions POST.
`requiredAmount` is recomputed inside it from `loadAccumulatedBalances()` (§66.3)
so a record can never be stamped against a requirement the page never showed.

The Goals page shows state instead of a button: "Recorded for this month ·
₹70,000 · from Investment Horizon", or a prompt naming where to press Save. The
now-dead `submitActual` handler and its state were deleted rather than left
behind.

**Failure handling:** a failed monthly write does NOT fail the plan save — the
contribution is already committed and reporting it as failed would be worse —
but it returns `monthlyRecorded: false` with a message, and the client toasts
it. Never swallowed.

Verified: one press of Save wrote the contribution (₹70,000) AND the monthly
record (actual ₹70,000, required ₹2,79,921, deviation −₹2,09,921); the Goals
page then showed "Recorded for this month" with no button, and the horizon
picked up "+23 days accumulated drift". Both test collections cleared afterwards.

## 68. Standing instruction: one value one owner, and fewer files (2026-08-31)

The user's own words: *"if this type of fields (amount here) is called that
exists in multiple pages, you point to the same place rather than create a new
flow altogether"*, and *"refrain from creating n number of typescript files
instead create a common file and use everywhere."*

Both are earned criticism rather than preference. `src/lib/investments/` had
reached **27 files**, and every data desync found in this feature traces to the
same root — a value derived in two places:

```
Rs 3,16,582 vs Rs 2,79,921, both "required per month"  -> computed in two routes (S66.3)
FIRE date drifting despite a saved plan                -> month written by two buttons (S67)
Sleeve figures ignoring the market portfolio           -> balances read by one route only (S66)
```

Recorded in three places so it survives: `CLAUDE.md` rule 58, a `feedback`
memory (`feedback_one_source_one_file.md`), and a standing item at the top of
the new **`TASKS.md`**.

`TASKS.md` did not exist. It now holds the consolidation review with the
specific candidates already identified — contributions split across
`contributions.ts` / `reconcileContribution.ts` / `monthlyContributionStore.ts`,
and four `*Store.ts` files of 22-69 lines whose pure-logic/persistence split is
not earning its keep at that size — plus the outstanding transport to
`D:\Family-Final` and the absent `/investments` test coverage.

🔴 **Two constraints on the merge, so it does not overcorrect:** genuinely
separate things must stay separate (the three portfolio sleeves, rule 35), and
pure unit-testable logic must not acquire I/O just to reduce a file count.

## 69. Investment Horizon became its own granted capability (2026-08-31)

The user's instruction: `/investments` and its sub-pages restricted to the
System Admin, with only the System Admin able to grant or revoke access through
Access Control.

Previously the section was gated on **admin role AND Personal access** (rules
19/24), which meant every admin already had it and any Personal-access admin
could effectively pass it on. It is now a separate, explicitly-granted
capability: `MemberPermissions.investmentsAccess`.

🔴 **This is the one capability an admin role does NOT confer.** `canViewSection()`
gives admins everything by default; `hasInvestmentsAccess()` deliberately does
not, because the section exposes the household's entire investment position.
`effectivePermissions()` reads `stored?.investmentsAccess ?? false` in **both**
branches — writing `?? true` in the admin branch, matching the pattern beside
it, would have silently granted the section to every existing admin the moment
this shipped.

**Enforced at three layers (rule 19), plus the entry point:**

| Layer | Mechanism |
|---|---|
| `src/proxy.ts` | `INVESTMENTS_ROUTES` fast-path redirect, reading a new `investmentsAccess` cookie field |
| Page guards | `hasInvestmentsAccess(user)` in all three page `useEffect`s |
| API | `isInvestmentsAccessRequest()` — **all 15** `/api/investments/*` routes |
| Entry point | the Finance page button is not RENDERED without access |

The Finance button mattered: its comment claimed it "needs no extra gating
here — an identity that can see Finance can see it", which stopped being true
the moment this became separate. Rule 19's warning — grep every surface that
expresses a capability, not just the nav — caught it.

**Granting is System-Admin-only and NOT delegable.** The members route returns
403 for `investmentsAccess` from anyone else. This is deliberately stricter than
the Personal-access rule beside it, which lets any Personal-access admin pass
their own privilege on: an admin who HAS investments access still cannot give it
to another person, so the set of people who can see the portfolio only ever
changes by the System Admin's hand.

**Sentinel handling (rule 4):** the System Admin has no Firestore record, so its
access is asserted in `authGuard`/`AuthContext`/`proxy`, never read from a
stored flag. `admin-login` writes `investmentsAccess: true` into the session;
`verify-otp` and `test-login` compute it from the member's permissions; `whoami`
refreshes it opportunistically like `personalAccess`.

**Cookie caveat unchanged (rule 20):** the cookie field is a UX fast-path that
goes stale between logins. `isInvestmentsAccessRequest()` is the real boundary.

**Verified:** unauthenticated → 403 on all six sampled routes; System Admin →
`whoami.investmentsAccess: true`, `/investments` 200, page renders; Access
Control shows the toggle for admin AND general members, all OFF. **Five unit
tests** guard the model, including that an admin with full Personal access still
has none, and that a truthy-but-not-`true` stored value (`1`, `"true"`, `{}`)
does not grant.

⚠️ **Consequence to expect:** the admin member Mayukh currently has NO access —
only the `Admin` sentinel does. Grant it in Access Control.

## 70. Strict self-review of the investments code — three defects found (2026-09-01)

A deliberately adversarial pass over the code written across §56-§69, probing
edge cases rather than re-reading for reassurance. Scored 28/40: correctness 7,
security 7, efficiency 8, edge cases 6. All three defects were found by PROBING,
not by reading — each looked fine in source.

### 1. The cache handed every caller the same mutable object

`memoWithTtl` returns a shared reference by design, but nothing stopped a
consumer mutating it. Proved by pushing to one caller's array and seeing it in
the next caller's. No current caller mutates; a `.sort()` added later in one
route would have silently changed what every other route saw.

Fixed by freezing the cached value, so a mutation fails loudly instead of
silently. **Top level only** — deep-freezing a 17,758-entry NAV table on every
miss would cost more than the bug it prevents. `loadHoldingsLedger()` now
returns a COPY, because sorting a holdings list is a reasonable thing for a
consumer to do and the freeze would otherwise make it throw.

### 2. An unparseable date was reported as OVERDUE

`Date.parse('not-a-date')` is NaN, and `NaN < SETTLEMENT_LAG_DAYS` is **false**
— so the settlement guard was skipped entirely and the month came back
`level: 'due'` with an age of "NaN days".

🔴 Same failure class as §28-§30: asserting a confident conclusion from
information we do not have. With no readable date there is no basis to nag.
`reconcileState` now returns `ok` with `daysSinceSaved: null`, and
`reconcileContribution` treats it as day 0 — inside the settlement window, so it
claims nothing about whether the money landed.

### 3. The client sentinel test was weaker than the server's

Client: `role === 'admin' && name === 'Admin'`. Server also requires the email
to be absent or `admin@local`. **Member names are not reserved**, so an
admin-role member named "Admin" with a real email passed the client check and
failed the server's — the page would render, then every one of the 15 routes
would 403.

Not a breach (the server was right), but a broken state reachable by naming a
member "Admin". Client and server sentinel tests must state the same condition.

### Accepted, not fixed

- `pathname.startsWith('/investments')` also matches `/investments-anything`.
  Fails CLOSED, so the risk is a false denial on a route that does not exist.
- Invalidation runs after `batch.commit()`, leaving a sub-millisecond window
  where a concurrent read can cache pre-write data. Bounded by the 30s TTL.

**Three regression tests added** (23 total, all passing), each asserting the
specific broken behaviour rather than the fix — a mutation must throw, a corrupt
date must not nag, an impostor "Admin" must not pass.

### 70.1 Second review pass — four further defects (2026-09-01)

The first pass scored 28/40. Pushing for a genuinely higher score meant finding
more, not re-grading the same code. Four more, again all found by PROBING.

**4. `currentValue()` threw on a malformed holding, and produced NaN/Infinity
on a bad unit count.** A Firestore document missing `units` — an older schema,
or a truncated write — raised "Cannot read properties of undefined", taking down
the entire portfolio read because of ONE row. Worse, `units: NaN` returned
`NaN` and `units: Infinity` returned `Infinity`, propagating silently into a
rupee total shown to the user. Now guarded: anything non-finite is `null`,
which every caller already understands as "cannot value this holding".

**5. 🔴 The contributions save was a read-modify-write with NO transaction.**
Plain read → merge → set. Two saves landing together (two tabs, a retry, a
double-click that beat the 409) both read the same `prev`, and whichever wrote
second silently discarded the other's rows — on a document the user believes is
cumulative. Now inside `db.runTransaction`. Proved by running three concurrent
saves: **all three rows survived**, where the old shape would have kept one.

Note the 409 guard and the transaction solve DIFFERENT problems — intent
("you already saved this month") versus atomicity — and both are needed.

**6. Proxy matched by PREFIX, not by segment.** `startsWith('/investments')`
also matches `/investments-public`. It failed closed, so the bug was a false
denial rather than a leak — but the mirror-image mistake in a future list (a
public prefix shadowing a protected one) leaks. `matchesRoute()` now compares
whole segments. Verified `/investments-public` is no longer treated as the
protected route.

**7. Cached values were shared mutable objects** (from §70) — fixed by freezing,
with `loadHoldingsLedger()` returning a copy so a consumer can still sort.

### Revised score: 37/40

Correctness 9 (was 7) · Security 9 (was 7) · Efficiency 9 (was 8) ·
Edge cases 10 (was 6).

Held back from full marks honestly: there is still no Playwright coverage of the
access-control flow end to end, `exitEvaluator` and `tiltEngine` remain
untested, and the invalidate-after-commit window (bounded by the 30s TTL) is
accepted rather than eliminated.

**24 unit tests, all passing.**

## 71. The FIRE horizon became one-directional (2026-09-03)

**User instruction:** *"If total amount required per month is less than the
actual investment per month then the fire horizon should not decrease and
remain constant. The total monthly amount required should get reduced. However
if the amount required per month is more than the actual investment per month
then the fire horizon should increase as its hapening today and no change."*

The monthly deviation model was **symmetric** — a cumulative shortfall pushed
the retirement date out, a surplus pulled it in by the mirror amount. Now:

| Position | Horizon | Required ₹/month |
|---|---|---|
| Behind plan | moves OUT, whole months only — unchanged | unchanged |
| Ahead of plan | **held at baseline** | **reduced** |

Retiring earlier is not the reward the user wants for investing extra; a lighter
monthly commitment is. Pulling the date in would also re-anchor every downstream
figure to a target date they never chose.

`applyDeviation()` in `goals.ts` is the **single owner** of the asymmetry;
`computeEffectiveFireYears()` is a thin wrapper over it, and the server route and
the page's live projection both call it, so a projected date cannot disagree with
a saved one. `deviationToTimeShiftYears()` stays **symmetric** on purpose — the
drift readout needs the signed value to say "you are ahead"; the floor belongs
one level up.

### 71.1 The reduction spreads over the REMAINING months, not the horizon

The user's own worked example is the specification: *"if 1000 to reach in 10
month is required coinciding 100 per month, now so then I pay 500 so my
remaining per month is 500/9. however my total no of years = 10 remains same."*

₹500 over **nine** months, not ₹600 over ten. `applyDeviation` therefore takes
`elapsedMonths` (one per recorded month) and solves over
`effectiveFireYears − elapsedMonths/12`. Dividing by the full horizon understates
the drop because a month has been used up. A test asserts the ₹55.6 answer AND
that the ₹60 answer is wrong; another asserts that paying exactly the requirement
leaves it unmoved as months are served (an annuity payment does not drift).

Magnitude is worth stating, because it surprised the user: a one-off ₹4.5L
surplus lowers the requirement by only ~₹4,766/month — ₹4.5L compounded 14.9
years is ~₹21.4L, spread back over 179 instalments. One lump is small against a
15-year annuity; the effect compounds only if repeated.

### 71.2 ONE required figure, previewed live and marked provisional

First implementation shipped the reduction as a separate "Required after surplus"
tile beside an unchanged anchor. The user rejected that twice — *"Ideally all
goals combined amount should decrease"* — so the reduced figure is now **the**
requirement, rendered in all three places it appears: the month tracker, the FIRE
row, and "Required, all goals combined".

It also **previews live** as the amount changes, before saving (*"yes, preview it
live but mark it provisional until saved"*), shown amber with *"Provisional —
₹2,48,329 until you save this month"*, turning green with a `−₹X · was ₹Y`
caption once recorded. A figure that quietly drops on money the user might never
invest is a claim the app cannot stand behind (rules 30, 42) — hence the mark.

🔴 `requiredMonthlyAmount` (server, recorded) and `displayedRequired` (render-only
preview) are **different values and must not be swapped**. `liveGap` measures
against the former; feeding the reduced number back in would make the gap depend
on itself. Gap therefore ties to the "was" figure, which is why that figure stays
visible in the caption.

### 71.3 `loadRequiredMonthly()` — the one owner, and the desync it closed

Three call sites needed this figure. During testing the tracker showed
**₹2,84,946** beside the goals table's **₹2,48,194** — the §66 failure again. The
₹36,752 gap was exactly the SIP the unread ₹34.9L market portfolio would have
covered: the two routes each called `loadAccumulatedBalances()` independently and
one lost its AMFI NAV fetch, then computed the requirement as though the
portfolio were **zero**. A failed read produced a plausible, confidently wrong,
*higher* number with nothing marking it as broken.

Three fixes, all needed:
- `loadRequiredMonthly()` is the single owner (rule 58) — the routes and
  `upsertMonthlyContribution()` all read it; none re-derives.
- `loadAccumulatedBalances()` is **memoised** on the holdings TTL so one page
  load shares one read, and is invalidated with the ledger it derives from. A
  FAILED read is never cached — that would pin the wrong number for 30s.
- Both legs **retry up to 3×** with backoff. Reads only, so retrying is safe.
  Verified 8/8 concurrent loads agreeing, all live.
- `balancesAreLive: false` still surfaces on the page ("Your portfolio could not
  be read just now, so this is higher than it should be") — retries reduce the
  case, they do not license silence about it.

### 71.4 Double-counting guard

`applyDeviation` takes an explicit `cumulativeSurplus`, because only surplus
**not yet in the ledger** may be credited. A reconciled month's money sits in
`investment_holdings` and has already lowered the baseline through the accumulated
balances; crediting it again would shrink the requirement at ~twice the true rate.
`loadRequiredMonthly` sums positive deviations from **unreconciled** months only,
and if reconciliation state cannot be read it credits **nothing** — erring toward
a higher requirement, since a figure that flatters the user is the dangerous one
(§66).

### 71.5 Dead UI branches removed

The horizon can no longer fall below baseline, so the "earlier than target"
colour and the "−N months" label were unreachable and were removed rather than
left looking live. The drift tile no longer renders a negative day count at all —
*"why is this shown Accumulated drift − 1 month 25 days"* — ahead and behind are
now genuinely different readouts, not one number with a sign: ahead shows
**"Invested above plan ₹X"** with the reduction it buys.

**29 unit tests, all passing.** `npm run lint` clean (5 pre-existing warnings,
none in touched files).

## 72. Every US holding was in the ledger TWICE (2026-09-03)

Noticed only as a React console warning — *"Encountered two children with the
same key: Vanguard S&P 500 ETF"* — which turned out to be the visible tip of a
data fault and two code faults.

### What was wrong

`investment_holdings` held all six US positions under **two key schemes**:
`US:118951` (INDmoney's `investment_code`, the documented scheme — rules 33/45)
and `US:VOO` (ticker). Firestore ids were unique, so the ledger's own duplicate
check passed and nothing complained. Consequences:

- **Portfolio double-counted the US sleeve** — ₹34,79,290 against a true
  ₹34,55,017. That inflated accumulated savings and therefore *understated* the
  required monthly contribution (§71 reads balances).
- The contribution plan split US money across **12 rows instead of 6**.
- Two rows shared a display name, producing the duplicate React key.

### Fault 1 — `US:` accepted any suffix

`isValidHoldingKey()` tested only `startsWith('US:')` plus a length floor, so a
ticker passed. `import-indmoney` is the ONLY place that builds a `US:` key and
it always writes the numeric form, so the ticker rows arrived through the generic
holdings POST. The key shape is now enforced (`/^US:\d+$/`), which shuts the door
without excluding anything legitimate.

### Fault 2 — the US sleeve's IDENTITY was the display name

Worse than the React key, and the reason this is not just cosmetic.
`allocateSleeve()` keyed its targets, gaps and weights on `symbol`, and resolved
rows with `holdings.find(x => x.symbol === a.symbol)`. INDmoney's US rows carry
**no ticker** (rule 31), so `symbol` is a name — and names are not unique
(rule 40). Both rows of a name-pair therefore resolved to the FIRST match, so one
row of every pair **carried another holding's ledger key**: a contribution saved
from it would have been recorded against the wrong position. The pin/override map
was keyed by name too, so editing one row's amount pinned both.

Identity is now the ledger key throughout, and `key` changed from optional to
**required** on `UsHolding` and `AllocationRow` so it cannot silently regress.

### The cleanup

Pairs were matched **ticker → company, by hand** — never by unit count, which is
a measurement and not an identifier (rule 26). Unit equality was used only as a
*check* on a pairing already made, refusing any row that did not prove out; all
six agreed to within 2.3e-6 (the ticker rows were the same numbers truncated to
7dp, so there was nothing to "refresh" — the numeric rows were strictly more
precise). All twelve rows were backed up before deletion.

🔴 **The first delete reported success and changed nothing.** The script printed
"DELETED 6" after an awaited `batch.commit()`, yet a later read still returned
12 rows. Rewritten to delete individually and then **re-read and assert** — a
commit that resolves is not evidence the rows are gone. Any destructive
maintenance script must verify by re-reading, not by trusting its own log line.

**31 unit tests**, including regressions for both faults.

## 73. FIRE reads the synced ledger only; refresh no longer eats edits (2026-09-04)

**User:** *"based on what is synced from INDMONEY, that should be the real and
absolute market holding value everyday and that should be used to show my FIRE.
However the amount that I entered, in horizon should remain in the internal
buffer only and not used for Fire calculations. Also I noticed that the horizon
page is getting refreshed too quickly while I enter the values."*

### FIRE is a function of the ledger, full stop

`loadRequiredMonthly()` now passes `cumulativeSurplus: 0` to `applyDeviation()`
— explicitly, not by omission, because the parameter's default DOES credit. The
requirement is therefore derived from `investment_holdings` +
`fixed_income_entries` + the goals config and nothing else.

Being ahead of plan still lowers it (§71 / rule 60), but through the **sync**
rather than the keystroke: the money lands in the ledger, the ledger raises the
balances, the residual falls. The provisional live preview added the previous
day was removed as part of this — it was a claim built on an intention.

**This deleted a failure mode instead of guarding it.** §72's handover problem
was that a surplus lowered the requirement twice — once as a recorded deviation,
again once synced — and the guard keyed on reconciliation *status*, leaving a
wrong window between syncing and reconciling (measured at ₹1,070/month too low
on a ₹1,01,410 surplus). With no credit at all there is no window, and the
`investment_contributions` read that implemented the guard is gone too.

Still driven by the typed amount, all of which are fine: the **Gap**, the saved
plan and monthly record, and the **horizon drift** — a readout of behaviour that
never touches the requirement.

### The refresh was destroying work in progress

`load()` clears every override on purpose (they are proportioned against the
engine's suggested figures, so a refreshed plan invalidates them — §59). But the
5-minute timer called it regardless of what the user was doing, so amounts typed
and not yet saved disappeared mid-entry.

`hasUnsavedEditsRef` short-circuits the tick while any pin or added fund is
outstanding. It is a **ref, not state**: listing the value as an effect
dependency would tear down and recreate the timer on every keystroke — the same
trap the `user?.email` dependency on that effect already documents.

The "Live" badge switches to an amber **"Paused while you edit · your amounts
are safe until you save"**. A silently suspended refresh would leave the reader
believing figures were live when they had deliberately stopped updating.

**31 unit tests passing**; lint clean. Not yet verified in the browser — the dev
session expired on restart, so the live check still needs a logged-in pass.

## 74. The FIRE clock now runs (2026-09-04)

`yearsToRetirement` was a hardcoded `15` that nothing decremented, while the
target was re-inflated fifteen years from *today* — a rolling window that never
arrived. Syncing money in therefore produced phantom relief: a rupee already
counted as a future SIP instalment was re-counted as a lump with a fresh fifteen
years to compound.

| Month, paying exactly the requirement | Before | After |
|---|---|---|
| 0 | ₹2,48,590 | ₹2,48,590 |
| 6 | ₹2,31,068 | ₹2,50,784 |
| 12 | **₹2,13,733** | **₹2,53,003** |

🔴 **TWO HORIZONS, AND SWAPPING THEM IS THE BUG.** The TARGET is a nominal sum
at a fixed date (₹14.39Cr, Aug 2041), inflated over the plan's FULL length —
using the remaining horizon there would quietly lower the goal every month. The
PROJECTIONS are the opposite: money held today has only the REMAINING runway to
compound, and the SIP only the remaining months to run.

`GoalsConfig.fire.startedOn` anchors the plan; `elapsedPlanYears()` derives the
runway from the calendar (reusing `yearsBetween()` rather than a second date
routine), and `retirementDateIso()` names the fixed date. Elapsed time comes
from the **calendar, not the record count** — the clock runs whether or not the
user presses Save; the earlier `records.length` proxy would have frozen it for
anyone who stopped recording. The page shows "X yrs Y mo left · Target Aug 2041"
instead of a flat "15 years" forever.

## 75. Per-fund visibility, and two UI faults (2026-09-04)

**User:** *"I am not able to know which Fund I have invested in the month and how
much the funds are growing or decreasing."*

- **Horizon page** reads this month's record back and shows *"₹X already
  invested"* per fund. After a save it uses the SERVER's merged rows, not the
  posted ones — a save is a merge and a fund absent from the submission is kept
  (§61), so echoing the submission would drop funds still committed.
- **Holdings page** shows a green/red change per row against a daily mark the
  app stores itself (`investment_value_snapshots`). AMFI's bulk file and
  INDmoney's payload both carry today's price and no history, so nothing else
  records yesterday. Written with `create()` — the first read of the day wins,
  no read-then-write race. Baseline is the most recent mark **strictly before
  today**, and its date is captioned; a row with no baseline, bought since, or
  unpriced shows NOTHING rather than a change of zero.
- **Blank inputs.** A numeric `<input>` cannot hold an empty value, so clearing
  a field wrote `0` to the pin and `0` rendered back. `drafts[key]` holds the raw
  keystrokes, dropped on blur; a zero renders blank with a `0` placeholder.
- **Mobile tables.** `min-w-[600px]` made the Holdings page scroll sideways with
  Value off-screen. Now collapses like the Horizon page — secondary columns
  hidden and restated inside the first cell. Verified at 375px:
  `scrollWidth === innerWidth === 375`, no horizontal overflow.

**32 unit tests passing**, lint clean. Verified live: no mobile overflow on both
pages, a cleared field stays blank, and today's mark is stored (44 holdings,
₹34,85,441) so comparisons begin tomorrow.

## 76. Save records only what the user set (2026-09-05)

**User:** *"on the investment horizon page, only value that I set, should be
saved when I click on save. Other values should not be saved."*

`saveMonth()` previously posted every row with a positive amount — which meant
the engine's own suggestions were recorded as contributions. Now filtered to
`source === 'user_set' && amountInr > 0`.

Why it matters beyond tidiness: a saved row is evidence of intent, and the
month's total feeds `upsertMonthlyContribution()` → the deviation → the FIRE
horizon (§71). Recording a suggestion the user never agreed to would push their
retirement date around on the strength of a number the app invented.

🔴 **`monthlyAmountInr` is the sum of the SAVED rows**, not the pool at the top
of the page. Posting the pool would record money against funds that were never
written, and the deviation would count contributions the ledger has no rows for.

Reporting, which was half the fix:
- Save is **disabled** with nothing set, and the error names the action —
  "type an amount against the funds you actually invested in". A page full of
  suggested amounts makes a bare "nothing to save" read as a bug.
- The floating button states its scope BEFORE the press: *"Saves 2 funds you
  set · ₹8,000"*. Same duty as §58 — a correct computation with an absent
  explanation is indistinguishable from a broken one.

**Verified live** by intercepting the POST rather than writing test data: 2 rows,
both `user_set`, `monthlyAmountInr: 8000`, nothing persisted.

## 77. "press Update to record ₹70,000 instead" — a stale message, and the desync behind it (2026-09-05)

The user asked what this line meant:

> *change it there · recorded as ₹80,000; press Update to record ₹70,000 instead*

**Wrong twice over.**

1. **It named an action that did not exist.** The "Record this month" button was
   removed as a duplicate of Save (§67), so there was no Update to press. A
   message that survived the removal of the thing it referred to.
2. **The comparison had stopped meaning anything.** It fired whenever the
   recorded amount differed from the pool — but since rule 67 those are
   deliberately different quantities: the recorded figure is the sum of the
   funds the user actually SET, the pool is the capacity typed at the top of the
   Horizon page. It therefore fired almost always, reporting a mismatch that was
   not one.

### The real fault underneath

The Goals page still treated the POOL as this month's contribution. So it showed
`Gap = pool − required` while the drift printed beside it was computed from the
RECORDED deviation — two figures describing the same thing from different
inputs, the §66 pattern again.

Fixed by making the recorded figure the single basis:
- **"Investing this month"** became **"Invested this month"** and reads
  `record.actualAmount`, with "Nothing saved yet this month" when there is none.
- `liveGap` measures against that, so the Gap and the "Short by …" banner
  beneath it now tie exactly (₹80,000 − ₹2,49,015 = −₹1,69,015, both places).
- The pool is still shown, as *"monthly capacity ₹70,000"* — context, not a
  rival contribution figure.
- The client-side horizon **projection was deleted**. It previewed what saving
  the pool would do; the pool is no longer what gets saved, so the preview would
  have forecast a contribution that will not happen. The horizon now moves when
  a month is actually saved.

Also fixed: `formatHorizon` rounds to whole months, so a plan seven days old
rendered "0 years served". Suppressed below one month.

**Lesson worth keeping:** when a control is removed, grep for prose that tells
the user to press it. Both faults here were copy that outlived its mechanism.

## 78. The month's total must come from the merge, not the submission (2026-09-05)

**User:** *"Invested this month is showing 20000 whereas the total investment is
100000 (80000+20000)."*

Same-day regression from §76. `saveMonth()` began posting
`monthlyAmountInr = sum(submitted rows)` — correct for a first save, wrong for
every one after it, because **a save is a MERGE**: a fund absent from the
submission is kept (§61). Saving ₹80,000 against one fund and then ₹20,000
against another left the month reading ₹20,000.

The rows were right the entire time. Only the header was wrong — and the header
is what `upsertMonthlyContribution()` records, so the deviation and the FIRE
drift were wrong with it while the per-fund detail looked perfect. A discrepancy
between a total and its own parts, in the one direction the user would notice.

**The rule this yields: only the side that performs a merge may total it.** The
client cannot know the merged set, so it must not be asked to sum it. The route
now computes `totalOf(finalRows)` inside the transaction and uses that single
figure for both the contribution record and the monthly record; the posted
`monthlyAmountInr` is still validated for shape (so an older client is not
rejected) but is no longer authoritative.

Stored data was repaired in place — header re-derived from the rows, and the
monthly record's `actualAmount` and `deviation` with it, since a corrected
record beside a stale deviation would have left the FIRE drift wrong. Verified
by re-reading (§72): ₹20,000 → ₹1,00,000, and the page now shows ₹1,00,000 with
the Gap tying exactly (−₹1,49,015).

## 79. The save merge extracted and tested (2026-09-05)

§78's bug — the month's total taken from the submission rather than the merged
set — was reachable only through a Firestore transaction, so the unit suite
could not see it. The merge is now `mergeContributionRows()` in
`contributions.ts`: **pure**, no I/O, with the ledger baseline supplied as a
`baselineFor(key)` callback so the route keeps the Firestore read and the
function keeps the arithmetic.

The route's `runTransaction` body shrank to the transaction concerns it should
have had all along — read, 409 guard, delegate, write. Every merge rule it used
to hold inline is now asserted:

| Test | Rule it pins |
|---|---|
| total from the merged set | ₹80,000 then ₹20,000 = **₹1,00,000**, and the total always equals its own rows (§78) |
| absence is not disposal | a fund missing from a submission survives with its figure (§61) |
| baselines captured once | a re-save keeps the ORIGINAL cost basis, so a month cannot reconcile against itself (§63) |
| reconciled amounts carry forward | spreading the incoming row would erase what reconciliation proved (§65) |
| stale deltas cleared | an untouched row loses `previousAmountInr`, or the last save's arrow reads as a fresh change (§64) |
| a no-op reports no change | so the caller does not bump the revision or reset reconciliation state |

**36 unit tests passing** (was 32). Verified the route still runs by exercising
the 409 path, which writes nothing: it returned `already_saved`, `rowCount: 2`,
`totalInr: 100000`.

**The general lesson:** when a rule is worth a 🔴 comment, it is worth a test —
and if it cannot be tested because it is welded to I/O, that is the argument for
extracting it, not a reason to leave it. Every rule in that list had already
cost something once.

## 80. Reconciling twice could swallow a real contribution (2026-09-05)

Found by the user asking a plain question — *"can I reconcile as many times as I
want in a month?"* — which turned out to have a worse answer than expected.

The preview (`GET`) writes nothing and is freely repeatable. The commit (`POST`)
was **not idempotent**: it re-based every row unconditionally, so a second run
moved each `baselineCostBasisInr` to today's cost basis even for rows with
nothing left to confirm.

    plan 10,000, basis 100,000  ->  lands (110,000)  ->  reconcile: matched,
                                     baseline re-based to 110,000
    another 5,000 lands (115,000)
    reconcile AGAIN: nothing outstanding, but baseline moves to 115,000
    raise the plan to 15,000  ->  115,000 - 115,000 = 0  ->  "no_movement"

The ₹5,000 genuinely went in and the app would have said it had not. A false
negative on real money, produced by an action the user is invited to repeat.

Fixed: a row whose `plannedInr <= 0` keeps its baseline — nothing to confirm
means nothing to measure from anew. Only rows that actually had something
outstanding are re-based, which is what the original 🔴 comment intended.

The test asserts both halves: the top-up is seen after a repeated reconcile,
AND that re-basing would have produced `no_movement` — so the regression is
documented by the shape of the bug, not just its absence.

**37 unit tests passing.** General rule: an operation a user may repeat must be
idempotent in its EFFECT, not merely safe to call.

## 81. Price movement split from new money (2026-09-05)

**User:** *"if my amount changes in holding after sync, that is increase or
decrease... for respective holding you are changing the colour right?"* — which
surfaced that the colour was answering the wrong question.

§75 compared total VALUE against the last daily mark. But value is
`units × price`, so it moves for two unrelated reasons: the fund gained or lost,
or the user bought or sold. Reporting one number meant **the first Holdings view
after a sync showed a ₹1,100 contribution as a ₹1,100 green gain** — misleading
in precisely the situation the number is most looked at, and not the question
the user asked (*"how much the funds are growing or decreasing"*).

`splitValueChange()` in `holdings.ts` — PURE, per §79's lesson, written before
any wiring — decomposes it exactly:

    price    = unitsBefore × (priceNow − priceBefore)
    newMoney = (unitsNow − unitsBefore) × priceNow
    sum      = valueNow − valueBefore          (algebraically exact)

Prices are DERIVED as `value ÷ units`, which is how `currentValue()` built the
value in the first place — storing a second copy would let the two disagree.
`newMoney` is taken as the REMAINDER so the parts always reconstruct the total
with no floating-point gap for the reader to notice.

Only **price movement is coloured**; money added or withdrawn is reported
beneath in a neutral tone as "+₹1,100 added", and the caption says so.

`ValueSnapshot.units` is the enabling field, and it is **optional on read**: the
2026-09-04 mark predates it, and a missing unit count read as 0 would report an
entire holding as newly bought. Rows fall back to showing NOTHING rather than
guessing, so the split begins from the first mark written after this change.

**41 unit tests passing.** Four cover this: a contribution is not a gain; price
movement alone (both directions); both at once with the sum invariant asserted
over arbitrary inputs including a redemption; and the degenerate edges (nothing
held before, nothing held now) never dividing by zero.

## 82. The split now knows what was already saved this month (2026-09-06)

**User:** *"On the horizon page, while recalculating, ensure that recent
investment made in that month is also taken into calculations."*

Both the India and US splits are cash-flow rebalancing: a fund's share comes
from how far BELOW its target the **ledger** says it sits. Between saving a plan
and the next INDmoney sync the ledger has not moved — so a fund the user had
just put ₹80,000 into still looked exactly as underweight, and Recalculate
suggested topping it up again. The arithmetic was right; it was answering with
information the user had already superseded.

`committedThisMonth()` (`contributions.ts`, PURE, tested first per §79) returns
the part of this month's saved record the ledger cannot yet see;
`buildLedgerPlans()` adds it to each holding's `valueInr` before splitting.

🔴 **Only the UNSEEN part is added.** Money that has already synced sits inside
`currentValue()`, and adding it again would count the same rupees twice — the
exact trap that made the FIRE requirement fall at double the true rate (§73).
Each row is measured against the `baselineCostBasisInr` captured at save time,
and anything an earlier reconciliation confirmed is excluded outright.

An unmeasurable row (no baseline, or absent from the ledger) is treated as NOT
yet visible. That errs toward showing the fund as already funded so new money
goes elsewhere — the safe direction, because the user has just told us they
invested it; the opposite assumption piles more into a fund they topped up.

The Firestore read is best-effort: a failure degrades to zero, which is also
what an untouched month genuinely looks like. The page states the adjustment,
since a correct computation with an absent explanation reads as a bug (§58).

**Deliberately NOT done:** the monthly amount is not reduced by what is already
saved. That field means "what I am allocating now", and shrinking it silently
would be a different decision from the one asked for — raised with the user
rather than assumed.

**45 unit tests passing** (4 new): unsynced money counts, synced money does not,
a partial arrival leaves only the remainder, reconciled amounts are excluded,
unmeasurable rows count, and a month with no record is zero rather than a crash.

## 83. Sleeve targets apply to the month, not the instalment (2026-09-06)

**User:** *"ensure while calculating the total investment after recalculating
always consider the amount already invested this month. However ensure that
sleeve percentage (80%, 20% here) is never changed due to this and it still
uses the same method for determining percentage as it is doing now."*

§82 fixed the fund-level weights but deliberately left the sleeve split alone.
That was the wrong half to stop at: the India/US percentages were still being
applied to the INSTALMENT rather than the month.

    Rs 1,00,000 already into India, now adding Rs 70,000 at 80/20
      splitting the new money 80/20  ->  month ends 94% India
      closing the gap to the target  ->  month ends exactly 80/20

`allocateAcrossSleeves()` (`manualSplit.ts`, PURE) measures the gap to where
each sleeve should END the month:

| Already invested | New money | Month ends |
|---|---|---|
| nothing | India 56,000 · US 14,000 | 80.0 / 20.0 |
| Rs 1,00,000 India | India 36,000 · US 34,000 | 80.0 / 20.0 |
| Rs 50,000 India + 10,000 US | India 54,000 · US 16,000 | 80.0 / 20.0 |
| Rs 2,00,000 India (over) | India 0 · US 20,000 | 90.9 / 9.1 |

🔴 **The percentages themselves are untouched.** They remain an input from the
valuation tilt; this only decides how new money reaches them. With nothing yet
invested it reproduces the previous plain split exactly — a test pins that
no-op case, because "the method for determining percentage is unchanged" is the
user's actual constraint and the easiest thing to break silently.

The last row is the honest limit: once a sleeve is past its share, new money
cannot un-invest anything, so the month simply cannot land on target. The
negative gap clamps to zero, the rest rescale, and the total placed still equals
exactly what was offered.

`planUsContribution` gained `sleeveOverrides` — re-deriving `monthly × t.etf`
inside would have thrown the calculation away and split at raw percentages
again. `committedThisMonth` gained `committedBySleeve`, which is the FULL
committed amount per sleeve (unlike `notYetInLedgerByKey`): sleeve targets are
about where the month ends up, and synced money still counts towards that.

**50 unit tests passing** (5 new): the month lands on target; the no-op case
reproduces the old split; a saturated sleeve takes nothing more; rupees sum
exactly across awkward amounts and edges; and three sleeves keep the US
ETF:stock ratio between themselves.

## 84. New INDmoney holdings reach the Horizon page — and unpriced ones say so (2026-09-06)

**User:** *"ensure if any new investment or holding comes in from INDmoney sync
from India and US market, it gets added in the horizon page automatically."*

Checked rather than assumed, and the plumbing was already right:
`import-indmoney` writes `form: 'SOA'` for Indian MFs and `'US'` for US rows —
exactly the forms `buildLedgerPlans()` accepts — and calls
`invalidateHoldingsLedger()`, so the next Horizon read is fresh rather than
waiting out the 30s memo. A new holding needs no extra step.

🔴 **The real gap was silent exclusion.** Both sleeves ended with
`.filter(valueInr > 0)`. That is correct arithmetic — a fund with no price
cannot be sized — but it removed the row leaving nothing behind. So a fund
freshly imported whose ISIN AMFI has not matched yet, or a US row INDmoney
returned no `unit_price` for, simply never appeared on the page: no row, no
exclusion, no reason. From the user's side that is indistinguishable from the
sync having failed, which is the §58 failure again and the exact thing this
request was about.

Unpriced rows now go to `indiaPlan.excluded` (already rendered as "held, but not
topped up") and `usPlan.warnings`, each naming which of three causes applies:

- imported with no unit count yet,
- no AMFI NAV matched this ISIN yet,
- INDmoney returned no price.

They are appended AFTER `planIndiaContribution()` runs, deliberately — its
`rows + excluded === holdings` count assertion (§58) would otherwise trip on
rows it was never given.

**50 unit tests passing**, lint clean. Not verified against a live sync: the
dev session expires on server restart, so the ledger path is covered by
reasoning and the route's own compile, not by an observed import.

## 85. The US duplication returned — and the earlier guard never covered it (2026-09-08)

**User:** *"why the US stocks are repeating in horizon and holding."*

All six US positions were duplicated again, four days after §72 cleaned up the
same symptom. The cause was NOT the same, and §72's fix could never have
prevented it.

**INDmoney changed `investment_code`.** Numeric until 2026-08-31, ticker from
2026-09-08:

| Written | Key | Units |
|---|---|---|
| Aug 31 | `US:118951` | 0.144586462 |
| Sep 8 13:14 | `US:VOO` | 0.1445864 |

Same position (units agree to ~1e-6 in all six pairs), but a different key, so
`mergeLedger()` created new rows rather than updating and the sleeve (~₹25,000)
was counted twice on both Holdings and the Horizon split.

🔴 **The guard recorded in §72 was on the wrong door.** `isValidHoldingKey()`
was tightened to require `US:<digits>` and written up as preventing recurrence —
but `import-indmoney` writes `` `US:${r.investmentCode}` `` and **never calls
it**. That guard only ever covered manual entry. The claim was stated more
broadly than was true, and this is what it cost.

### Cleanup, on the user's rule

*"Match from the holding page. If there is a change in price, that's the actual
one. Remove the other one."* — pair by the NAME shown on Holdings, keep the row
whose `lastPrice.asOf` is current, drop the stale twin. Two pairs needed a hand
alias, because INDmoney renders the same company two ways ("NVIDIA Corporation"
vs "... Common Stock"); units were the CHECK, never the identifier (rule 26).

**`acquiredWindow` was migrated off every dying row first.** INDmoney supplies
no acquisition dates (rule 47), so that manually-stated bound cannot be
re-derived — losing it would have silently disabled the exit evaluator for the
whole US sleeve. 12 rows → 6, verified by re-reading; all six keep their window.

### Prevention

The import now detects an incoming US row whose key is new while an existing US
row carries the same `schemeName`, and **refuses the write**, naming both codes
in `needsReview`. It deliberately does NOT auto-re-key: deciding two rows are
the same position is the coincidence-matching that has produced wrong answers
here before, and merging two genuinely different holdings is worse than
reporting a duplicate.

**The durable lesson:** a provider's identifier is not a stable key, and a
guard's scope must be verified against the path that actually writes — not
assumed from where the validator lives.

## 85.1 A new holding must not be caught by the re-key guard (2026-09-08)

**User:** *"in case new stocks comes in from indmoney, for example Meta, hope it
gets automatically added in holding and horizon page."*

A fair thing to check immediately after §85, where a guard turned out not to
cover the path it was written up as covering. So rather than assert it, the
check was made testable: the twin detection moved out of the import route into
`findRekeyedTwin()` in `holdings.ts` — PURE — and four cases are pinned:

| Case | Expected |
|---|---|
| Meta / Apple / VTI arriving new | **not blocked** — imports normally |
| `US:118951` arriving for a name held as `US:VOO` | caught (the §85 re-key) |
| `US:VOO` arriving for `US:VOO` | not blocked — that is an update |
| An Indian fund sharing a US row's name | not blocked — different sleeve |

The path a new holding takes needs no special handling: `import-indmoney`
writes it with `form: 'US'`, which is what `buildLedgerPlans()` accepts, and
calls `invalidateHoldingsLedger()` — so it reaches the Holdings page and the US
split on the next read (§84). If it arrives without a price it is REPORTED as
unpriced rather than silently dropped, also §84.

🔴 **The first run of the cross-sleeve test FAILED, and the fixture was wrong,
not the code** — the Indian fund had been built with `form: 'US'`, so the
function correctly matched it. Recorded because the instinct on a red test is to
suspect the code, and here that would have led to weakening a guard that was
behaving exactly as specified.

**53 unit tests passing.**

## 86. Hide-amounts toggle on Horizon, Goals and Holdings (2026-09-14)

**User** (with an INDmoney screenshot, eye icon circled): *"Add a toggle button
in horizon, goals and holding page so that no amount is displayed and only %
change is getting displayed."*

`src/components/investments/AmountPrivacy.tsx` is the single owner: `formatInr()`,
`MASK` (`•••••`), `useHideAmounts()` and `<HideAmountsToggle>`, placed beside
each page's title.

**It consolidated three copies first.** Each page defined an identical
module-level `inr()`. Adding the mask to each separately would have meant three
things to keep in step — the rule 58 pattern that has produced every desync in
this feature. The local copies were removed; each component now shadows `inr`
with a hidden-aware version, declared right after `useRouter()` and above every
early return. Lint confirmed no memoised callback captures it (still exactly the
five pre-existing warnings), so nothing can go stale when toggled.

What is masked: every `inr()` figure (including toasts), the two USD cells, and
the three Horizon amount inputs, which become `readOnly` with a masked
placeholder. What stays visible: all percentages — the point of the feature —
plus unit counts and data-entry form fields.

**Shared and persistent by design.** Hiding amounts on Holdings and then opening
Goals must not reveal them, which is exactly when the toggle is being relied on.
localStorage holds the preference (with an in-memory fallback when storage is
blocked, so the button never silently does nothing), and `useSyncExternalStore`
updates every mounted consumer and other open tabs together. The server
snapshot is "shown", so the first paint matches the server render.

**54 unit tests passing** (formatter output, and that the mask carries no digits).
**Not verified in a browser** — the dev session requires login, which could not
be established here.

## 87. Authentication bypass found and closed (2026-09-17)

An adversarial security audit of the whole app found one Critical chain. The
`dutta_session` cookie was plain JSON; `parseSessionCookie()` ran `JSON.parse`
and returned it if `name` and `role` were present. No HMAC, JWT or sealed
session existed anywhere (confirmed by grep across `src/`).

**The exploit, reproducible in devtools in seconds and requiring no account:**

    dutta_session={"name":"Admin","role":"admin","email":"admin@local"}

That yielded full System Admin — every document, Finance, Travel, the whole
portfolio, and the power to grant or revoke everyone else's access. Two sibling
defects compounded it:

1. `dutta_admin_session=true` — a constant string, not a secret — granted the
   sentinel on its own.
2. The sentinel test was `!parsed?.email`. An **absence**. So an admin MEMBER,
   deliberately scoped by Firestore, escalated to unrestricted System Admin by
   *deleting* their own session cookie while the boolean one survived. No
   forgery: the guard read missing evidence as maximum privilege.

🔴 **The lesson worth keeping: never grant privilege on the absence of a field.**
Absence is the one thing an attacker can always produce.

### The fix

`sessionSignature.ts` (HMAC-SHA256, constant-time compare) signs and verifies.
It imports NOTHING and uses Web Crypto only, because `proxy.ts` verifies the
same cookie on the Edge runtime where `firebase-admin` and `node:crypto` do not
exist — the proxy had been parsing unverified JSON too, so a forged cookie
rendered every gated page. Sentinel status became a positive `sentinel: true`
claim issued solely by `admin-login`; `verify-otp` and `test-login` never issue
it and all three retire the boolean cookie.

`SESSION_SECRET` fails CLOSED — missing or under 32 chars and every login is
refused, rather than degrading to the bypass. It must be set before deploy.

**System Admin is untouched** (rule 4): same username, same password source,
same exemptions, same exclusive grant right. Only the proof changed.

### Verified live, not just compiled

| Attempt | Result |
|---|---|
| Forged `dutta_session` → whoami / holdings | **401 / 403** |
| `dutta_admin_session=true` → whoami | **401** |
| No-email escalation cookie → holdings | **403** |
| Genuine `admin-login` | **200**, signed cookie, no legacy cookie |
| That session → whoami, holdings, goals, finance, `/investments` | **200** across the board |

**61 unit tests passing** (7 new), each pinning an attack: raw JSON rejected,
tampered payload rejected, wrong secret rejected, missing secret fails closed,
malformed input rejected without throwing, and a genuine sentinel round-tripping
with its privileges intact.

### Still open from the same audit (not yet fixed)

~~`Math.random()` for OTP generation~~ (fixed, §88), no rate limiting anywhere,
plaintext broker OAuth tokens at rest, ~~`ADMIN_USERNAME/PASSWORD` defaulting to
`Admin`/`Admin`~~ (fixed, §88), no audit log for privileged actions, no CSP header, and one Firebase project
serving both the working copy and production.

## 88. Secure sign-in codes and no default Admin password (2026-09-18)

Two findings from the §87 audit, fixed together because both are small and
both live beside the session primitives in `src/lib/sessionSignature.ts`
(extended rather than adding a file — rule 58; it still imports nothing, so
`admin-login` keeps its zero-Firebase dependency).

**OTP generation.** `send-otp` built codes with `Math.random()`, which is not a
CSPRNG — its state can be recovered from observed outputs, and a sign-in code
is precisely the value an attacker wants to predict. `generateOtp()` now uses
`crypto.getRandomValues` with rejection sampling (no modulo bias) and keeps the
same 100000–999999 range, so storage, email and verification are unchanged.

**Admin password fallback.** `admin-login` read `ADMIN_PASSWORD || 'Admin'`, so a
deployment that lost the variable accepted `Admin`/`Admin` for the one account
exempt from every restriction. `checkAdminCredentials()` returns
`not_configured` when the password is missing and the route answers **503**
("Admin sign-in is not configured…"), failing closed like `SESSION_SECRET`.
Both comparisons are constant-time and both always run. The **username keeps
its `'Admin'` default** — it is the System Admin's identity (rule 4), not a
secret. System Admin privileges are unchanged.

**Deploy consequence:** `ADMIN_PASSWORD` must be set in Vercel before this ships,
or Admin sign-in is refused. `.env.local.example` previously listed
`NEXT_PUBLIC_ADMIN_USERNAME/PASSWORD=Admin` — a stale name that would bundle the
password into browser JavaScript; it now shows server-only `ADMIN_USERNAME=Admin`
and an empty `ADMIN_PASSWORD=`. (`ci.yml` still sets the old `NEXT_PUBLIC_` pair
with a placeholder for the build only; nothing reads it.)

**Tests:** 66 passing (5 new) — missing password refuses even `Admin`/`Admin`;
configured password still signs in; the old default, wrong case, trailing
space, missing and non-string values are rejected; codes are always six digits
from 100000–999999 and spread across the range.
