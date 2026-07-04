// src/lib/authGuard.ts
// ─────────────────────────────────────────────────────────────────────────────
// Server-side auth helpers for API routes. Next.js middleware does NOT run on
// /api/* routes (see middleware.ts matcher), so every API route that touches
// sensitive data or actions must check the session cookie itself.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest } from 'next/server';

export function isAuthenticatedRequest(request: NextRequest): boolean {
  const sessionCookie = request.cookies.get('dutta_session');
  const adminCookie   = request.cookies.get('dutta_admin_session');
  return !!sessionCookie || !!adminCookie;
}

export function isAdminRequest(request: NextRequest): boolean {
  const adminCookie = request.cookies.get('dutta_admin_session');
  if (adminCookie?.value === 'true') return true;

  const sessionCookie = request.cookies.get('dutta_session');
  try {
    const parsed = JSON.parse(sessionCookie?.value || '{}');
    return parsed.role === 'admin';
  } catch {
    return false;
  }
}

// Returns the CURRENT request's authoritative identity, read straight from
// the session cookie. Never trust a name/role the client claims in a
// request body instead — browser-side JS state can go stale (e.g. a second
// tab still holding an old session), but the cookie sent with THIS exact
// request always reflects who is really making it right now.
export function getSessionUser(request: NextRequest): { name: string; role: string } | null {
  const sessionCookie = request.cookies.get('dutta_session');
  try {
    const parsed = JSON.parse(sessionCookie?.value || '{}');
    if (parsed.name && parsed.role) return { name: parsed.name, role: parsed.role };
  } catch {
    // fall through
  }
  return null;
}
