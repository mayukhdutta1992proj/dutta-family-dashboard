# Page: Members/Access Control (`/members`)

## Route & File

- **URL**: `/members`
- **Page file**: `src/app/members/page.tsx`
- **Uses AppShell**: Yes

## Purpose

Admin panel for managing family members: add/remove members, configure per-member permissions (doc access level, section access, AI chat access), force logout, session duration control.

## Dependencies

| Type | File/Module | Usage |
|------|-------------|-------|
| Component | `AppShell` | Navigation |
| Context | `useAuth` | Role check |
| 3rd Party | `react-hot-toast` | Feedback |

## API Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/admin/members` | GET | List all members + their permissions |
| `/api/admin/members` | POST | Add/update member (name, email, role, permissions) |
| `/api/admin/members` | DELETE | Remove member |
| `/api/admin/media-sections` | GET | List available sections (for section-access checkboxes) |

## Data Model: Firestore `authorised_users`

```typescript
{
  name: string;
  email: string;
  role: 'admin' | 'general';
  permissions: {
    docAccess: 'view' | 'edit' | 'full';
    travelAiChat: boolean;
    sectionAccess: string[];
    adminPersonalAccess: boolean;
  };
  sessionDuration?: number;    // days (default 30)
  forceLogout?: boolean;
  createdAt: Timestamp;
}
```

## Key Implementation Details

- Lists all members from `authorised_users` collection
- Per-member permission editing (doc access level, section checkboxes, AI toggle)
- For admin members: `adminPersonalAccess` toggle (Personal section access)
- Force logout: sets `forceLogout: true`, caught by next `whoami` poll
- Session duration: configurable per-member (default 30 days)
- Add new member: name + email + role + initial permissions
- Remove member: deletes from `authorised_users` (their session still valid until next `whoami` check catches it)

## Access Control

- **Minimum access**: Admin role only
- **Proxy guard**: ADMIN_ONLY_ROUTES
- **System Admin**: can change other admins' `adminPersonalAccess`; regular admins cannot
