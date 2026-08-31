# Page: Finance (`/finance`)

## Route & File

- **URL**: `/finance`
- **Page file**: `src/app/finance/page.tsx`
- **Uses AppShell**: Yes

## Purpose

50/30/20 budget tracker — income allocation, expense tracking, monthly breakdown. Admin + personal-access only.

## Dependencies

| Type | File/Module | Usage |
|------|-------------|-------|
| Component | `AppShell` | Navigation |
| Context | `useAuth`, `hasPersonalAccess` | Access gating |
| Lib | `firestore.ts` | `saveFinanceData`, `getFinanceData` |
| Lib | `offlineSafeNavigate` | Navigation |
| 3rd Party | `react-hot-toast` | Feedback |

## API Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/finance` | GET | Fetch finance data for current user |
| `/api/finance` | POST | Save/update finance data |

## Key Implementation Details

- 50/30/20 rule: Needs (50%), Wants (30%), Savings (20%) auto-calculated from income
- Monthly expense entries with category breakdown
- Data stored per-user in Firestore `finance_data` collection
- Client-side charting/visualization of budget vs actual
- Header carries an "📈 Investment Horizon" button linking to `/investments`
  (see `page-investments.md`). That page has identical access rules, so the button
  needs no separate gating.

## Access Control

- **Minimum access**: Admin role + Personal-access (`adminPersonalAccess: true`)
- **Proxy guard**: ADMIN_ONLY_ROUTES + PERSONAL_ONLY_ROUTES
- **API enforcement**: `isAuthenticatedRequest` + `isPersonalAccessRequest`
- **General members**: Cannot access regardless of permissions (admin-only route)
