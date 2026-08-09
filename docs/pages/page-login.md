# Page: Login (`/`)

## Route & File

- **URL**: `/`
- **Page file**: `src/app/page.tsx`
- **Uses AppShell**: No (standalone full-page layout)

## Purpose

OTP-based login for family members + hardcoded admin password login. Redirects to `/controller` on success.

## Dependencies

| Type | File/Module | Usage |
|------|-------------|-------|
| Context | `useAuth` (AuthContext) | `setAdminSession`, `user`, `loading` |
| Lib | `offlineSafeNavigate` | Redirect after login |
| 3rd Party | `react-hot-toast` | Success/error feedback |

## API Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/auth/send-otp` | POST | Sends 6-digit OTP to member's email |
| `/api/auth/verify-otp` | POST | Verifies OTP, sets session cookie, returns `{user, permissions}` |
| `/api/auth/admin-login` | POST | Password-based admin login, sets `dutta_admin_session` cookie |
| `/api/auth/session` | POST | Cookie sync (logout action) |
| `/api/auth/whoami` | GET | Session validation + permission refresh |

## Auth Flow

1. Member enters name → `send-otp` → email with 6-digit code
2. Enters code → `verify-otp` → server validates, creates session cookie `{role, email, personalAccess}`
3. Client calls `setAdminSession(session)` → persists to localStorage
4. Redirect to `/controller`

**Admin flow**: Password → `admin-login` → `dutta_admin_session=true` cookie + session cookie

## Key Implementation Details

- OTP stored in Firestore `otp_codes` collection with 5-minute TTL
- Session cookie: httpOnly, SameSite=Lax, 30-day default (configurable per-member)
- `personalAccess` boolean baked into cookie for fast proxy.ts checks
- System Admin sentinel: `dutta_admin_session=true` with no email or `admin@local`

## Server-side Files

- `src/lib/authGuard.ts` — Shared auth helpers for all API routes
- `src/lib/users.ts` — `UserRole` type, user lookup
- `src/lib/email.ts` — Email sending (OTP delivery)
- `src/lib/firebaseAdmin.ts` — Firebase Admin SDK init
