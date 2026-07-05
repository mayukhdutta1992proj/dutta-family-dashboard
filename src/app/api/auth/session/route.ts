// src/app/api/auth/session/route.ts
// Clears the session cookie on sign-out.
//
// This used to also handle 'login' (re-syncing the cookie after
// verify-otp/admin-login), but that was removed — those routes already set
// the complete, correct cookie in their own response, so a second
// client-triggered write here was redundant and risked silently dropping
// fields (e.g. email) if this route's payload ever fell out of sync with
// what the cookie actually needed to contain.

import { NextRequest, NextResponse } from 'next/server';

const SESSION_COOKIE = 'dutta_session';
const ADMIN_COOKIE   = 'dutta_admin_session';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action } = body;

    const res = NextResponse.json({ ok: true });

    if (action === 'logout') {
      res.cookies.delete(SESSION_COOKIE);
      res.cookies.delete(ADMIN_COOKIE);
    }

    return res;
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request' }, { status: 400 });
  }
}
