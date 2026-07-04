// src/app/api/auth/admin-login/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Checks the hardcoded Admin username/password entirely server-side.
// Deliberately has ZERO dependency on Firebase/Firestore — this is the
// family's guaranteed fallback login even if the database is down.
//
// Credentials live in ADMIN_USERNAME / ADMIN_PASSWORD (no NEXT_PUBLIC_
// prefix) so they're never bundled into client-side JavaScript.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';

const SESSION_COOKIE = 'dutta_session';
const ADMIN_COOKIE   = 'dutta_admin_session';
const MAX_AGE        = 60 * 60 * 24 * 7; // 7 days

export async function POST(request: NextRequest) {
  try {
    const { username, password } = await request.json();

    const correctUser = process.env.ADMIN_USERNAME || 'Admin';
    const correctPass = process.env.ADMIN_PASSWORD || 'Admin';

    if (username !== correctUser || password !== correctPass) {
      return NextResponse.json({ error: 'Invalid username or password.' }, { status: 401 });
    }

    const res = NextResponse.json({
      ok: true,
      user: { name: 'Admin', role: 'admin', email: 'admin@local' },
    });

    const cookieOpts = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax' as const,
      path: '/',
      maxAge: MAX_AGE,
    };

    res.cookies.set(SESSION_COOKIE, JSON.stringify({ role: 'admin', name: 'Admin' }), cookieOpts);
    res.cookies.set(ADMIN_COOKIE, 'true', cookieOpts);

    return res;
  } catch (err: any) {
    console.error('[admin-login Error]', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
