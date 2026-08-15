# CLAUDE.md

Instructions for any AI agent (Claude Code or similar) working on this repository. Read this before making changes. For full architectural context, feature history, and the reasoning behind decisions, see `PROJECT_MEMORY.md` in this same directory — read it too before non-trivial work.

## What this is

Dutta Family Dashboard — a private multi-user family app (documents, shared travel savings, finance tracking). Next.js 16 (App Router, Turbopack) + Firestore (server-only) + Google Drive + Gemini AI. Running cost is ₹0/month; keep it that way — don't introduce paid services without flagging it explicitly first.

**Stable production URL:** `https://dutta-family-dashboard.vercel.app` — never reference or test against a deployment-hash URL.

## Non-negotiable rules for this codebase

1. **Never access Firestore from the client.** Every read/write goes through a Next.js API route using the Admin SDK (`src/lib/firebaseAdmin.ts`). This is load-bearing for the whole permission model — don't add a client-side Firestore call, even for something that seems read-only and harmless.

2. **Every route that returns or mutates a document must check section access, not just a generic permission level.** Use `canViewSection(role, permissions, doc.section)` from `src/lib/permissions.ts`. A generic "can this person delete documents" check is not sufficient — a real security gap existed here before and was closed; don't reopen it in a new route.

3. **Don't assume `role === 'admin'` means unrestricted access.** Admins can carry a stored restriction (`adminPersonalAccess: false` — a "Non-Personal admin"). Any new admin-gated capability must decide explicitly whether System Admin, all admins, or only Personal-access admins can use it — and implement that check via `getRequestPermissions()` / `canViewSection()`, not a bare role check. A bypass shortcut that skipped this exact lookup caused a real bug; don't reintroduce the pattern.

4. **The hardcoded System Admin (username `Admin`) has no Firestore record.** It's a code-level sentinel (`isSystemAdminSentinel` in `authGuard.ts`), exempt from every Firestore-based restriction, always. Don't try to look it up in `authorised_users`.

5. **Categories, Media/Files sections, and Drive accounts are all admin-manageable Firestore collections, not hardcoded values.** If you're tempted to hardcode a category or section name anywhere outside a migration script, don't — resolve it from `doc_categories` / `media_sections` instead, the way `getCategorySettings()` / `getSectionSettings()` in `src/lib/driveFolders.ts` already do.

6. **Google Drive folder creation must go through `getOrCreateFolder()`.** It searches before creating and resolves to the oldest match if duplicates exist. Don't call the Drive API's folder-create endpoint directly.

7. **If a file/page is renamed or deleted, say so explicitly** in any handoff to a human applying the change — a zip extracted on top of an existing folder only adds/overwrites, it never deletes. This has caused a real build failure before (stale `src/app/family/page.tsx` after a rename).

8. **The PDF viewer renders one page at a time onto a single reused canvas — don't "simplify" this back to rendering every page into its own permanent canvas.** iOS Safari has a real, hard cumulative canvas-memory limit (~224–384MB across everything alive on the page at once) that desktop browsers don't enforce; stacking all pages broke this silently on mobile only, and took real diagnostic effort to trace. See `PROJECT_MEMORY.md` §7 for the full sequence if this area needs touching again.

9. **The pdf.js worker must be served from `public/pdf.worker.min.mjs` (local), not an external CDN**, and it's explicitly cached via the Cache API in `src/lib/offlineCache.ts` — not left to implicit browser HTTP caching. Both were real, separate bugs. Don't revert either.

10. **Before upgrading any dependency, check whether the specific advisory actually applies to how this app uses it** (client-side vs. server/Node.js build, which methods are actually called) before treating severity as the only signal — but still prefer upgrading when a fix is confirmed low-risk (check the package's own changelog/advisory for an explicit "no other breaking changes" note, as jsPDF's did). Also check the package's `engines`/peer-dependency requirements against this project's actual Node version (CI and Vercel) before picking a target version — `firebase-admin` is deliberately capped at 13.x, not the true latest, because 14.x requires Node ≥22 and this project is on Node 20 (see `PROJECT_MEMORY.md` §11).

11. **This app runs on Next.js 16 with Turbopack, not webpack — a `webpack()` function in `next.config.js` is not read by a normal build.** Bundler-level fixes (like the `canvas` alias `pdfjs-dist` needs) must also be set under `turbopack.resolveAlias`, pointed at a stub module (see `empty-module.js`). Don't add a webpack-only fix and assume it applies.

12. **`next lint` doesn't exist in Next 16 — `npm run lint` runs `eslint .` directly**, using the flat config in `eslint.config.mjs` (required by ESLint 9, which `eslint-config-next` 16.x itself requires). `next build` also no longer runs ESLint as part of the build — a clean `npm run build` does **not** mean lint is clean; run `npm run lint` separately.

13. **The auth-gating file is `src/proxy.ts` (exporting a function named `proxy`), not `middleware.ts`.** Next 16 renamed the file convention; don't recreate `middleware.ts` — it won't run.

14. **`npm audit fix --force`'s suggested fix is not automatically correct — check what it's actually proposing before running it.** It has suggested downgrading `next` to 9.3.3 and `firebase-admin` to 10.3.0 to "fix" vulnerabilities that are nested transitive dependencies of the current versions, not real advisories against them. When a vulnerable package is pinned/capped inside another package's own dependency tree (e.g. `next@16.2.12` bundling `postcss@8.4.31`), the correct fix is a scoped `overrides` entry in `package.json` (e.g. `"overrides": { "next": { "postcss": "^8.5.6" } }` — a bare top-level override conflicts if the package is also a direct dependency), followed by a **full** `rm -rf node_modules package-lock.json && npm install` — a partial reinstall leaves the stale nested copy in place.

15. **This app does not use Firebase Auth, Firebase Storage, or Firebase Hosting — don't reintroduce config for any of them.** `storage.rules` and the `storage`/`hosting` keys in `firebase.json` were removed (2026-08-02) because they described a superseded architecture (Firebase Auth-gated Storage rules with hardcoded family emails; Hosting pointed at `.next`). The real setup: auth is custom OTP (rule 4 above), file storage is Google Drive API (`src/lib/driveFolders.ts`, `src/lib/googleDrive.ts`), and hosting is Vercel. `firebase.json` should only ever contain `firestore` config.

16. **Firestore config lives in `firebase/`, not the project root.** `firestore.rules` and `firestore.indexes.json` moved to `firebase/firestore.rules` / `firebase/firestore.indexes.json` (2026-08-02); `firebase.json`'s paths were updated to match. Don't recreate copies at the root.

17. **This project uses a 2-step delivery model — don't touch `D:\Family-Final\dutta-dashboard` for routine work.** All fixes, redos, trials, and testing happen in the working copy (`C:\Users\Mayuk\Downloads\New folder\dutta-dashboard`, not a git repo). Only move changes to `D:\Family-Final\dutta-dashboard` (the real git repo / Vercel deploy source) once they're prod-ready and the user explicitly confirms — log every such move as a numbered entry in `TRANSPORT_LOG.md`. See `PROJECT_MEMORY.md` §10.

18. **`public/sw.js` (the app-shell offline-relaunch service worker) must never intercept Next.js's internal RSC fetches.** Client-side navigation re-fetches the same page URL with different headers requesting an RSC payload, not full HTML — matching same-origin GETs by URL alone (instead of `request.mode === 'navigate'` specifically) catches those too and silently corrupts client-side routing, breaking *normal online navigation*, not just the offline case. Keep interception scoped to real navigations + `/_next/static/*` only. See `PROJECT_MEMORY.md` §12.

19. **Finance and Travel are restricted to Personal-access identities, not just "any admin."** `hasPersonalAccess(role, permissions)` in `src/lib/permissions.ts` (server) and its client counterpart in `src/contexts/AuthContext.tsx` are the single source of truth — a "Non-Personal admin" (rule 3) and a general member without `'personal'` in `sectionAccess` both lose these two pages entirely (nav hidden, direct URL redirected, API 403), while System Admin is always exempt. Enforced at three independent layers that must all stay in sync if this rule changes: `src/proxy.ts` (fast-path redirect, reads a `personalAccess` field baked into the `dutta_session` cookie at login — see rule 20), the page-level `useEffect` guards in `finance/page.tsx`/`travel/page.tsx`, and `isPersonalAccessRequest()` in `authGuard.ts` (the real enforcement, checked by every Finance/Travel API route). See `PROJECT_MEMORY.md` §13. **`AppShell.tsx`'s nav bar is NOT the only UI surface that lists these pages** — `controller/page.tsx` has its own independent `CARDS` grid and its own "Family Members" stat tile, both of which were missed in the first pass and had to be fixed separately (a real Non-Personal admin still saw the Finance/Travel cards in production after the nav bar was already fixed). When gating a page/feature client-side, grep for every place that concept is expressed, not just the nav — don't assume one component is the only list.

20. **The `dutta_session` cookie's `personalAccess` field is a UX fast-path only, not a security boundary — it goes stale between logins, same as the cookie's `role` field always has.** It's set once at login time (`verify-otp`/`admin-login`/`test-login` routes) and refreshed opportunistically by the client on every successful `whoami` poll (mirrored onto `SessionUser.personalAccess`, which IS persisted to `localStorage` — unlike the separate `permissions` object, which is not, and stays `null` through an offline cold launch). Don't use this cookie field, or `SessionUser.personalAccess`, as the actual enforcement point for anything new — always call `isPersonalAccessRequest()` (server) for real enforcement.

21. **Never add a test-only auth bypass without triple fail-closed gating.** `src/app/api/auth/test-login/route.ts` (skips the real OTP challenge for Playwright specs that aren't testing login itself) requires ALL of: `TEST_LOGIN_SECRET` env var set (no default, ever), `NODE_ENV !== 'production'`, AND a matching `X-Test-Login-Secret` header — missing any one of these makes the route 404. `TEST_LOGIN_SECRET` must only ever be set in `.env.test`, never in `.env.local` or a real Vercel deployment's env vars. If touching this route, preserve all three checks — don't simplify "for convenience."

22. **Google Drive folder resolution (`getOrCreateFolder()` in `src/lib/driveFolders.ts`) has two independent failure modes that both look like "duplicate folders" from the outside — check both, don't assume it's just a timing race.** (a) The Drive search query must escape single quotes/backslashes in folder names (`escapeDriveQueryValue()`) — an unescaped apostrophe in a user-typed name (e.g. "Mayukh's documents") silently breaks the search on every call, not just under concurrency. (b) Two genuinely concurrent requests resolving the same brand-new folder are coordinated via a Firestore-transaction-based lock (`drive_folder_locks` collection, self-populating) — don't bypass `getOrCreateFolder()`/`cleanupEmptyFolderChain()` with a direct Drive API call anywhere new, or both protections are lost. The folder hierarchy order is `Section → Category → Subfolder → file` (category is the outer/organizing level, subfolder a further breakdown inside it) — don't build a new upload path with subfolder wrapping category. Empty-folder cleanup (`cleanupEmptyFolderChain()`) is deliberately bounded (max 2 levels when a subfolder was involved, 1 otherwise) and must NEVER be allowed to walk as far as the section folder — sections are persistent structure, not ephemeral like categories/subfolders. See `PROJECT_MEMORY.md` §15 for the full incident writeup.

## Before writing code

- Check `PROJECT_MEMORY.md` §4 (directory map) for where similar existing code lives — this app has consistent patterns (permission checks, folder resolution, offline caching) that should be reused, not reinvented per-feature.
- Check `PROJECT_MEMORY.md` §12 (lessons learned) for known gotchas — TypeScript/Firestore inference issues, dependency-upgrade quirks, and other traps already hit once — before debugging something that might be a repeat.

## Before finishing any change

- Run `npm run build` — this project has hit real TypeScript inference issues on Firestore spreads before; don't assume a change compiles.
- Run `npm run lint` separately — it is not part of `npm run build` on Next 16 (see rule 12).
- If Playwright tests exist for the area touched (`tests/e2e/`), run them. Note: the suite is not safely repeatable back-to-back against the real Firebase project without clearing OTP lockout state first (see `PROJECT_MEMORY.md` §12).
- **For any NEW spec (or new test cases in an existing spec) that is not specifically testing the login/OTP flow itself, use `loginBypassingOtp()` from `tests/fixtures/test-users.ts` with the `TEST_BYPASS_GENERAL_EMAIL`/`TEST_BYPASS_ADMIN_EMAIL` accounts, not `loginAsTestUser()`.** Only `auth.spec.ts` itself should use the real OTP flow. This is what keeps unrelated specs from being cascade-failed by `auth.spec.ts`'s own deliberate "3 wrong OTP codes locks further attempts" test locking the real test accounts out mid-suite — see `PROJECT_MEMORY.md` §13 for the incident this was built to prevent.
- Update `PROJECT_MEMORY.md` if the change is architecturally significant (new data model field, new core rule, a bug worth remembering) — keep it current, not just this file.

## Deployment

Vercel auto-deploys on push to `main`. Full steps in `PROJECT_MEMORY.md` §10.

## Page Object Model (POM) — Context Documents

For feature work on a specific page, read the relevant context doc from `docs/pages/` instead of the entire codebase. Each doc lists that page's exact dependencies, API routes, data models, and access rules — everything needed to work on it in a focused context window.

```
docs/
├── architecture/
│   └── project-architecture.md   # Master architecture (read first, always)
├── pages/
│   ├── page-login.md             # Login page (/) 
│   ├── page-home.md              # Controller/Home (/controller)
│   ├── page-media.md             # Media/Files (/media-files) — most complex
│   ├── page-finance.md           # Finance (/finance)
│   ├── page-travel.md            # Travel (/travel)
│   └── page-members.md           # Members/Access Control (/members)
└── shared/
    └── shared-api.md             # Auth guard, cron, email, Drive helpers
```

**Workflow**: When asked to work on a specific page, read `docs/architecture/project-architecture.md` + the relevant `docs/pages/page-<name>.md`. This gives full context in ~2-3KB instead of needing to read thousands of lines of source.
