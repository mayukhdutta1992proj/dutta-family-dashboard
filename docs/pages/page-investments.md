# Page: Investment Horizon Advisor (`/investments`)

## Route & File

- **URL**: `/investments`
- **Page file**: `src/app/investments/page.tsx`
- **Uses AppShell**: Yes
- **Entry point**: "📈 Investment Horizon" button in the `/finance` page header

## Purpose

Decision-support for the monthly investment contribution — market outlook by horizon,
valuation signals scored against each market's own history, and a computed split of
this month's contribution across buckets. Admin + personal-access only.

> **Standing guardrail:** this page **suggests and records only — it never transacts.**
> There is no order, trade, transfer or payment path anywhere in the feature, no stored
> broker credential, and no outbound broker call. Every real investment is placed
> manually by the user in INDmoney/Groww; records flow back into the app afterwards.
> Any future change that adds a transaction path violates this rule.

## Dependencies

| Type | File/Module | Usage |
|------|-------------|-------|
| Component | `AppShell` | Navigation |
| Context | `useAuth`, `hasPersonalAccess` | Access gating |
| Lib | `offlineSafeNavigate` | Navigation (offline-safe) |
| 3rd Party | `react-hot-toast` | Feedback |
| 3rd Party | `recharts` (^2.12.7, already installed) | Charting — planned |

## API Routes

All gated by `isAdminRequest` + `isPersonalAccessRequest`.

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/investments/indmoney/authorize` | GET | Starts INDmoney OAuth (PKCE); sets 10-min httpOnly flow cookie |
| `/api/investments/indmoney/callback` | GET | State check, code exchange, persist; redirects with a status flag only |
| `/api/investments/indmoney/status` | GET/DELETE | Connection state (never the token) / revoke + clear |
| `/api/investments/us-allocation` | GET | This month's US plan from live holdings |
| `/api/investments/goals` | GET/POST/DELETE | Life goals + FIRE corpus; custom goals CRUD |

Planned: `/api/investments/outlook`, `/api/investments/holdings`, `/api/investments/import`.

## Sub-page: `/investments/goals`

Life goals + FIRE corpus. Reached by one button on `/investments` (same relationship
`/investments` has to `/finance`) — no separate nav entry, no proxy.ts change needed
(`startsWith('/investments')` already covers it). Same dark visual language, same
three-layer gating. See `src/lib/investments/goals.ts` for the calculation library and
PROJECT_MEMORY.md §20-21 for the FIRE-corpus correction, the glide-path mechanism, and a
real Firestore transport bug (`preferRest: true` fix in `firebaseAdmin.ts`) found while
building this page — that fix benefits every route in the app, not just this one.

**No order, trade, transfer or payment route exists or may be added.**

## Visual Language — deliberately different

This page does **not** use the app's standard white-card-on-grey treatment. It renders as a
dark institutional slab (`bg-navy-900`): hairline rules instead of `shadow-card`, `tabular-nums`
so figure columns align, uppercase micro-labels at `tracking-[0.18em]`, and `gold-400` reserved
for the single primary figure. The intent is a research terminal rather than a household
dashboard — the content is a financial statement and should read as one. **Keep it visually
distinct if this page is restyled.**

## The 25% US sleeve

Set by the user on 2026-08-28, replacing an earlier 21% (5% stocks + 16% ETF):

| Sleeve | Share of the monthly contribution |
|---|---|
| US ETFs | 15% |
| US individual stocks | 10% |
| **US total** | **25%** |
| India (not allocated by this module) | 75% |

Defined once as `US_TARGET` in `src/lib/investments/usAllocation.ts` — not hardcoded at call
sites, so the tilt engine can modulate it later. Both sleeves prefer **existing** holdings.

**Method: cash-flow rebalancing.** Money goes to whichever holdings sit furthest below their
target weight, so the book drifts toward target using new money only. Nothing is ever sold —
that preserves the US 24-month LTCG clock (the sleeve began Aug 2026, so it is build-only until
~Aug 2028) and avoids the rebalancing drag in `PROJECT_MEMORY.md`. With no explicit targets,
current weights ARE the target, making the default weight-preserving rather than opinionated.

## Key Implementation Details

- **Never guesses a figure.** No holdings → a "Connect INDmoney" prompt, not sample rows.
  No USD/INR rate → the USD column shows an em-dash rather than an estimated conversion.
  Unreadable holdings are excluded and counted in a warning.
- The monthly amount is **entered manually** and never assumed or carried forward.
- Planned sections still to come: portfolio position · valuation signal · holdings & history.
- Outputs are always **estimate ranges, never point values**, with confidence graded
  by horizon (10yr high → 1yr no directional output).
- Standing disclaimer renders on the page itself, not behind a tooltip.

## Access Control

Identical to `/finance` — an identity that can see Finance can see this page, which is
why the entry-point button needs no separate gating.

- **Minimum access**: Admin role + Personal-access (`adminPersonalAccess: true`)
- **Proxy guard**: `ADMIN_ONLY_ROUTES` + `PERSONAL_ONLY_ROUTES` + `PROTECTED_ROUTES`
  (all three in `src/proxy.ts`)
- **Page guard**: `useEffect` checking `!user` → `user.role !== 'admin'` → `!hasPersonalAccess(user)`
- **API enforcement**: `isAuthenticatedRequest` + `isPersonalAccessRequest` (the real boundary)
- **General members**: Cannot access regardless of permissions (admin-only route)

## Not Surfaced In

Deliberately **not** added to `AppShell` nav or the `/controller` CARDS grid — reached
only from the Finance page. If it is ever promoted to a top-level page, both of those
surfaces must be updated together (CLAUDE.md rule 19).
