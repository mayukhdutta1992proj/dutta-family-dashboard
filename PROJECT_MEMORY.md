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
| Framework | Next.js 14.2.35 (App Router) | Free Vercel hosting, serverless API routes |
| Language | TypeScript | |
| Styling | Tailwind CSS | Navy `#1A2B4A` / Gold `#D4A94C` design system |
| Database | Google Cloud Firestore | Free tier; accessed **server-side only** via Firebase Admin SDK — the client SDK is never used, and Firestore rules block all direct client access |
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

- **Dependency upgrades** — Next.js and Firebase/Firebase Admin major-version upgrades remain paused mid-sequence (pdfjs-dist 3→6 and jsPDF 2→4 are both done — the latter closed a Critical-severity advisory). ~25 vulnerabilities remain (18 moderate, 7 high), all tied to the paused Next.js/Firebase upgrade. Plan when resumed: one package at a time, full Playwright suite before and after each.
- Production re-verification of Access Control permissions and OTP lockout (built and tested, not yet explicitly re-confirmed on live production by the family)
- A Google Cloud budget alert has not yet been set (free tier only, but worth doing as real traffic grows)

For the full, granular history of every change — including exact commit-level detail on features and bug fixes across every version — see the companion **Activity Report** (`Dutta_Dashboard_Activity_Report_v7.xlsx` or later), maintained alongside this document.

---

## 12. Lessons worth remembering

- **TypeScript inference on spread Firestore data is unreliable in map/filter chains** — `{...doc.data(), id: doc.id}` inside a `.map()` sometimes loses arbitrary fields to inference, causing "property does not exist" errors on fields that are genuinely there at runtime. Fix: explicit `: any` typing on the callback when this happens.
- **A page rename needs a manual delete of the old path** before extracting new code on top (see §10).
- **Any new admin-privileged capability needs to ask "does System Admin bypass this, and should it?"** explicitly — several bugs came from a bypass shortcut (`if (role === 'admin') return fullAccess`) that stopped being safe once admins could have a *stored* restriction (Personal access) that shortcut was skipping past entirely.
- **When simulating "offline" for testing, stopping the local dev server is not the same as no internet** — it makes the entire origin unreachable, including locally-served static assets that would work fine in a genuine offline scenario. Use DevTools' Network → Offline throttling instead, with the server left running.
- **When npm audit flags a client-side-only dependency, check whether the specific CVE is Node.js-build-specific before assuming full exposure** — jsPDF's Critical file-inclusion CVE only affected its Node.js build; this app's usage is entirely browser-side. Still worth upgrading, but useful context for prioritization.
- **After the jsPDF 2→4 upgrade, image loading needed `HTMLImageElement.decode()`, not just the `onload` event** — `onload` can fire before an image is *fully* decoded and safe to use in canvas/PDF operations in some cases; jsPDF v4's stricter internal image handling (added for its own DoS fixes) surfaced this as "The deferred DOM Node could not be resolved to a valid node." `decode()` is the stronger, MDN-recommended guarantee. See `src/lib/imageToPdf.ts`.
