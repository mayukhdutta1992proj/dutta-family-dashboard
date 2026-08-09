# Page: Home/Controller (`/controller`)

## Route & File

- **URL**: `/controller`
- **Page file**: `src/app/controller/page.tsx`
- **Uses AppShell**: Yes

## Purpose

Dashboard hub showing navigation cards to other pages + summary stats. Landing page after login.

## Dependencies

| Type | File/Module | Usage |
|------|-------------|-------|
| Component | `AppShell` | Navigation chrome |
| Context | `useAuth`, `hasPersonalAccess` | Role/access checks for card visibility |
| Lib | `offlineSafeNavigate` | Navigation |
| 3rd Party | `react-hot-toast` | Feedback messages |

## API Routes

None directly — pure navigation hub.

## Key Implementation Details

- Shows/hides nav cards based on role + `hasPersonalAccess(user)`
- Finance card: visible only to admin + personal-access
- Travel card: visible only to personal-access (any role)
- Members card: visible only to admin
- Media/Files card: always visible to authenticated users
- "Family Members" stat tile: only for personal-access users
- Handles `?reason=` query params from proxy.ts redirects (shows toast)

## Access Control

- **Minimum access**: Any authenticated user
- **Proxy guard**: Yes (PROTECTED_ROUTES)
- **Personal-access gating**: Cards conditionally visible, not the page itself
