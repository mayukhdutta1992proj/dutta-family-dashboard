---
description: Master architecture reference for Dutta Family Dashboard. Read this first before making any changes.
---

# Dutta Family Dashboard — Project Architecture

## Overview

A private family management PWA (Next.js 16 + Turbopack) with 5 authenticated pages: Home, Media/Files, Finance, Travel, Members. Designed for 40-50 users, offline-capable, mobile-first (navy/gold design system).

## Tech Stack

- **Framework**: Next.js 16.2.12 (Turbopack), App Router
- **Language**: TypeScript (strict)
- **Styling**: Tailwind CSS (custom navy-700/gold-400 palette, font-display/font-body classes)
- **Auth**: Custom OTP + admin-password system (NOT Firebase Auth)
- **Database**: Cloud Firestore (via Admin SDK in API routes only)
- **Storage**: Google Drive (multi-account OAuth, chunked resumable uploads)
- **AI**: Google Gemini 2.5 Flash (travel assistant only, no document content sent)
- **Offline**: Service worker + Cache API for admin-flagged documents
- **Email**: Custom email notifications (appointments, expiry reminders)
- **PDF**: pdfjs-dist (text extraction, in-app viewer)

## Folder Structure

```
src/
├── app/
│   ├── layout.tsx              # Root: AuthProvider → VideoUploadProvider → Toaster
│   ├── page.tsx                # Login (/)
│   ├── controller/page.tsx     # Home (/controller)
│   ├── finance/page.tsx        # Finance (/finance)
│   ├── media-files/page.tsx    # Media/Files (/media-files)
│   ├── travel/page.tsx         # Travel (/travel)
│   ├── members/page.tsx        # Members (/members)
│   └── api/                    # Server-side API routes (all use Admin SDK)
├── components/
│   ├── layout/AppShell.tsx     # Shared nav chrome (header + mobile tabs)
│   ├── family/ImageEditor.tsx  # Image crop/rotate (media-files)
│   └── media/DocumentViewerModal.tsx  # In-app PDF/image viewer
├── contexts/
│   ├── AuthContext.tsx         # Session, permissions, offline auth
│   └── VideoUploadContext.tsx  # Resumable upload state across navigation
├── lib/                        # Shared utilities (see below)
└── proxy.ts                    # Server-side route guard (middleware)
```

## Authentication & Authorization (3-Layer)

1. **proxy.ts** (server middleware) — fast cookie check, redirects unauthorized
2. **API routes** — `authGuard.ts` helpers: `isAuthenticatedRequest`, `isPersonalAccessRequest`, `isAdminRequest`, `isSystemAdminRequest`, `getRequestPermissions`, `getSessionUser`
3. **Client-side** — `useAuth()` hook, `hasPersonalAccess(user)` for UI gating

**Session flow**: Login → httpOnly cookie (`dutta_session`/`dutta_admin_session`) + localStorage mirror → `/api/auth/whoami` poll every 60s → immediate re-check on `online`/`focus` events

**Roles**: `admin` (full access, except Personal section requires `adminPersonalAccess`), `general` (section-gated via `sectionAccess[]`)

## Permission System (`src/lib/permissions.ts`)

```typescript
interface MemberPermissions {
  docAccess: 'view' | 'edit' | 'full';
  travelAiChat: boolean;
  sectionAccess: string[];         // Media/Files sections this member sees
  adminPersonalAccess: boolean;    // Admin-only: Personal section access
}
```

Key helpers: `canViewSection(role, perms, section)`, `hasPersonalAccess(role, perms)`, `effectivePermissions(role, stored)`

## Data Access Pattern

**All Firestore operations go through server-side API routes** (Admin SDK). Client-side `src/lib/firestore.ts` polls endpoints every 8s for near-real-time updates, mirrors to `localStorage` for offline fallback.

## Offline Strategy

- Service worker (`public/sw.js`) caches app shell for cold-launch offline
- `src/lib/offlineCache.ts` uses Cache API for admin-flagged document bytes
- `localStorage` persists session + last-fetched doc list
- Max 20MB per cached doc; video excluded

## Design System Conventions

- **Colors**: `navy-700` (primary dark), `gold-400` (accent), `navy-50` (light bg)
- **Typography**: `font-display` (headings, bold), `font-body` (text, Inter)
- **Cards**: `rounded-2xl shadow-card border border-gray-100`
- **Buttons**: `rounded-xl`, navy bg + white text (primary), navy-50 + navy-700 (secondary)
- **Toasts**: `react-hot-toast`, top-center, navy background

## Key Rules for Development

1. **Never import Firebase client SDK for data writes** — always go through API routes
2. **System Admin sentinel** (hardcoded "Admin" account, `admin@local`) bypasses all Firestore-based restrictions
3. **Personal section** gates Finance + Travel — both proxy.ts AND API routes enforce this
4. **Offline mode must not break** — any change touching data access must consider the localStorage fallback path
5. **Section filtering is server-side** — `/api/family-docs` GET filters every doc through `canViewSection` before returning
6. **No document content to external AI** — Gemini only receives query text + member names, never doc content/fields

## Page Object Model (POM) — Context Documents

Each page has its own context document at `docs/pages/page-<name>.md`. When working on a specific page, read only that page's context doc + this architecture file. This keeps the context window minimal.

| Page | Context Doc | Route |
|------|-------------|-------|
| Login | `docs/pages/page-login.md` | `/` |
| Home | `docs/pages/page-home.md` | `/controller` |
| Media/Files | `docs/pages/page-media.md` | `/media-files` |
| Finance | `docs/pages/page-finance.md` | `/finance` |
| Travel | `docs/pages/page-travel.md` | `/travel` |
| Members | `docs/pages/page-members.md` | `/members` |
| Shared APIs | `docs/shared/shared-api.md` | `/api/auth/*`, `/api/cron/*` |
