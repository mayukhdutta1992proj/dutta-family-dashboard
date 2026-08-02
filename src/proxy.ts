// src/proxy.ts
// DEF-002 FIX: Server-side route guard for /finance
// Runs before page render — cannot be bypassed by direct URL.
// Reads session cookie set by /api/auth/session after login.
// Renamed from middleware.ts -> proxy.ts for Next.js 16 (the "middleware"
// file convention is deprecated in favor of "proxy"); behavior unchanged.

import { NextRequest, NextResponse } from 'next/server';

const ADMIN_ONLY_ROUTES  = ['/finance', '/members'];
const PROTECTED_ROUTES   = ['/controller', '/finance', '/media-files', '/travel', '/members'];

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  const sessionCookie = request.cookies.get('dutta_session');
  const adminCookie   = request.cookies.get('dutta_admin_session');

  const isAuthenticated = !!sessionCookie || !!adminCookie;
  const isAdmin = adminCookie?.value === 'true' || (() => {
    try {
      return JSON.parse(sessionCookie?.value || '{}').role === 'admin';
    } catch { return false; }
  })();

  // Redirect unauthenticated users to login
  if (PROTECTED_ROUTES.some(r => pathname.startsWith(r)) && !isAuthenticated) {
    const url = request.nextUrl.clone();
    url.pathname = '/';
    url.searchParams.set('reason', 'unauthenticated');
    return NextResponse.redirect(url);
  }

  // DEF-002: Block non-admin access to /finance
  if (ADMIN_ONLY_ROUTES.some(r => pathname.startsWith(r)) && !isAdmin) {
    const url = request.nextUrl.clone();
    url.pathname = '/controller';
    url.searchParams.set('reason', 'unauthorized');
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico|icons|manifest.json).*)'],
};
