# Shared API Infrastructure

## Auth Guard (`src/lib/authGuard.ts`)

Server-side helpers used by every API route:

| Function | Purpose |
|----------|---------|
| `isAuthenticatedRequest(req)` | Checks session cookie validity |
| `isAdminRequest(req)` | Checks admin role |
| `isSystemAdminRequest(req)` | Checks hardcoded Admin sentinel |
| `isPersonalAccessRequest(req)` | Checks Personal-section access (admin + personalAccess) |
| `getSessionUser(req)` | Returns `{name, role, email}` from cookie |
| `getRequestPermissions(req)` | Loads full `MemberPermissions` from Firestore |

## Cron Routes

| Route | Purpose | Trigger |
|-------|---------|---------|
| `/api/cron/check-appointments` | Sends appointment reminders (24h before) | Scheduled |
| `/api/cron/check-expiring-docs` | Sends expiry reminders (30/15/5 days before) | Scheduled |

## Firebase Admin (`src/lib/firebaseAdmin.ts`)

- Initializes Admin SDK with service account credentials from env
- Exports `getAdminDb()` — returns Firestore instance
- Used by ALL API routes for database access

## Email System (`src/lib/email.ts`)

- Sends transactional emails (OTP, upload notifications, appointment confirmations, expiry reminders)
- Provider configured via env vars

## Google Drive (`src/lib/googleDrive.ts`, `src/lib/driveFolders.ts`)

- OAuth token management per drive account
- Multi-account support (auto-selects or admin-forced)
- Folder hierarchy: `DuttaFamilyDashboard/{section}/{category}/`
- `getDriveAccessToken(accountId)`, `getOrCreateFolder(token, name, parent)`

## Notification Helpers

- `src/lib/documentNotify.ts` — notifies family on new upload
- `src/lib/appointmentNotify.ts` — appointment confirmation emails

## Offline Navigation (`src/lib/offlineSafeNavigate.ts`)

- Wraps `router.push`/`router.replace` to handle offline gracefully
- Falls back to `window.location` if router navigation fails while offline

## Common API Route Pattern

```typescript
import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest, getSessionUser, getRequestPermissions } from '@/lib/authGuard';
import { getAdminDb } from '@/lib/firebaseAdmin';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  // ... business logic using getAdminDb()
}
```

## Environment Variables (Required)

| Variable | Purpose |
|----------|---------|
| `FIREBASE_*` | Firebase Admin SDK credentials |
| `GOOGLE_DRIVE_*` | Drive OAuth client credentials |
| `GEMINI_API_KEY` | Google Gemini API (travel AI only) |
| `EMAIL_*` | SMTP/email provider config |
| `ADMIN_USERNAME` | System Admin username (defaults to `Admin`) |
| `ADMIN_PASSWORD` | System Admin password — **required, no default**; missing ⇒ Admin sign-in refused (503) |
| `SESSION_SECRET` | HMAC key for the `dutta_session` cookie — **required, ≥32 chars**; missing ⇒ every sign-in refused |
| `NEXT_PUBLIC_*` | Client-side Firebase config (if any) |
