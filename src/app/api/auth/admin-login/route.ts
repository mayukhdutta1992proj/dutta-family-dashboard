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
import { checkAdminCredentials, signSession } from '@/lib/sessionSignature';

const SESSION_COOKIE = 'dutta_session';
const ADMIN_COOKIE   = 'dutta_admin_session';
const MAX_AGE        = 60 * 60 * 24; // 24 hours

export async function POST(request: NextRequest) {
  try {
    const { username, password } = await request.json();

    // No password fallback — a missing ADMIN_PASSWORD refuses Admin sign-in
    // rather than accepting a guessable default. See checkAdminCredentials().
    const check = checkAdminCredentials(username, password);
    if (check === 'not_configured') {
      console.error('[admin-login] ADMIN_PASSWORD is not set — refusing System Admin sign-in.');
      return NextResponse.json(
        { error: 'Admin sign-in is not configured on this server. Set ADMIN_PASSWORD and redeploy.' },
        { status: 503 },
      );
    }
    if (check !== 'ok') {
      return NextResponse.json({ error: 'Invalid username or password.' }, { status: 401 });
    }

    const res = NextResponse.json({
      ok: true,
      user: { name: 'Admin', role: 'admin', email: 'admin@local', personalAccess: true, investmentsAccess: true },
    });

    const cookieOpts = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax' as const,
      path: '/',
      maxAge: MAX_AGE,
    };

    // System Admin sentinel is exempt from every Firestore-based
    // restriction, always — see CLAUDE.md rule 4. personalAccess is set
    // explicitly true here (rather than omitted) so proxy.ts's fast-path
    // check never needs special-case logic for a missing field on this
    // specific login path.
    // 🔴 THE ONLY PLACE `sentinel: true` IS EVER ISSUED, and it is signed.
    // System Admin privileges are unchanged (rule 4) — this is simply the
    // proof of them, replacing the old inference from a missing email.
    res.cookies.set(
      SESSION_COOKIE,
      await signSession({
        role: 'admin',
        name: 'Admin',
        email: 'admin@local',
        sentinel: true,
        loginAt: Date.now(),
        personalAccess: true,
        investmentsAccess: true,
      }),
      cookieOpts,
    );
    // The legacy boolean cookie is DELETED, not set: `dutta_admin_session=true`
    // was a constant string that by itself granted System Admin, and an admin
    // member who cleared their session cookie while keeping it escalated to
    // full sentinel. Clearing it here retires it from existing browsers.
    res.cookies.delete(ADMIN_COOKIE);

    return res;
  } catch (err: any) {
    console.error('[admin-login Error]', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
