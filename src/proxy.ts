// src/proxy.ts
// DEF-002 FIX: Server-side route guard for /finance
// Runs before page render — cannot be bypassed by direct URL.
// Reads session cookie set by /api/auth/session after login.
// Renamed from middleware.ts -> proxy.ts for Next.js 16 (the "middleware"
// file convention is deprecated in favor of "proxy"); behavior unchanged.

import { NextRequest, NextResponse } from 'next/server';
import { verifySession, type SessionClaims } from '@/lib/sessionSignature';

const ADMIN_ONLY_ROUTES     = ['/finance', '/members'];
// Personal-access-only pages: restricted to any identity (admin or
// general member) that has Personal-section access, per the
// hasPersonalAccess() rule in src/lib/permissions.ts. /finance is both
// admin-only AND personal-only; /travel is personal-only regardless of
// role. System Admin (the hardcoded sentinel) is always exempt — see
// below.
const PERSONAL_ONLY_ROUTES  = ['/finance', '/travel'];
// Investment Horizon: its own explicitly-granted capability, NOT implied by
// being an admin or by Personal access. Only the System Admin can grant it
// (see the members route); everyone else starts locked out.
const INVESTMENTS_ROUTES    = ['/investments'];
const PROTECTED_ROUTES      = ['/controller', '/finance', '/media-files', '/travel', '/members', '/investments'];


/**
 * Path matching by SEGMENT, not by prefix.
 *
 * 🔴 `pathname.startsWith('/investments')` also matches `/investments-public`
 * or `/investmentsomething` — a route that merely begins with the same letters
 * inherits another route's access rules. It fails closed here, so the bug is a
 * false denial rather than a leak, but the reverse mistake in a future list
 * (a public prefix shadowing a protected one) would leak. Match the whole
 * segment and the class of bug disappears.
 */
function matchesRoute(pathname: string, routes: string[]): boolean {
  return routes.some((r) => pathname === r || pathname.startsWith(r + '/'));
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // 🔴 VERIFIED HERE TOO, not merely parsed. This ran `JSON.parse` on the raw
  // cookie, so a forged one walked past the redirect and rendered every gated
  // page (the API layer still refused, but the page shell and its shape leaked).
  // `verifySession` is Web Crypto only, so it runs on the Edge runtime — which
  // is why it lives in its own module and not in authGuard.ts (firebase-admin).
  const sessionPayload: Partial<SessionClaims> =
    (await verifySession(request.cookies.get('dutta_session')?.value)) ?? {};

  const isAuthenticated = !!sessionPayload.role;

  const isAdmin = sessionPayload.role === 'admin';

  // The hardcoded System Admin sentinel is exempt from every Firestore-based
  // restriction, always (CLAUDE.md rule 4). Its privileges are unchanged; only
  // the proof is — a positive signed `sentinel` claim rather than a missing
  // email, which anyone could produce by deleting a field.
  const isSystemAdminSentinel = sessionPayload.sentinel === true;

  // This is a fast-path UX optimization only, not the real security
  // boundary — it goes stale between logins (same tradeoff `role` already
  // has today) since it's only recomputed at login time (verify-otp /
  // admin-login). Real, live-refreshed enforcement lives server-side in
  // isPersonalAccessRequest() (authGuard.ts), which every relevant API
  // route also checks. A missing/undefined field (e.g. a session cookie
  // issued before this feature existed) fails CLOSED, not open.
  const hasPersonalAccess = isSystemAdminSentinel || sessionPayload.personalAccess === true;
  // The sentinel is exempt from every Firestore-based restriction, always
  // (rule 4) — it has no stored record for a grant to live in.
  const hasInvestmentsAccess = isSystemAdminSentinel || sessionPayload.investmentsAccess === true;

  // Redirect unauthenticated users to login
  if (matchesRoute(pathname, PROTECTED_ROUTES) && !isAuthenticated) {
    const url = request.nextUrl.clone();
    url.pathname = '/';
    url.searchParams.set('reason', 'unauthenticated');
    return NextResponse.redirect(url);
  }

  // DEF-002: Block non-admin access to /finance
  if (matchesRoute(pathname, ADMIN_ONLY_ROUTES) && !isAdmin) {
    const url = request.nextUrl.clone();
    url.pathname = '/controller';
    url.searchParams.set('reason', 'unauthorized');
    return NextResponse.redirect(url);
  }

  // Block non-Personal-access identities (admin or general member) from
  // Finance and Travel.
  if (matchesRoute(pathname, PERSONAL_ONLY_ROUTES) && !hasPersonalAccess) {
    const url = request.nextUrl.clone();
    url.pathname = '/controller';
    url.searchParams.set('reason', 'restricted');
    return NextResponse.redirect(url);
  }

  // Investment Horizon. Same fast-path caveat as personalAccess (rule 20):
  // this cookie field goes stale between logins, so it is a UX redirect only —
  // `isInvestmentsAccessRequest()` in authGuard is the real enforcement, and
  // every /api/investments route calls it.
  if (matchesRoute(pathname, INVESTMENTS_ROUTES) && !hasInvestmentsAccess) {
    const url = request.nextUrl.clone();
    url.pathname = '/controller';
    url.searchParams.set('reason', 'restricted');
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico|icons|manifest.json).*)'],
};
