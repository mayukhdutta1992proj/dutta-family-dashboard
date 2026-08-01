# CLAUDE.md

Instructions for any AI agent (Claude Code or similar) working on this repository. Read this before making changes. For full architectural context, feature history, and the reasoning behind decisions, see `PROJECT_MEMORY.md` in this same directory — read it too before non-trivial work.

## What this is

Dutta Family Dashboard — a private multi-user family app (documents, shared travel savings, finance tracking). Next.js 14 + Firestore (server-only) + Google Drive + Gemini AI. Running cost is ₹0/month; keep it that way — don't introduce paid services without flagging it explicitly first.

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

10. **Before upgrading any dependency, check whether the specific advisory actually applies to how this app uses it** (client-side vs. server/Node.js build, which methods are actually called) before treating severity as the only signal — but still prefer upgrading when a fix is confirmed low-risk (check the package's own changelog/advisory for an explicit "no other breaking changes" note, as jsPDF's did).

## Before writing code

- Check `PROJECT_MEMORY.md` §4 (directory map) for where similar existing code lives — this app has consistent patterns (permission checks, folder resolution, offline caching) that should be reused, not reinvented per-feature.
- Check `PROJECT_MEMORY.md` §12 (lessons learned) for known gotchas — TypeScript/Firestore inference issues, dependency-upgrade quirks, and other traps already hit once — before debugging something that might be a repeat.

## Before finishing any change

- Run `npm run build` — this project has hit real TypeScript inference issues on Firestore spreads before; don't assume a change compiles.
- If Playwright tests exist for the area touched (`tests/e2e/`), run them.
- Update `PROJECT_MEMORY.md` if the change is architecturally significant (new data model field, new core rule, a bug worth remembering) — keep it current, not just this file.

## Deployment

Vercel auto-deploys on push to `main`. Full steps in `PROJECT_MEMORY.md` §10.
