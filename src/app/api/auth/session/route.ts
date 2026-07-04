// src/app/api/auth/session/route.ts
// Sets/clears a session cookie so the middleware can enforce route guards server-side.
// Called from AuthContext after successful Firebase or Admin login.

import { NextRequest, NextResponse } from 'next/server';

const SESSION_COOKIE = 'dutta_session';
const ADMIN_COOKIE   = 'dutta_admin_session';
const MAX_AGE        = 60 * 60 * 24 * 7; // 7 days

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action, role, name } = body;

    const res = NextResponse.json({ ok: true });
    const cookieOpts = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax' as const,
      path: '/',
      maxAge: MAX_AGE,
    };

    if (action === 'login') {
      // Store minimal session info in cookie
      res.cookies.set(SESSION_COOKIE, JSON.stringify({ role, name }), cookieOpts);
      // Set dedicated admin flag for fast middleware check
      if (role === 'admin') {
        res.cookies.set(ADMIN_COOKIE, 'true', cookieOpts);
      } else {
        // Ensure admin cookie is cleared for non-admin logins
        res.cookies.delete(ADMIN_COOKIE);
      }
    } else if (action === 'logout') {
      res.cookies.delete(SESSION_COOKIE);
      res.cookies.delete(ADMIN_COOKIE);
    }

    return res;
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request' }, { status: 400 });
  }
}
